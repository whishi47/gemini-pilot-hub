// Gemini Pilot Hub - 批量任务引擎。
// SPDX-License-Identifier: AGPL-3.0-only
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

import { runCapturedCommand, archiveOriginalText, atomicWriteFilePreserveMode, locateTrimmedBlock, alignIndentation, guessNearestLine } from "./fs-ops.mjs";
import { buildCodeSkeleton, locatePaths, ripgrepScan, scanTextMatches } from "./search-ops.mjs";
import { accessSharedMemory } from "./memory-vision.mjs";

class QuotaAllocator {
  constructor(total, { minQuota = 0 } = {}) {
    this.total = Math.max(0, total);
    this.minQuota = minQuota;
    this.quotas = new Map();
  }

  allocate(entries, sizeOf) {
    const sizes = entries.map((entry) => Math.max(0, sizeOf(entry)));
    const sum = sizes.reduce((a, b) => a + b, 0);
    if (sum <= this.total) {
      entries.forEach((entry, index) => this.quotas.set(entry, sizes[index]));
      return this.quotas;
    }
    const ordered = entries.map((entry, index) => ({ entry, size: sizes[index] })).sort((a, b) => a.size - b.size);
    let remaining = this.total;
    ordered.forEach(({ entry, size }, index) => {
      const slots = ordered.length - index;
      const fair = Math.floor(remaining / slots);
      const quota = Math.min(size, fair);
      this.quotas.set(entry, Math.max(0, quota));
      remaining -= quota;
    });
    return this.quotas;
  }

  quotaFor(entry) {
    return this.quotas.get(entry) ?? 0;
  }
}

class BatchPatchPlanner {
  constructor(resolveAllowedPath) {
    this.resolve = resolveAllowedPath;
    this.fold = process.platform === "win32" ? (value) => value.toLowerCase() : (value) => value;
    this.states = new Map();
    this.details = [];
  }

  #stateFor(filePath) {
    const resolved = this.resolve(filePath);
    const key = this.fold(resolved);
    if (this.states.has(key)) return this.states.get(key);
    const buffer = fs.readFileSync(resolved);
    const bom = buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
    let text;
    try {
      if (buffer.length >= 2 && ((buffer[0] === 0xff && buffer[1] === 0xfe) || (buffer[0] === 0xfe && buffer[1] === 0xff)) || buffer.includes(0)) {
        throw new Error("检测到 UTF-16 BOM 或二进制 NUL 字节");
      }
      text = new TextDecoder("utf-8", { fatal: true }).decode(bom ? buffer.subarray(3) : buffer);
    } catch (error) {
      throw new Error(`拒绝编辑非 UTF-8 文件（${resolved}）：${error?.message || "非法 UTF-8 字节序列"}。`);
    }
    const state = {
      filePath: resolved,
      original: buffer,
      bom,
      crlf: text.includes("\r\n"),
      text: text.replace(/\r\n/g, "\n"),
      bytesBefore: buffer.length,
      sha256Before: crypto.createHash("sha256").update(buffer).digest("hex"),
      originalMode: (() => { try { return fs.statSync(resolved).mode & 0o777; } catch { return null; } })(),
      edits: 0
    };
    this.states.set(key, state);
    return state;
  }

  plan(edits) {
    if (!Array.isArray(edits) || !edits.length) throw new Error("edits 数组不能为空。");
    if (edits.length > 20) throw new Error("单次 batch_edit 最多支持 20 项编辑。");

    edits.forEach((edit, index) => {
      if (!edit || typeof edit.target !== "string" || !edit.target) {
        throw new Error(`第 ${index + 1} 项编辑的 target 必须是非空字符串。`);
      }
      const state = this.#stateFor(edit.filePath);
      if (edit.expectedSha256 && state.sha256Before !== String(edit.expectedSha256).trim().toLowerCase()) {
        throw new Error(`第 ${index + 1} 项编辑（${state.filePath}）SHA-256 冲突：期望 ${edit.expectedSha256}，实际 ${state.sha256Before}。`);
      }
      const target = edit.target.replace(/\r\n/g, "\n");
      const replacement = String(edit.replacement ?? "").replace(/\r\n/g, "\n");
      const parts = state.text.split(target);
      const hits = parts.length - 1;
      let mode = "exact";

      if (hits === 0) {
        if (edit.fuzzyMatch !== false && !edit.replaceAll) {
          const fuzzy = locateTrimmedBlock(state.text, target);
          if (fuzzy.matches.length !== 1) {
            const hint = guessNearestLine(state.text, target);
            const note = hint ? ` 最近行 #${hint.line}（${Math.round(hint.score * 100)}%）：${hint.preview}` : "";
            throw new Error(`第 ${index + 1} 项编辑（${state.filePath}）未找到目标文本。${note} 原子批次已中止。`);
          }
          const start = fuzzy.matches[0];
          const anchor = fuzzy.targetLines.findIndex((line) => line.trim().length);
          const reference = anchor < 0 ? 0 : anchor;
          const shifted = alignIndentation(replacement, fuzzy.rawLines[start + reference] || "", fuzzy.targetLines[reference] || "");
          state.text = [...fuzzy.rawLines.slice(0, start), ...shifted.split("\n"), ...fuzzy.rawLines.slice(start + fuzzy.targetLines.length)].join("\n");
          mode = "fuzzy-whitespace";
        } else {
          throw new Error(`第 ${index + 1} 项编辑（${state.filePath}）未找到目标文本。原子批次已中止。`);
        }
      } else if (hits > 1 && !edit.replaceAll) {
        throw new Error(`第 ${index + 1} 项编辑（${state.filePath}）匹配 ${hits} 次；请补充上下文或设置 replaceAll=true。`);
      } else {
        state.text = edit.replaceAll ? parts.join(replacement) : parts[0] + replacement + parts.slice(1).join(target);
      }
      state.edits += 1;
      this.details.push({ index: index + 1, filePath: state.filePath, matchMode: mode, replacedCount: edit.replaceAll ? hits : 1 });
    });
    return [...this.states.values()];
  }

  encode(state) {
    const body = state.crlf ? state.text.replace(/\n/g, "\r\n") : state.text;
    const payload = Buffer.from(body, "utf8");
    return state.bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), payload]) : payload;
  }

  commit(dryRun, { rollbackOnFail = true, checkpointStore } = {}) {
    const staged = [];
    for (const state of this.states.values()) {
      staged.push({ state, output: this.encode(state), backup: null });
    }
    if (!dryRun) {
      for (const item of staged) {
        item.backup = archiveOriginalText(item.state.filePath, item.state.original, item.state.originalMode);
      }
    }

    // 在写入前持久化全部备份索引，中途断电仍可手动恢复。
    const checkpoint = !dryRun && checkpointStore ? checkpointStore.create({
      reason: "batch_edit",
      files: staged.map(({ state, backup, output }) => ({ ...state, backupPath: backup, sha256After: crypto.createHash("sha256").update(output).digest("hex") }))
    }) : null;
    const written = [];
    const summaries = [];
    try {
      for (const item of staged) {
        const { state, output, backup } = item;
        if (!dryRun) {
          // 备份期间外部编辑不允许被批量替换覆盖。
          if (!fs.readFileSync(state.filePath).equals(state.original)) {
            throw new Error("写入前 SHA-256 冲突，文件已被其他操作修改");
          }
          atomicWriteFilePreserveMode(state.filePath, output, state.originalMode);
          written.push({ filePath: state.filePath, original: state.original, originalMode: state.originalMode, output });
        }
        summaries.push({
          filePath: state.filePath,
          editsApplied: state.edits,
          preservedEol: state.crlf ? "CRLF" : "LF",
          preservedBom: state.bom,
          bytesBefore: state.bytesBefore,
          bytesAfter: output.length,
          sha256Before: state.sha256Before,
          sha256After: crypto.createHash("sha256").update(output).digest("hex"),
          originalMode: state.originalMode,
          ...(backup ? { backupPath: backup } : {})
        });
      }
    } catch (error) {
      let restored = 0;
      const failedRollbacks = [];
      for (const item of written.reverse()) {
        try {
          // 用户关闭回滚时禁止虚报已恢复。
          if (!rollbackOnFail) { continue; }
          // 文件写入后又被外部操作更新时保留其最新内容。
          if (!fs.readFileSync(item.filePath).equals(item.output)) { throw new Error("自动回滚冲突"); }
          atomicWriteFilePreserveMode(item.filePath, item.original, item.originalMode);
          restored++;
        } catch (rbErr) {
          failedRollbacks.push(`${item.filePath}: ${rbErr?.message || rbErr}`);
        }
      }
      const rbDetail = failedRollbacks.length ? `；回滚失败项：${failedRollbacks.join(" | ")}` : "";
      throw new Error(`批量写入失败（${error?.message || error}）；已回滚 ${restored}/${written.length} 个文件${rbDetail}。`);
    }
    return { ok: true, dryRun, ...(checkpoint ? { checkpoint } : {}), totalEdits: this.details.length, files: summaries, details: this.details };
  }
}

class SearchAggregator {
  static shrink(kind, data, quota) {
    const full = { kind, ok: true, ...data };
    if (JSON.stringify(full).length <= quota) return { item: full, size: JSON.stringify(full).length };
    const reduced = { ...data, truncated: true };
    if (kind === "grep" && Array.isArray(data.matches)) {
      const kept = [];
      let used = 220;
      for (const match of data.matches) {
        if (used + match.length + 4 > quota && kept.length) break;
        kept.push(match);
        used += match.length + 4;
      }
      reduced.matches = kept;
      reduced.matchCount = kept.length;
      reduced.totalMatchesBeforeQuota = data.matches.length;
    } else if (kind === "find" && Array.isArray(data.files)) {
      const kept = [];
      let used = 220;
      for (const file of data.files) {
        if (used + file.length + 4 > quota && kept.length) break;
        kept.push(file);
        used += file.length + 4;
      }
      reduced.files = kept;
      reduced.count = kept.length;
      reduced.totalFilesBeforeQuota = data.files.length;
    } else if (kind === "git" && typeof data.output === "string") {
      reduced.output = data.output.slice(0, Math.max(120, quota - 180)) + "\n... [配额截断]";
    }
    const item = { kind, ok: true, ...reduced };
    return { item, size: JSON.stringify(item).length };
  }

  static async query(item, resolveAllowedPath, rgPath) {
    const rootDir = resolveAllowedPath(item.rootDir);
    if (item.kind === "grep") {
      if (!item.query) throw new Error("grep 查询必须提供 query。");
      const options = {
        resolveAllowedPath, rootDir,
        query: item.query,
        isRegex: Boolean(item.isRegex),
        caseSensitive: Boolean(item.caseSensitive),
        fileGlob: item.fileGlob || "*",
        maxResults: item.maxResults || 40,
        contextLines: item.contextLines || 0,
        filesOnly: Boolean(item.filesOnly)
      };
      return (rgPath && !options.contextLines ? ripgrepScan({ rgPath, ...options }) : null) || scanTextMatches(options);
    }
    if (item.kind === "find") {
      return locatePaths({ resolveAllowedPath, rootDir, pattern: item.pattern || "*", maxResults: item.maxResults || 60 });
    }
    if (item.kind === "git") {
      const mode = item.mode || "status";
      const args = ["-C", rootDir];
      if (mode === "status") args.push("status", "--short", "-b");
      else if (mode === "diff_stat") args.push("diff", "--stat");
      else if (mode === "log") args.push("log", `-n${Math.min(20, item.maxResults || 10)}`, "--oneline");
      else throw new Error(`不支持的 git 模式：${mode}`);
      const { stdout } = await runCapturedCommand("git", args, { cwd: rootDir, timeout: 10000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
      return { rootDir, mode, output: (stdout || "").trim() };
    }
    throw new Error(`不支持的批量查询类型：${item.kind}`);
  }
}

class SnapshotBuilder {
  static async build(projectDir, { memoryPath, sidecarPath, maxChars, resolveAllowedPath = value => value }) {
    if (!fs.existsSync(projectDir)) throw new Error(`项目目录不存在：${projectDir}`);
    const projectName = path.basename(projectDir);
    const topLevel = fs.readdirSync(projectDir, { withFileTypes: true }).slice(0, 50)
      .map((entry) => entry.isDirectory() ? `${entry.name}/` : entry.name);

    let git = null;
    if (fs.existsSync(path.join(projectDir, ".git"))) {
      try {
        const [status, log] = await Promise.all([
          runCapturedCommand("git", ["-C", projectDir, "status", "--short", "-b"], { timeout: 5000 }),
          runCapturedCommand("git", ["-C", projectDir, "log", "-n5", "--oneline"], { timeout: 5000 })
        ]);
        git = {
          status: (status.stdout || "").trim().split(/\r?\n/).slice(0, 25),
          recentCommits: (log.stdout || "").trim().split(/\r?\n/).filter(Boolean)
        };
      } catch {}
    }

    let pkg = null;
    const manifest = path.join(projectDir, "package.json");
    if (fs.existsSync(manifest)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(resolveAllowedPath(manifest), "utf8").replace(/^\uFEFF/, ""));
        pkg = { name: parsed.name, version: parsed.version, type: parsed.type, scripts: parsed.scripts || {} };
      } catch {}
    }

    const excerpt = (name, lines = 50) => {
      const target = path.join(projectDir, name);
      if (!fs.existsSync(target)) return null;
      try { return fs.readFileSync(resolveAllowedPath(target), "utf8").split(/\r?\n/).slice(0, lines).join("\n").slice(0, 2500); } catch { return null; }
    };
    const docs = {};
    for (const name of ["AGENTS.md", "README.md", "CLAUDE.md"]) {
      const value = excerpt(name, 45);
      if (value) docs[name] = value;
    }

    let memoryHits = [];
    try {
      const memory = accessSharedMemory({ action: "search", query: projectName, memoryPath, sidecarPath });
      memoryHits = (memory.matches || []).slice(0, 15);
    } catch {}

    const snapshot = { projectDir, projectName, topLevel, git, packageJson: pkg, docs, memoryHits };
    if (JSON.stringify(snapshot).length > maxChars) {
      snapshot.docs = Object.fromEntries(Object.entries(docs).map(([key, value]) => [key, value.slice(0, 800)]));
    }
    return snapshot;
  }
}

export function readManyFiles(items, resolveAllowedPath, { maxTotalChars = 16000 } = {}) {
  const prepared = items.slice(0, 10).map((item) => {
    try {
      if (!item || typeof item.filePath !== "string" || !item.filePath.trim()) throw new Error("filePath 必须是非空字符串。");
      const requestedStart = item.startLine === undefined ? 1 : Number(item.startLine);
      const requestedEnd = item.endLine === undefined ? requestedStart + 120 : Number(item.endLine);
      if (!Number.isInteger(requestedStart) || requestedStart < 1 || !Number.isInteger(requestedEnd) || requestedEnd < requestedStart) {
        throw new Error("行范围无效：startLine 和 endLine 必须是正整数，且 endLine 不得小于 startLine。");
      }
      const resolved = resolveAllowedPath(item.filePath);
      const start = requestedStart;
      const end = requestedEnd;
      const lines = fs.readFileSync(resolved, "utf8").split(/\r?\n/);
      const body = lines.slice(start - 1, end).map((line, index) => `${start + index}: ${line}`).join("\n");
      return { ok: true, filePath: resolved, startLine: start, endLine: Math.min(end, lines.length), totalLines: lines.length, body };
    } catch (error) {
      return { ok: false, filePath: item.filePath, error: error.message };
    }
  });
  const allocator = new QuotaAllocator(maxTotalChars).allocate(prepared.filter((item) => item.ok), (item) => item.body.length);
  let used = 0;
  const results = prepared.map((entry) => {
    if (!entry.ok) return entry;
    const quota = allocator.get(entry) ?? 0;
    let content = entry.body;
    let truncated = false;
    if (entry.body.length > quota) {
      truncated = true;
      const limit = quota > 40 ? quota - 40 : quota;
      let cut = entry.body.slice(0, limit);
      const breakAt = cut.lastIndexOf("\n");
      if (breakAt > Math.floor(limit * 0.75)) cut = cut.slice(0, breakAt);
      content = quota > 40 ? `${cut}\n... [公平配额截断]` : cut;
    }
    used += content.length;
    return { ok: true, filePath: entry.filePath, startLine: entry.startLine, endLine: entry.endLine, totalLines: entry.totalLines, truncated, content };
  });
  return { count: results.length, maxTotalChars, totalReturnedChars: used, results };
}

export function patchManyFiles(edits, resolveAllowedPath, { dryRun = false, rollbackOnFail = true, checkpointStore = null } = {}) {
  const planner = new BatchPatchPlanner(resolveAllowedPath);
  planner.plan(edits);
  return planner.commit(dryRun, { rollbackOnFail, checkpointStore });
}

export function outlineManyFiles(filePaths, resolveAllowedPath, { maxItemsPerFile = 60, maxTotalChars = 16000 } = {}) {
  const prepared = filePaths.map((rawPath) => {
    try {
      return { ok: true, res: buildCodeSkeleton(resolveAllowedPath(rawPath), { maxItems: maxItemsPerFile, maxChars: maxTotalChars }) };
    } catch (error) {
      return { ok: false, filePath: rawPath, error: error?.message || String(error) };
    }
  });
  const allocator = new QuotaAllocator(maxTotalChars, { minQuota: 80 })
    .allocate(prepared.filter((entry) => entry.ok), (entry) => (entry.res.outline || "").length);
  let used = 0;
  let truncatedCount = 0;
  const results = prepared.map((entry) => {
    if (!entry.ok) return entry;
    const quota = allocator.get(entry) ?? 0;
    let outline = entry.res.outline || "";
    let truncated = Boolean(entry.res.truncated);
    if (outline.length > quota) {
      truncated = true;
      let cut = outline.slice(0, quota > 20 ? quota - 20 : quota);
      const breakAt = cut.lastIndexOf("\n");
      if (breakAt > Math.floor(quota * 0.7)) cut = cut.slice(0, breakAt);
      outline = quota > 20 ? `${cut}\n... [大纲配额截断]` : cut;
    }
    if (truncated) truncatedCount++;
    used += outline.length;
    return { ok: true, ...entry.res, truncated, outline };
  });
  return { count: results.length, usedChars: used, maxTotalChars, truncatedCount, results };
}

export async function searchManyQueries(queries, resolveAllowedPath, { maxTotalChars = 16000, rgPath = null } = {}) {
  const prepared = [];
  for (const query of queries) {
    try {
      const data = await SearchAggregator.query(query, resolveAllowedPath, rgPath);
      prepared.push({ ok: true, kind: query.kind, data, rawSize: JSON.stringify({ kind: query.kind, ok: true, ...data }).length });
    } catch (error) {
      const failed = { kind: query.kind, ok: false, error: error?.message || String(error) };
      prepared.push({ ok: false, kind: query.kind, errObj: failed, rawSize: JSON.stringify(failed).length });
    }
  }
  const allocator = new QuotaAllocator(maxTotalChars, { minQuota: 300 })
    .allocate(prepared.filter((entry) => entry.ok), (entry) => entry.rawSize);
  let used = 0;
  const results = prepared.map((entry) => {
    if (!entry.ok) {
      used += entry.rawSize;
      return entry.errObj;
    }
    const reduced = SearchAggregator.shrink(entry.kind, entry.data, allocator.get(entry) ?? maxTotalChars);
    used += reduced.size;
    return reduced.item;
  });
  return { count: results.length, usedChars: used, maxTotalChars, results };
}

export async function assembleProjectSnapshot(projectDir, options = {}) {
  return SnapshotBuilder.build(projectDir, { maxChars: 14000, ...options });
}
