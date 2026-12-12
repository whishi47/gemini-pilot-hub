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
    const payload = hasBom ? buffer.subarray(3) : buffer;
    if ((buffer.length >= 2 && ((buffer[0] === 0xff && buffer[1] === 0xfe) || (buffer[0] === 0xfe && buffer[1] === 0xff))) || payload.includes(0)) {
      throw new Error("拒绝编辑非 UTF-8 文本：检测到 UTF-16 BOM 或二进制 NUL 字节。请先转换为 UTF-8。 ");
    }
    let content;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(payload);
    } catch {
      throw new Error("拒绝编辑非 UTF-8 文本：检测到非法 UTF-8 字节序列，避免静默产生 U+FFFD。 ");
    }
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

function sha256Of(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function readMode(filePath) {
  try { return fs.statSync(filePath).mode & 0o777; } catch { return null; }
}

/** 仅回收已确认退出的本机进程留下的标记，随机标记避免误删后来者的锁。 */
function releaseAbandonedLock(lock) {
  const stat = fs.lstatSync(lock, {throwIfNoEntry:false});
  // 未识别的文件或链接不能自动删除。
  if (!stat?.isDirectory()) { return; }
  const entries = fs.readdirSync(lock);
  const owner = entries.length === 1 && /^([1-9]\d{0,9})-[\da-f-]{36}$/.exec(entries[0]);
  // 正在释放或来源未知的锁由下一次请求重试。
  if (!owner) { return; }
  try {
    process.kill(Number(owner[1]), 0);
  } catch (error) {
    // 拒绝访问不代表进程已退出，只有 ESRCH 能作为孤锁证据。
    if (error.code === "ESRCH") {
      fs.unlinkSync(path.join(lock, entries[0]));
      fs.rmdirSync(lock);
    }
  }
}

/** 先在私有目录建立持有者标记，再原子发布非空目录，避免异常退出留下空锁。 */
function acquireWriteLock(directory, key) {
  const lock = path.join(directory, key + ".lock");
  const token = process.pid + "-" + crypto.randomUUID();
  const staging = path.join(directory, token);
  fs.mkdirSync(staging, {mode:0o700});
  try {
    fs.writeFileSync(path.join(staging, token), "", {flag:"wx", mode:0o600});
    releaseAbandonedLock(lock);
    fs.renameSync(staging, lock);
  } catch (error) {
    fs.rmSync(path.join(staging, token), {force:true});
    fs.rmdirSync(staging);
    throw new Error("文件写入冲突，未能取得写入锁，请稍后重试", {cause:error});
  }
  return () => {
    // 先撤销公开目录项，避免其他进程在删除标记和目录之间取得同名锁。
    fs.renameSync(lock, staging);
    fs.unlinkSync(path.join(staging, token));
    fs.rmdirSync(staging);
  };
}

/**
 * 用共享备份目录中的独占锁协调同一 Hub 的 HTTP 和 stdio 进程。
 * 仅包裹同步读、改、回执落盘，锁竞争直接返回冲突，不阻塞事件循环。
 * @param {string[]} files 已校验的目标文件
 * @param {Function} operation 同步操作，返回值原样传递
 */
export function withFileLocks(files, operation) {
  const directory = path.join(PATCH_BACKUP_DIR, ".write-locks");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const fold = process.platform === "win32" || process.platform === "darwin";
  const keys = files.map(file => {
    const absolute = path.resolve(file);
    return sha256Of(fold ? absolute.toLowerCase() : absolute);
  });
  const acquired = [];
  try {
    for (const key of [...new Set(keys)].sort()) {
      acquired.push(acquireWriteLock(directory, key));
    }
    return operation();
  } finally {
    const errors = [];
    for (const release of acquired.reverse()) {
      try { release(); } catch (error) { errors.push(error); }
    }
    // 任一目录清理失败都要继续释放其余文件锁，并提示调用方先核对结果。
    if (errors.length) { throw new AggregateError(errors, "文件锁释放异常，请检查文件和回执后再试"); }
  }
}

/** 外部编辑器不参与 Hub 锁协议，提交前再次核对实际字节，包括文件被删除或新建。 */
function checkFileBaseline(filePath, expected) {
  const current = fs.existsSync(filePath) ? fs.readFileSync(filePath) : null;
  // 缺失和空文件的业务语义不同，不能把删除视为空内容。
  if (current === null ? expected !== null : !expected?.equals(current)) {
    throw new Error("文件 SHA-256 冲突，内容已变化，请重新读取");
  }
}

/**
 * 在目标文件同目录完成临时文件写入与原子替换，同时恢复 POSIX 权限位。
 * @param {string} filePath 目标文件路径
 * @param {Buffer} buffer 要写入的内容
 * @param {number|null} originalMode 原文件权限位
 * @param {Buffer|null|undefined} expected 提交前的预期字节，null 表示仅允许新建
 * @returns {void}
 */
export function atomicWriteFilePreserveMode(filePath, buffer, originalMode = null, expected) {
  const dir = path.dirname(filePath);
  const tempPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}-${crypto.randomBytes(4).toString("hex")}.tmp`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tempPath, buffer, { flag: "wx", mode: originalMode ?? 0o666 });
    if (typeof originalMode === "number") fs.chmodSync(tempPath, originalMode);
    // 临时文件已具备最终权限，替换后不再修改可能被其他编辑器更新的目标。
    if (expected !== undefined) { checkFileBaseline(filePath, expected); }
    // 独占创建目标目录项，避免覆盖检查后刚出现的同名文件。
    if (expected === null) {
      fs.linkSync(tempPath, filePath);
      fs.unlinkSync(tempPath);
      return;
    }
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try { fs.unlinkSync(tempPath); } catch {}
    throw new Error(`原子写入失败（${filePath}）：${error?.message || error}`);
  }
}

/** 保护原始文本编码和权限，追加时保留文件现有字节，校验失败不触碰原件。 */
export function writeUtf8File({ filePath, content, append, expectedSha256 }) {
  const prior = fs.existsSync(filePath) ? fs.readFileSync(filePath) : null;
  const sha256Before = prior ? sha256Of(prior) : null;
  // 客户端声明了基线时，目标丢失也属于冲突。
  if (expectedSha256 && expectedSha256.toLowerCase() !== sha256Before) {
    throw new Error("写入前 SHA-256 冲突，请重新读取文件");
  }
  if (prior) { TextSnapshot.decode(prior); }
  const payload = Buffer.from(content, "utf8");
  TextSnapshot.decode(payload);
  let output = payload;
  // 已存在的文件使用系统追加语义，避免用旧快照替换整个文件而丢失其他写入。
  if (append && prior) {
    checkFileBaseline(filePath, prior);
    const fd = fs.openSync(filePath, fs.constants.O_APPEND | fs.constants.O_WRONLY);
    try {
      fs.writeFileSync(fd, payload);
    } finally {
      fs.closeSync(fd);
    }
    output = fs.readFileSync(filePath);
  } else {
    // 覆盖或首次创建都必须在提交点确认原始版本。
    atomicWriteFilePreserveMode(filePath, output, prior ? readMode(filePath) : null, prior);
  }
  return { sha256Before, sha256After: sha256Of(output), bytesBefore: prior?.length || 0, bytesAfter: output.length };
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

/** 备份与检查点使用同一主体标识，防止直接恢复备份绕过归属检查。 */
class BackupVault {
  constructor() {
    this.directory = PATCH_BACKUP_DIR;
    this.currentOwner = () => "";
  }

  /** 绑定本地备份目录和服务端调用身份解析方法。 */
  pointTo(directory, currentOwner) {
    if (typeof directory === "string" && directory) {
      this.directory = directory;
      this.currentOwner = currentOwner;
      PATCH_BACKUP_DIR = directory;
    }
  }

  archive(filePath, buffer, originalMode = readMode(filePath)) {
    let target = null;
    try {
      fs.mkdirSync(this.directory, { recursive: true });
      const base = path.basename(filePath).replace(/[^\w.\-]+/g, "_").slice(0, 80);
      target = path.join(this.directory, `${Date.now()}_${crypto.randomBytes(3).toString("hex")}_${base}.bak`);
      const sha256 = sha256Of(buffer);
      fs.writeFileSync(target, buffer);
      fs.writeFileSync(`${target}.json`, JSON.stringify({
        ownerHash: this.currentOwner(),
        originalPath: filePath,
        savedAt: new Date().toISOString(),
        bytes: buffer.length,
        sha256,
        ...(typeof originalMode === "number" ? { originalMode } : {})
      }));
      return target;
    } catch (err) {
      if (target) {
        try { fs.rmSync(target, { force: true }); } catch {}
        try { fs.rmSync(`${target}.json`, { force: true }); } catch {}
      }
      throw new Error(`创建编辑备份失败（${filePath}）：${err?.message || err}`);
    }
  }

  async archiveAsync(filePath, buffer, originalMode = readMode(filePath)) {
    let target = null;
    try {
      await fsp.mkdir(this.directory, { recursive: true });
      const base = path.basename(filePath).replace(/[^\w.\-]+/g, "_").slice(0, 80);
      target = path.join(this.directory, `${Date.now()}_${crypto.randomBytes(3).toString("hex")}_${base}.bak`);
      const sha256 = sha256Of(buffer);
      await fsp.writeFile(target, buffer);
      await fsp.writeFile(`${target}.json`, JSON.stringify({
        ownerHash: this.currentOwner(),
        originalPath: filePath,
        savedAt: new Date().toISOString(),
        bytes: buffer.length,
        sha256,
        ...(typeof originalMode === "number" ? { originalMode } : {})
      }));
      return target;
    } catch (err) {
      if (target) {
        try { await fsp.rm(target, { force: true }); } catch {}
        try { await fsp.rm(`${target}.json`, { force: true }); } catch {}
      }
      throw new Error(`异步创建编辑备份失败（${filePath}）：${err?.message || err}`);
    }
  }

  verifyBackup(backupPath, { allowLegacy = false } = {}) {
    if (!backupPath || !fs.existsSync(backupPath)) {
      throw new Error(`备份文件不存在：${backupPath}`);
    }
    // 只信任当前备份库本身，拒绝符号链接或被替换的旁车元数据。
    const vault = fs.realpathSync(this.directory);
    const belongs = path.dirname(fs.realpathSync(backupPath)) === vault && backupPath.endsWith(".bak");
    if (!belongs || fs.lstatSync(backupPath).isSymbolicLink()) { throw new Error("备份来源无效"); }
    const buf = fs.readFileSync(backupPath);
    const actualSha256 = sha256Of(buf);
    const metaPath = `${backupPath}.json`;
    let meta = null;
    if (fs.existsSync(metaPath) && !fs.lstatSync(metaPath).isSymbolicLink()) {
      try {
        meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      } catch (err) {
        throw new Error(`备份元数据损坏（${metaPath}）：${err?.message || err}`);
      }
    } else {
      throw new Error(`备份完整性校验失败（${backupPath}）：缺少备份元数据。`);
    }
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
      throw new Error(`备份元数据格式无效（${metaPath}），无法恢复。`);
    }
    // 旧版没有归属字段的备份只能通过原本机入口恢复。
    if ((meta.ownerHash ?? "") !== this.currentOwner()) {
      throw new Error("备份不可用");
    }
    const hasMetaSha = Boolean(meta && typeof meta.sha256 === "string" && meta.sha256);
    if (!hasMetaSha) {
      if (!allowLegacy) {
        throw new Error(`备份完整性校验失败（${backupPath}）：缺少 sha256 摘要元数据。`);
      }
    }
    if (typeof meta.bytes === "number" && buf.length !== meta.bytes) {
      throw new Error(`备份完整性校验失败（${backupPath}）：字节长度不匹配（期望 ${meta.bytes}，实际 ${buf.length}）。`);
    }
    if (hasMetaSha && actualSha256 !== meta.sha256) {
      throw new Error(`备份完整性校验失败（${backupPath}）：SHA-256 摘要不匹配。`);
    }
    return {
      buf,
      sha256: actualSha256,
      meta,
      originalPath: meta?.originalPath || "",
      originalMode: typeof meta?.originalMode === "number" ? meta.originalMode : null,
      integrity: hasMetaSha ? "sha256" : "legacy"
    };
  }

  restoreSource(backupPath) {
    try {
      return JSON.parse(fs.readFileSync(`${backupPath}.json`, "utf8")).originalPath || "";
    } catch {
      return "";
    }
  }
}

/** 递归文件操作开始前复核源和映射目标，防止借父目录搬运受保护的子项。 */
function checkTree(source, destination, resolveAllowedPath) {
  const pending = [source];
  while (pending.length) {
    const current = pending.pop();
    // 不跟随链接遍历，真实目标由统一的路径策略校验。
    if (!fs.lstatSync(current).isDirectory()) { continue; }
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const child = resolveAllowedPath(path.join(current, entry.name));
      if (destination) { resolveAllowedPath(path.join(destination, path.relative(source, child))); }
      if (entry.isDirectory()) { pending.push(child); }
    }
  }
}

class FileTaskRunner {
  constructor(vault) {
    this.vault = vault;
  }

  restore({ sourcePath, destPath, resolveAllowedPath }) {
    const canonical = value => process.platform === "win32" ? value.toLowerCase() : value;
    const root = canonical(path.resolve(this.vault.directory)) + path.sep;
    const backup = path.resolve(String(sourcePath || ""));
    if (canonical(path.dirname(backup) + path.sep) !== root || !backup.toLowerCase().endsWith(".bak")) {
      throw new Error(`restore_backup 仅接受备份目录内的 .bak 文件（${this.vault.directory}）。`);
    }
    if (!fs.existsSync(backup)) throw new Error(`备份文件不存在：${backup}`);
    // 备份区只接受自身生成的普通文件，不从链接解析原文或元数据。
    if (fs.lstatSync(backup).isSymbolicLink() || (fs.existsSync(`${backup}.json`) && fs.lstatSync(`${backup}.json`).isSymbolicLink())) {
      throw new Error("备份不能是符号链接");
    }
    const verified = this.vault.verifyBackup(backup, { allowLegacy: true });
    // 指定其他恢复目的地时，原始文件也须处于当前授权范围内。
    if (verified.originalPath) { resolveAllowedPath(verified.originalPath); }
    const target = resolveAllowedPath(destPath || verified.originalPath || this.vault.restoreSource(backup));
    if (!target) throw new Error("无法确定恢复目标，请提供 destPath。");
    return withFileLocks([target], () => {
      const targetMode = verified.originalMode ?? readMode(target);
      const baseline = fs.existsSync(target) ? fs.readFileSync(target) : null;
      const prior = baseline ? this.vault.archive(target, baseline, readMode(target)) : null;
      atomicWriteFilePreserveMode(target, verified.buf, targetMode, baseline);
      return { ok: true, action: "restore_backup", restoredFrom: backup, restoredTo: target, backupIntegrity: verified.integrity, ...(prior ? { preRestoreBackup: prior } : {}) };
    });
  }

  run({ action, sourcePath, destPath, overwrite = false, backupOnDelete = true, trashDir, resolveAllowedPath }) {
    if (action === "restore_backup") return this.restore({ sourcePath, destPath, resolveAllowedPath });
    const source = resolveAllowedPath(sourcePath);
    if (action === "mkdir") {
      fs.mkdirSync(source, { recursive: true });
      return { ok: true, action, path: source };
    }
    if (!fs.existsSync(source)) throw new Error(`源路径不存在：${source}`);
    if (action === "delete") {
      // 删除和移入回收站都影响全部子项。
      checkTree(source, null, resolveAllowedPath);
      return this.#delete(source, { backupOnDelete, trashDir, action });
    }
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
    checkTree(source, destination, resolveAllowedPath);
    // 覆盖已有目录可能移除未在源目录出现的条目。
    if (overwrite && fs.existsSync(destination)) { checkTree(destination, null, resolveAllowedPath); }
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

/**
 * 文件编辑检查点存储，仅保存受影响文件的备份引用和完整性摘要。
 * @param {{directory: string, currentOwner?: Function}} options 检查点目录和归属解析函数
 * @returns {{create: Function, listCheckpoints: Function, restoreCheckpoint: Function}}
 */
export function createCheckpointStore({ directory, currentOwner = () => "" } = {}) {
  const root = path.resolve(String(directory || path.join(os.tmpdir(), "gemini-pilot-hub-checkpoints")));
  fs.mkdirSync(root, { recursive: true });

  const checkpointPath = (checkpointId) => {
    if (!/^[A-Za-z0-9_-]{3,100}$/.test(String(checkpointId || ""))) throw new Error("检查点标识无效。");
    return path.join(root, `${checkpointId}.json`);
  };

  // 无归属的旧检查点只归原默认入口，新检查点保存鉴权主体的摘要。
  const owns = record => record && (record.ownerHash ?? "") === currentOwner();
  const create = ({ reason = "batch_edit", files = [] } = {}) => {
    const checkpointId = `edit-${Date.now()}-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
    const record = {
      checkpointId,
      ownerHash: currentOwner(),
      createdAt: new Date().toISOString(),
      reason: String(reason || "batch_edit").slice(0, 200),
      files: files.filter((item) => item?.backupPath).map((item) => ({
        filePath: item.filePath,
        backupPath: item.backupPath,
        sha256Before: item.sha256Before || null,
        sha256After: item.sha256After || null,
        bytesBefore: item.bytesBefore ?? null,
        originalMode: item.originalMode ?? null
      }))
    };
    const target = checkpointPath(checkpointId);
    const temp = `${target}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(record, null, 2), "utf8");
      fs.renameSync(temp, target);
    } catch (error) {
      try { fs.unlinkSync(temp); } catch {}
      throw new Error(`写入编辑检查点失败：${error?.message || error}`);
    }
    return record;
  };

  const listCheckpoints = ({ limit = 20 } = {}) => {
    const cap = Math.max(1, Math.min(100, Number(limit) || 20));
    return fs.readdirSync(root)
      .filter((name) => name.endsWith(".json"))
      .map((name) => {
        const full = path.join(root, name);
        try { return JSON.parse(fs.readFileSync(full, "utf8")); } catch { return null; }
      })
      .filter(owns)
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))
      .slice(0, cap);
  };

  const restoreCheckpoint = ({ checkpointId, resolveAllowedPath, automatic = false } = {}) => {
    const target = checkpointPath(checkpointId);
    if (!fs.existsSync(target)) throw new Error(`检查点不存在：${checkpointId}`);
    let record;
    try { record = JSON.parse(fs.readFileSync(target, "utf8")); } catch (error) { throw new Error(`检查点元数据损坏：${error?.message || error}`); }
    // 保持列表与按编号恢复同一边界，不透露其他主体的备份细节。
    if (!owns(record)) { throw new Error(`检查点不存在：${checkpointId}`); }
    if (!Array.isArray(record.files) || record.files.length === 0) throw new Error("检查点没有可恢复文件。");

    // 先完成全部路径复核和 SHA-256 校验，再写入任何目标文件。
    const prepared = record.files.map((item) => {
      const verified = backups.verifyBackup(item.backupPath, { allowLegacy: false });
      const targetPath = resolveAllowedPath(item.filePath || verified.originalPath);
      // 检查点和备份清单必须共同指向原目标及同一份内容。
      const originalPath = resolveAllowedPath(verified.originalPath);
      if (targetPath !== originalPath || item.sha256Before !== verified.sha256) {
        throw new Error("检查点目标或 SHA-256 不匹配");
      }
      const prior = fs.existsSync(targetPath) ? fs.readFileSync(targetPath) : null;
      // 异步校验期间可能发生人工修改，自动回滚不得覆盖新版本。
      if (automatic && (!prior || sha256Of(prior) !== item.sha256After)) {
        throw new Error("自动回滚冲突，文件已发生变化，请检查后手动恢复检查点");
      }
      return { targetPath, verified, originalMode: verified.originalMode ?? readMode(targetPath), prior, mode: readMode(targetPath) };
    });
    return withFileLocks(prepared.map(item => item.targetPath), () => restorePrepared(checkpointId, prepared));
  };

  /** 提交和失败补偿均核对基线，防止覆盖检查之后的独立保存。 */
  const restorePrepared = (checkpointId, prepared) => {
    const restored = [];
    try {
      for (const item of prepared) {
        atomicWriteFilePreserveMode(item.targetPath, item.verified.buf, item.originalMode, item.prior);
        restored.push({ filePath: item.targetPath, sha256: item.verified.sha256, bytes: item.verified.buf.length });
      }
    } catch (error) {
      // 恢复中途失败时逆序还原本次已经替换的文件。
      const failed = [];
      for (const item of prepared.slice(0, restored.length).reverse()) {
        try {
          // 原本存在的文件只能覆盖本轮恢复的版本，新建文件也要核对后再撤销。
          if (item.prior) {
            atomicWriteFilePreserveMode(item.targetPath, item.prior, item.mode, item.verified.buf);
          } else {
            checkFileBaseline(item.targetPath, item.verified.buf);
            fs.unlinkSync(item.targetPath);
          }
        } catch (rollbackError) { failed.push(rollbackError); }
      }
      throw new AggregateError([error, ...failed], `恢复失败，回退失败 ${failed.length} 项`);
    }
    return { ok: true, checkpointId, restored };
  };

  return { directory: root, create, listCheckpoints, restoreCheckpoint };
}

/** 指定编辑备份库，未接入请求上下文时沿用本机默认归属。 */
export function setupPatchBackupTarget(dir, currentOwner = () => "") {
  backups.pointTo(dir, currentOwner);
}

export function readPatchBackupTarget() {
  return backups.directory;
}

export function archiveOriginalText(filePath, buffer, originalMode = readMode(filePath)) {
  return backups.archive(filePath, buffer, originalMode);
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

export function applyTextPatch({ filePath, target, replacement, replaceAll = false, dryRun = false, fuzzyMatch = true, expectedSha256 = "", verify = false, rollbackOnFail = false }) {
  if (!fs.existsSync(filePath)) throw new Error(`文件不存在：${filePath}`);
  const buffer = fs.readFileSync(filePath);
  const sha256Before = sha256Of(buffer);
  if (expectedSha256 && sha256Before !== String(expectedSha256).trim().toLowerCase()) {
    const error = new Error(`SHA-256 冲突（${filePath}）：期望 ${expectedSha256}，实际 ${sha256Before}。请重新读取文件后再编辑。`);
    error.code = "EXPECTED_SHA256_MISMATCH";
    error.expectedSha256 = String(expectedSha256).trim().toLowerCase();
    error.actualSha256 = sha256Before;
    throw error;
  }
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
  const originalMode = readMode(filePath);
  const backup = dryRun ? null : backups.archive(filePath, buffer, originalMode);
  let verifyResult = null;
  if (!dryRun) {
    // 备份期间若有其他进程改动原件，则不进入写入和回滚步骤。
    if (!fs.readFileSync(filePath).equals(buffer)) { throw new Error("写入前 SHA-256 冲突"); }
    let committed = false;
    try {
      atomicWriteFilePreserveMode(filePath, output, originalMode, buffer);
      committed = true;
      if (verify) {
        const written = fs.readFileSync(filePath);
        verifyResult = { ok: sha256Of(written) === sha256Of(output), sha256: sha256Of(written) };
        if (!verifyResult.ok) throw new Error("写入后校验摘要不一致。");
      }
    } catch (error) {
      // 仅撤销已成功提交且仍属本次编辑的版本，保留后续人工保存和原始备份。
      if (committed && rollbackOnFail) {
        try {
          atomicWriteFilePreserveMode(filePath, buffer, originalMode, output);
        } catch (rollbackError) {
          error.message += ` 回滚失败：${rollbackError?.message || rollbackError}。原始备份：${backup}`;
        }
      }
      throw error;
    }
  }
  const sha256After = sha256Of(output);
  return {
    ok: true,
    dryRun,
    filePath,
    matchMode: plan.mode,
    replacedCount: plan.count,
    ...snapshot.describe(),
    bytesBefore: buffer.length,
    bytesAfter: output.length,
    sha256Before,
    sha256After,
    ...(verifyResult ? { verify: verifyResult } : {}),
    ...(backup ? { backupPath: backup, undoHint: "使用 fs_manage(action='restore_backup', sourcePath=backupPath) 恢复。" } : {})
  };
}

export function performFilesystemTask(options) {
  return fileTasks.run(options);
}
