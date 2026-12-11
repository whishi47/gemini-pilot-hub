// Gemini Pilot Hub - 文件系统引擎。
// SPDX-License-Identifier: AGPL-3.0-only
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, spawn, spawnSync } from "node:child_process";

export const SHARED_EXCLUDES = new Set([
  ".git", "node_modules", "library", "temp", "build", "dist", ".next",
  "__pycache__", ".venv", "venv", "tmp_captures", "_backup"
]);

export function runCapturedCommand(exe, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(exe, args, { maxBuffer: 16 * 1024 * 1024, windowsHide: true, ...options }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

export function stopProcessBranch(pid, child) {
  if (!pid) return;
  if (process.platform === "win32") {
    try { spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 5000 }); return; } catch {}
  }
  try { process.kill(pid, "SIGTERM"); return; } catch {}
  try { child?.kill("SIGKILL"); } catch {}
}

export function runBoundedCommand(exe, args, { cwd, env, timeoutMs = 45000, maxOutputBytes = 4 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(exe, args, { cwd, env: env || process.env, windowsHide: true });
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    const finish = (exitCode, signal, spawnError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, signal, stdout, stderr, spawnError });
    };
    const timer = setTimeout(() => {
      stopProcessBranch(child.pid, child);
      finish(null, "TIMEOUT", null);
    }, timeoutMs);
    child.stdout?.on("data", (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes <= maxOutputBytes) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= maxOutputBytes) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => finish(null, null, error));
    child.on("close", (code, signal) => finish(code, signal, null));
  });
}

export function formatDayStamp(date = new Date()) {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

class TextSnapshot {
  static decode(buffer) {
    const hasBom = buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
    const content = (hasBom ? buffer.subarray(3) : buffer).toString("utf8");
    return new TextSnapshot(hasBom, content.includes("\r\n"), content.replace(/\r\n/g, "\n"), buffer.length);
  }

  constructor(bom, crlf, normalized, originalBytes) {
    Object.assign(this, { bom, crlf, normalized, originalBytes });
  }

  encode(text) {
    const body = this.crlf ? text.replace(/\n/g, "\r\n") : text;
    const payload = Buffer.from(body, "utf8");
    return this.bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), payload]) : payload;
  }

  describe() {
    return { preservedEol: this.crlf ? "CRLF" : "LF", preservedBom: this.bom };
  }
}

class PatchPlanner {
  static countOccurrences(source, needle) {
    let total = 0;
    let cursor = 0;
    while (true) {
      const index = source.indexOf(needle, cursor);
      if (index < 0) return total;
      total += 1;
      cursor = index + needle.length;
    }
  }

  static trimmedCandidate(source, target) {
    const lines = source.split("\n");
    const wanted = target.split("\n").map((line) => line.trim());
    if (!wanted.some((line) => line.length)) return { matches: [], lines, wanted };
    const hits = [];
    for (let offset = 0; offset <= lines.length - wanted.length; offset++) {
      const block = lines.slice(offset, offset + wanted.length);
      if (block.every((line, index) => line.trim() === wanted[index])) hits.push(offset);
      if (hits.length > 1) break;
    }
    return { matches: hits, lines, wanted };
  }

  static reindent(text, fileLine, targetLine) {
    const fileIndent = fileLine.match(/^([ \t]*)/)[1];
    const targetIndent = targetLine.match(/^([ \t]*)/)[1];
    if (fileIndent === targetIndent) return text;
    const lines = text.split("\n");
    const indents = lines.filter((line) => line.trim()).map((line) => line.match(/^([ \t]*)/)[1]);
    let common = indents[0] || "";
    for (const indent of indents.slice(1)) {
      let cursor = 0;
      while (cursor < common.length && cursor < indent.length && common[cursor] === indent[cursor]) cursor++;
      common = common.slice(0, cursor);
    }
    const strip = targetIndent && indents.every((indent) => indent.startsWith(targetIndent)) ? targetIndent : common;
    return lines.map((line) => {
      if (!line.trim()) return line;
      const body = strip && line.startsWith(strip) ? line.slice(strip.length) : line;
      return fileIndent + body;
    }).join("\n");
  }

  static nearestLine(source, target) {
    const first = target.split("\n").map((line) => line.trim()).find((line) => line.length >= 4);
    if (!first) return null;
    const tokens = new Set(first.toLowerCase().split(/[^a-z0-9_]+/).filter((token) => token.length >= 2));
    if (!tokens.size) return null;
    let best = { line: 0, score: 0, preview: "" };
    source.split("\n").forEach((line, index) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const parts = trimmed.toLowerCase().split(/[^a-z0-9_]+/).filter((token) => token.length >= 2);
      const overlap = parts.filter((part) => tokens.has(part)).length;
      const score = overlap / Math.max(tokens.size, parts.length);
      if (score > best.score) best = { line: index + 1, score: Number(score.toFixed(2)), preview: trimmed.slice(0, 140) };
    });
    return best.score >= 0.35 ? best : null;
  }

  static plan({ source, target, replacement, replaceAll, fuzzyMatch }) {
    const hits = this.countOccurrences(source, target);
    if (hits === 1) {
      return { mode: "exact", count: 1, text: replaceAll ? source.split(target).join(replacement) : source.replace(target, () => replacement) };
    }
    if (hits > 1 && !replaceAll) {
      return { error: `目标文本匹配 ${hits} 次，请补充上下文或设置 replaceAll=true。`, count: hits };
    }
    if (hits > 1) {
      return { mode: "exact", count: hits, text: source.split(target).join(replacement) };
    }
    if (fuzzyMatch && !replaceAll) {
      const fuzzy = this.trimmedCandidate(source, target);
      if (fuzzy.matches.length === 1) {
        const start = fuzzy.matches[0];
        const anchor = fuzzy.wanted.findIndex((line) => line.length);
        const reference = anchor < 0 ? 0 : anchor;
        const shifted = this.reindent(replacement, fuzzy.lines[start + reference] || "", fuzzy.wanted[reference] || "");
        const lines = [...fuzzy.lines.slice(0, start), ...shifted.split("\n"), ...fuzzy.lines.slice(start + fuzzy.wanted.length)];
        return { mode: "fuzzy-whitespace", count: 1, text: lines.join("\n") };
      }
      if (fuzzy.matches.length > 1) return { error: "精确匹配失败，忽略缩进后存在多个候选，请补充上下文。", count: 0 };
    }
    const hint = this.nearestLine(source, target);
    return { error: "目标文本不存在于文件中。", count: 0, ...(hint ? { closestMatchHint: hint } : {}) };
  }
}

export let PATCH_BACKUP_DIR = path.join(os.tmpdir(), "gemini-pilot-hub-edit-backups");

class BackupVault {
  constructor() {
    this.directory = PATCH_BACKUP_DIR;
  }

  pointTo(directory) {
    if (typeof directory === "string" && directory) {
      this.directory = directory;
      PATCH_BACKUP_DIR = directory;
    }
  }

  archive(filePath, buffer) {
    try {
      fs.mkdirSync(this.directory, { recursive: true });
      const base = path.basename(filePath).replace(/[^\w.\-]+/g, "_").slice(0, 80);
      const target = path.join(this.directory, `${Date.now()}_${crypto.randomBytes(3).toString("hex")}_${base}.bak`);
      fs.writeFileSync(target, buffer);
      fs.writeFileSync(`${target}.json`, JSON.stringify({
        originalPath: filePath,
        savedAt: new Date().toISOString(),
        bytes: buffer.length
      }));
      return target;
    } catch {
      return null;
    }
  }

  async archiveAsync(filePath, buffer) {
    try {
      await fsp.mkdir(this.directory, { recursive: true });
      const base = path.basename(filePath).replace(/[^\w.\-]+/g, "_").slice(0, 80);
      const target = path.join(this.directory, `${Date.now()}_${crypto.randomBytes(3).toString("hex")}_${base}.bak`);
      await fsp.writeFile(target, buffer);
      await fsp.writeFile(`${target}.json`, JSON.stringify({ originalPath: filePath, savedAt: new Date().toISOString(), bytes: buffer.length }));
      return target;
    } catch {
      return null;
    }
  }

  restoreSource(backupPath) {
    try {
      return JSON.parse(fs.readFileSync(`${backupPath}.json`, "utf8")).originalPath || "";
    } catch {
      return "";
    }
  }
}

class FileTaskRunner {
  constructor(vault) {
    this.vault = vault;
  }

  restore({ sourcePath, destPath, resolveAllowedPath }) {
    const root = path.resolve(this.vault.directory).toLowerCase() + path.sep;
    const backup = path.resolve(String(sourcePath || ""));
    if (!backup.toLowerCase().startsWith(root) || !backup.toLowerCase().endsWith(".bak")) {
      throw new Error(`restore_backup 仅接受备份目录内的 .bak 文件（${this.vault.directory}）。`);
    }
    if (!fs.existsSync(backup)) throw new Error(`备份文件不存在：${backup}`);
    const target = resolveAllowedPath(destPath || this.vault.restoreSource(backup));
    if (!target) throw new Error("无法确定恢复目标，请提供 destPath。");
    const prior = fs.existsSync(target) ? this.vault.archive(target, fs.readFileSync(target)) : null;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(backup, target);
    return { ok: true, action: "restore_backup", restoredFrom: backup, restoredTo: target, ...(prior ? { preRestoreBackup: prior } : {}) };
  }

  run({ action, sourcePath, destPath, overwrite = false, backupOnDelete = true, trashDir, resolveAllowedPath }) {
    if (action === "restore_backup") return this.restore({ sourcePath, destPath, resolveAllowedPath });
    const source = resolveAllowedPath(sourcePath);
    if (action === "mkdir") {
      fs.mkdirSync(source, { recursive: true });
      return { ok: true, action, path: source };
    }
    if (!fs.existsSync(source)) throw new Error(`源路径不存在：${source}`);
    if (action === "delete") return this.#delete(source, { backupOnDelete, trashDir, action });
    if (!destPath) throw new Error(`action='${action}' 需要 destPath。`);
    const destination = resolveAllowedPath(destPath);
    const folded = process.platform === "win32" ? (value) => value.toLowerCase() : (value) => value;
    if (source === destination) return { ok: true, action, source, destination, noop: true };
    const sourcePrefix = folded(path.resolve(source)) + path.sep;
    if (folded(path.resolve(destination)).startsWith(sourcePrefix)) {
      throw new Error(`无法将目录移动到自身子目录：${source} -> ${destination}`);
    }
    if (source !== destination && fs.existsSync(destination) && !overwrite) {
      throw new Error(`目标已存在（设置 overwrite=true 可覆盖）：${destination}`);
    }
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    if (action === "copy") {
      fs.cpSync(source, destination, { recursive: true, force: overwrite });
      return { ok: true, action, source, destination };
    }
    if (action === "move") return this.#move(source, destination, overwrite);
    throw new Error(`不支持的 fs_manage 操作：${action}`);
  }

  #delete(source, { backupOnDelete, trashDir, action }) {
    if (backupOnDelete && trashDir) {
      const normalizedSource = path.resolve(source).toLowerCase();
      const normalizedTrash = path.resolve(trashDir).toLowerCase();
      if (normalizedTrash === normalizedSource || normalizedTrash.startsWith(normalizedSource + path.sep)) {
        throw new Error(`拒绝将包含回收站目录的路径移入回收站：${trashDir}`);
      }
      fs.mkdirSync(trashDir, { recursive: true });
      const target = path.join(trashDir, `${Date.now()}_${crypto.randomBytes(3).toString("hex")}_${path.basename(source)}`);
      try {
        fs.renameSync(source, target);
      } catch (error) {
        if (error?.code !== "EXDEV") throw error;
        fs.cpSync(source, target, { recursive: true });
        fs.rmSync(source, { recursive: true, force: true });
      }
      return { ok: true, action, deleted: source, trashBackup: target };
    }
    fs.rmSync(source, { recursive: true, force: true });
    return { ok: true, action, deleted: source, permanent: true };
  }

  #move(source, destination, overwrite) {
    let rollback = null;
    if (source !== destination && fs.existsSync(destination) && overwrite) {
      rollback = `${destination}.move_bak_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
      fs.renameSync(destination, rollback);
    }
    try {
      try {
        fs.renameSync(source, destination);
      } catch (error) {
        if (error?.code !== "EXDEV") throw error;
        fs.cpSync(source, destination, { recursive: true, force: true });
        fs.rmSync(source, { recursive: true, force: true });
      }
      if (rollback) fs.rmSync(rollback, { recursive: true, force: true });
    } catch (error) {
      if (rollback && fs.existsSync(rollback) && !fs.existsSync(destination)) {
        try { fs.renameSync(rollback, destination); } catch {}
      }
      throw error;
    }
    return { ok: true, action: "move", source, destination };
  }
}

const backups = new BackupVault();
const fileTasks = new FileTaskRunner(backups);

export function setupPatchBackupTarget(dir) {
  backups.pointTo(dir);
}

export function readPatchBackupTarget() {
  return backups.directory;
}

export function archiveOriginalText(filePath, buffer) {
  return backups.archive(filePath, buffer);
}

export function locateTrimmedBlock(source, target) {
  return PatchPlanner.trimmedCandidate(source, target);
}

export function alignIndentation(replacement, fileLine, targetLine) {
  return PatchPlanner.reindent(replacement, fileLine, targetLine);
}

export function guessNearestLine(source, target) {
  return PatchPlanner.nearestLine(source, target);
}

export function applyTextPatch({ filePath, target, replacement, replaceAll = false, dryRun = false, fuzzyMatch = true }) {
  if (!fs.existsSync(filePath)) throw new Error(`文件不存在：${filePath}`);
  const buffer = fs.readFileSync(filePath);
  const snapshot = TextSnapshot.decode(buffer);
  if (!target) throw new Error("target 必须是非空字符串。");
  const plan = PatchPlanner.plan({
    source: snapshot.normalized,
    target: target.replace(/\r\n/g, "\n"),
    replacement: replacement.replace(/\r\n/g, "\n"),
    replaceAll,
    fuzzyMatch
  });
  if (plan.error) return { ok: false, error: plan.error, matchCount: plan.count, ...(plan.closestMatchHint ? { closestMatchHint: plan.closestMatchHint } : {}) };
  const output = snapshot.encode(plan.text);
  const backup = dryRun ? null : backups.archive(filePath, buffer);
  if (!dryRun) fs.writeFileSync(filePath, output);
  return {
    ok: true,
    dryRun,
    filePath,
    matchMode: plan.mode,
    replacedCount: plan.count,
    ...snapshot.describe(),
    bytesBefore: buffer.length,
    bytesAfter: output.length,
    ...(backup ? { backupPath: backup, undoHint: "使用 fs_manage(action='restore_backup', sourcePath=backupPath) 恢复。" } : {})
  };
}

export function performFilesystemTask(options) {
  return fileTasks.run(options);
}
