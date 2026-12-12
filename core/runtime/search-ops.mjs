// Gemini Pilot Hub - 检索引擎。
// SPDX-License-Identifier: AGPL-3.0-only
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { SHARED_EXCLUDES } from "./fs-ops.mjs";

class GlobMatcher {
  constructor(pattern) {
    const normalizedPattern = String(pattern || "*").replaceAll("\\", "/");
    const escaped = normalizedPattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".");
    this.pattern = normalizedPattern;
    this.regex = new RegExp(`^${escaped}$`, "i");
  }

  matches(name, relative) {
    return this.regex.test(String(name || "").replaceAll("\\", "/")) || this.regex.test(String(relative || "").replaceAll("\\", "/"));
  }
}

class DirectoryWalker {
  constructor({ rootDir, excludes = [], maxDirs = 15000, maxMs = 15000 }) {
    this.rootDir = rootDir;
    this.excludes = new Set([...SHARED_EXCLUDES, ...excludes.map((name) => String(name).toLowerCase())]);
    this.maxDirs = maxDirs;
    this.deadline = Date.now() + maxMs;
    this.scanned = 0;
    this.limitReason = null;
  }

  #shouldStop(count, limit) {
    if (count >= limit) return this.limitReason = this.limitReason || "maxResults";
    if (this.scanned >= this.maxDirs) return this.limitReason = this.limitReason || "maxDirsScanned";
    if (this.scanned > 0 && this.scanned % 200 === 0 && Date.now() > this.deadline) {
      return this.limitReason = this.limitReason || "maxScanMs";
    }
    return null;
  }

  traverse(visit) {
    const stack = [this.rootDir];
    while (stack.length) {
      const stop = this.#shouldStop(visit.total(), visit.limit);
      if (stop) return stop;
      const dir = stack.pop();
      this.scanned += 1;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (visit.total() >= visit.limit) return this.#shouldStop(visit.total(), visit.limit);
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!this.excludes.has(entry.name.toLowerCase())) stack.push(full);
        } else if (entry.isFile()) {
          visit.file(full, entry.name);
        }
      }
    }
    return null;
  }
}

/** 回退检索以调用者选定的行或文件为计数单位，额外一条只用于判断截断。 */
class TextScanner {
  constructor({ query, isRegex, caseSensitive, contextLines, maxResults, maxFiles, filesOnly }) {
    this.filesOnly = filesOnly;
    this.contextLines = Math.max(0, Math.min(5, Number(contextLines) || 0));
    this.maxResults = maxResults;
    this.maxFiles = maxFiles;
    this.regex = isRegex
      ? new RegExp(query, caseSensitive ? "" : "i")
      : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), caseSensitive ? "" : "i");
    this.matches = [];
    this.filesSearched = 0;
  }

  total() { return this.matches.length; }
  get limit() { return this.maxResults; }

  file(fullPath, relative) {
    if (this.filesSearched >= this.maxFiles) return;
    this.filesSearched += 1;
    let content;
    try {
      const stat = fs.statSync(fullPath);
      if (stat.size > 2 * 1024 * 1024) return;
      content = fs.readFileSync(fullPath, "utf8");
    } catch { return; }
    if (content.includes("\0")) return;
    const lines = content.split(/\r?\n/);
    // 一个文件只占一个名额，命中第一行后无需扫描上下文。
    if (this.filesOnly) {
      if (lines.some(line => this.regex.test(line))) { this.matches.push(relative); }
      return;
    }
    const hits = [];
    lines.forEach((line, index) => { if (this.regex.test(line)) hits.push(index); });
    if (!hits.length) return;
    if (this.contextLines === 0) {
      for (const index of hits) {
        this.matches.push(`${relative}:${index + 1}: ${lines[index].trim().slice(0, 220)}`);
        if (this.matches.length >= this.maxResults) return;
      }
      return;
    }
    const emitted = new Set();
    const hitSet = new Set(hits);
    for (const index of hits) {
      for (let cursor = Math.max(0, index - this.contextLines); cursor <= Math.min(lines.length - 1, index + this.contextLines); cursor++) {
        if (emitted.has(cursor)) continue;
        emitted.add(cursor);
        const marker = hitSet.has(cursor) ? ":" : "-";
        this.matches.push(`${relative}${marker}${cursor + 1}${marker} ${lines[cursor].trim().slice(0, 220)}`);
        if (this.matches.length >= this.maxResults) return;
      }
    }
  }
}

class SkeletonParser {
  static #patterns() {
    return [
      ["class", /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:public\s+|private\s+|internal\s+)?class\s+([A-Za-z_$][\w$]*)/],
      ["interface", /^\s*(?:export\s+)?(?:interface|type|enum|struct|trait)\s+([A-Za-z_$][\w$]*)/],
      ["function", /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][\w$]*)\s*\(/],
      ["def", /^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/],
      ["func", /^\s*func\s+(?:\([^)]+\)\s+)?([A-Za-z_][\w]*)\s*\(/],
      ["const_fn", /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/],
      ["method", /^\s*(?:public|private|protected|static|async|override|readonly|\s){0,3}(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^={]+)?\s*\{/],
      ["ps_fn", /^\s*function\s+([A-Za-z_-][\w-]*)/i],
      ["mcp_tool", /^\s*server\.tool\(\s*["']([^"']+)["']/]
    ];
  }

  parse(filePath, raw, maxItems) {
    const lines = raw.replace(/^\uFEFF/, "").split(/\r?\n/);
    const ext = path.extname(filePath).toLowerCase();
    const items = [];
    if (ext === ".json") {
      try {
        const value = JSON.parse(raw);
        if (value && typeof value === "object" && !Array.isArray(value)) {
          for (const key of Object.keys(value).slice(0, maxItems)) {
            const entry = value[key];
            const kind = Array.isArray(entry) ? `array(${entry.length})` : (entry === null ? "null" : typeof entry);
            const line = lines.findIndex((item) => item.includes(`"${key}"`));
            items.push({ line: line >= 0 ? line + 1 : 1, kind: "key", text: `${key}: ${kind}` });
          }
        }
      } catch {}
    } else if (ext === ".md" || ext === ".markdown") {
      for (let index = 0; index < lines.length && items.length < maxItems; index++) {
        const match = lines[index].match(/^(#{1,4})\s+(.+?)\s*$/);
        if (match) items.push({ line: index + 1, kind: `h${match[1].length}`, text: match[0].slice(0, 120) });
      }
    } else {
      const patterns = SkeletonParser.#patterns();
      const skipped = new Set(["if", "for", "while", "switch", "catch", "constructor", "return", "else", "try"]);
      for (let index = 0; index < lines.length && items.length < maxItems; index++) {
        const line = lines[index];
        if (!line.trim() || line.trim().startsWith("//") || line.trim().startsWith("*")) continue;
        for (const [kind, regex] of patterns) {
          const match = line.match(regex);
          if (!match) continue;
          if (kind === "method" && skipped.has(match[1])) break;
          items.push({ line: index + 1, kind, text: line.trim().slice(0, 120) });
          break;
        }
      }
    }
    return { lines, items };
  }
}

/** 搜索目录授权不等于子项授权，逐个复核命中路径并跳过被禁止的条目。 */
function canSearchFile(full, resolveAllowedPath) {
  try {
    resolveAllowedPath?.(full);
    return true;
  } catch {
    // 用户没有子路径权限时也不能把它计入结果数。
    return false;
  }
}

class RipgrepAdapter {
  static locate(configured) {
    if (configured && fs.existsSync(configured)) return configured;
    try {
      const finder = process.platform === "win32" ? "where.exe" : "which";
      const result = spawnSync(finder, ["rg"], { encoding: "utf8", windowsHide: true, timeout: 3000 });
      if (result.status !== 0 || !result.stdout) return null;
      return result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || null;
    } catch {
      return null;
    }
  }

  scan({ rgPath, rootDir, query, isRegex = false, caseSensitive = false, fileGlob = "*", maxResults = 80, excludeDirs = [], filesOnly = false, maxScanMs = 15000, resolveAllowedPath }) {
    if (!rgPath || !fs.existsSync(rootDir)) return null;
    const args = ["--null", "--no-heading", "--color", "never", "--no-ignore", "--max-filesize", "2M", "--max-columns", "400", "--max-columns-preview"];
    if (!caseSensitive) args.push("-i");
    if (!isRegex) args.push("-F");
    args.push(filesOnly ? "-l" : "-n", ...(filesOnly ? [] : ["-m", String(Math.max(1, maxResults + 1))]));
    for (const name of [...SHARED_EXCLUDES, ...excludeDirs]) args.push("-g", `!**/${name}/**`);
    if (fileGlob && fileGlob !== "*") args.push("-g", fileGlob.replaceAll("\\", "/"));
    args.push("-e", query, ".");
    const result = spawnSync(rgPath, args, { cwd: rootDir, encoding: "utf8", windowsHide: true, timeout: maxScanMs, maxBuffer: 16 * 1024 * 1024 });
    if (result.error || (result.status !== 0 && result.status !== 1)) return null;
    const normalize = (value) => value.replace(/^\.[\\/]/, "").replace(/\\/g, "/");
    // 用 NUL 划分文件名，避免其中的冒号或换行干扰权限判断。
    const rows = filesOnly ? /([^\0]+)\0/g : /([^\0]+)\0(\d+):([^\n]*)\n?/g;
    const matches = [];
    const allowed = new Map();
    let truncated = false;
    for (const parsed of (result.stdout || "").matchAll(rows)) {
      const file = parsed[1];
      if (!allowed.has(file)) {
        // 同一文件多次命中只需解析一次路径。
        allowed.set(file, canSearchFile(path.resolve(rootDir, file), resolveAllowedPath));
      }
      if (!allowed.get(file)) { continue; }
      // 只对可见的第 N+1 条命中标记截断。
      if (matches.length >= maxResults) {
        truncated = true;
        break;
      }
      matches.push(filesOnly ? normalize(file) : `${normalize(file)}:${parsed[2]}: ${parsed[3].trim().slice(0, 220)}`);
    }
    return { rootDir, query, matchCount: matches.length, engine: "ripgrep", truncated, ...(truncated ? { limitReason: "maxResults" } : {}), matches };
  }
}

let rgCache;
const rgAdapter = new RipgrepAdapter();

export function locatePaths({ rootDir, pattern = "*", maxResults = 100, excludeDirs = [], maxDirsScanned = 15000, maxScanMs = 15000, resolveAllowedPath }) {
  if (!fs.existsSync(rootDir)) throw new Error(`目录不存在：${rootDir}`);
  const matcher = new GlobMatcher(pattern);
  const files = [];
  const visit = {
    total: () => files.length,
    limit: maxResults + 1,
    file(full, name) {
      const relative = path.relative(rootDir, full).replace(/\\/g, "/");
      if (matcher.matches(name, relative) && canSearchFile(full, resolveAllowedPath)) { files.push(relative); }
    }
  };
  const walker = new DirectoryWalker({ rootDir, excludes: excludeDirs, maxDirs: maxDirsScanned, maxMs: maxScanMs });
  // 取第 N+1 项才能区别恰好满页与还有余项。
  const stopped = walker.traverse(visit);
  const reason = files.length > maxResults ? "maxResults" : stopped;
  files.splice(maxResults);
  return {
    rootDir,
    pattern,
    count: files.length,
    truncated: Boolean(reason),
    ...(reason ? { limitReason: reason } : {}),
    scannedDirs: walker.scanned,
    files
  };
}

export function scanTextMatches({ rootDir, query, isRegex = false, caseSensitive = false, fileGlob = "*", maxResults = 80, excludeDirs = [], contextLines = 0, filesOnly = false, maxFilesScanned = 8000, maxScanMs = 15000, resolveAllowedPath }) {
  if (!fs.existsSync(rootDir)) throw new Error(`目录不存在：${rootDir}`);
  if (typeof query !== "string" || !query) throw new Error("query 必须是非空字符串。");
  const scanner = new TextScanner({ query, isRegex, caseSensitive, contextLines, filesOnly, maxResults: maxResults + 1, maxFiles: maxFilesScanned });
  const matcher = new GlobMatcher(fileGlob);
  const visit = {
    total: () => scanner.total(),
    limit: maxResults + 1,
    file(full, name) {
      if (!matcher.matches(name, path.relative(rootDir, full).replace(/\\/g, "/"))) return;
      // 未通过路径策略的文件不交给文本扫描器。
      if (!canSearchFile(full, resolveAllowedPath)) { return; }
      scanner.file(full, path.relative(rootDir, full).replace(/\\/g, "/"));
    }
  };
  const walker = new DirectoryWalker({ rootDir, excludes: excludeDirs, maxDirs: maxFilesScanned, maxMs: maxScanMs });
  const stopped = walker.traverse(visit) || (scanner.filesSearched >= maxFilesScanned ? "maxFilesScanned" : null);
  const reason = scanner.matches.length > maxResults ? "maxResults" : stopped;
  scanner.matches.splice(maxResults);
  return {
    rootDir,
    query,
    matchCount: scanner.matches.length,
    filesSearched: scanner.filesSearched,
    truncated: Boolean(reason),
    ...(reason ? { limitReason: reason } : {}),
    matches: scanner.matches
  };
}

export function buildCodeSkeleton(filePath, { maxItems = 200, maxChars = 12000 } = {}) {
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed = new SkeletonParser().parse(filePath, raw, maxItems);
  let outline = parsed.items.map((item) => `L${item.line} [${item.kind}] ${item.text}`).join("\n");
  let truncated = false;
  if (outline.length > maxChars) {
    outline = outline.slice(0, maxChars) + "\n... [大纲已截断]";
    truncated = true;
  }
  return {
    filePath,
    totalLines: parsed.lines.length,
    symbolCount: parsed.items.length,
    truncated,
    outline: outline || "（未检测到结构符号，请使用 read_file 按行查看）"
  };
}

export function locateRipgrepBinary(configured = "") {
  if (configured && fs.existsSync(configured)) return configured;
  if (rgCache !== undefined) return rgCache;
  rgCache = RipgrepAdapter.locate(configured);
  return rgCache;
}

export function ripgrepScan(options) {
  return rgAdapter.scan(options);
}
