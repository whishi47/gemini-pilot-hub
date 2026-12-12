// Gemini Pilot Hub - 跨平台进程查询、PATH 刷新与可执行文件解析
// SPDX-License-Identifier: AGPL-3.0-only
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CACHE_TTL_MS = 60_000;
const WIN_EXT_RE = /\.(exe|cmd|bat|com)$/i;

export function execBuffered(binary, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { maxBuffer: 8 * 1024 * 1024, windowsHide: true, ...options }, (err, stdout, stderr) => {
      if (!err) {
        resolve({ stdout, stderr });
        return;
      }
      err.stdout = stdout;
      err.stderr = stderr;
      reject(err);
    });
  });
}

export function checkPidAlive(pid) {
  if (typeof pid !== "number" || !Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/** 终止本次启动的进程。仅独立创建的 POSIX 进程组允许整组清理，返回实际退出确认。 */
export async function killProcessHierarchy(pid, childHandle = null, ownGroup = false) {
  // 避免无效进程号影响当前进程组。
  if (!Number.isSafeInteger(pid) || pid <= 0) { return false; }
  const group = process.platform !== "win32" && ownGroup;
  const alive = () => {
    if (!group) { return checkPidAlive(pid); }
    try { process.kill(-pid, 0); return true; }
    catch (error) { return error.code !== "ESRCH"; }
  };
  if (!alive()) { return true; }
  try {
    // Windows 通过系统工具处理子进程，POSIX 仅向所属进程组发送信号。
    if (process.platform === "win32") {
      await execBuffered("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { timeout: 10000 });
    } else {
      process.kill(group ? -pid : pid, "SIGKILL");
    }
  } catch {
    // 可能在清理期间自然退出，最终以存活探测为准。
    if (childHandle && alive()) {
      try { childHandle.kill("SIGKILL"); } catch { return false; }
    }
  }
  for (let i = 0; i < 40 && alive(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !alive();
}

export function wrapBatchInvocation(command, args = []) {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(String(command || ""))) {
    return {
      exe: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/c", command, ...args]
    };
  }
  return { exe: command, args };
}

export function supportsWinSandboxMode() {
  if (process.platform !== "win32") return true;
  const nums = os.release().split(".").map((n) => Number.parseInt(n, 10) || 0);
  return (nums[0] || 0) > 10 || (nums[2] || 0) >= 26100;
}

export class BinaryLocator {
  constructor(userHome) {
    this.userHome = userHome;
    this.pathSnapshot = { updatedAt: 0, entries: [] };
    this.binCache = new Map();
  }

  readRegistryPathDirs() {
    if (process.platform !== "win32") return [];
    if (Date.now() - this.pathSnapshot.updatedAt < CACHE_TTL_MS) {
      return this.pathSnapshot.entries;
    }

    const collected = [];
    try {
      const cmd = [
        "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;",
        "[Environment]::GetEnvironmentVariable('Path','User');",
        "[Environment]::GetEnvironmentVariable('Path','Machine')"
      ].join(" ");
      const proc = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 6000
      });
      for (const row of String(proc.stdout || "").split(/\r?\n/)) {
        for (const segment of row.split(";")) {
          const resolved = segment.trim().replace(/%([^%]+)%/g, (_, key) => process.env[key] ?? `%${key}%`);
          if (resolved && !resolved.includes("%")) collected.push(resolved);
        }
      }
    } catch {}

    this.pathSnapshot = { updatedAt: Date.now(), entries: Array.from(new Set(collected)) };
    return this.pathSnapshot.entries;
  }

  enrichEnvPath(basePath = "") {
    const existing = String(basePath || "").split(path.delimiter).filter(Boolean);
    const seen = new Set(existing.map((entry) => entry.toLowerCase()));
    const additions = this.readRegistryPathDirs().filter((dir) => !seen.has(dir.toLowerCase()));
    return additions.length ? [...existing, ...additions].join(path.delimiter) : basePath;
  }

  resolveNewestGlob(patterns) {
    for (const spec of patterns) {
      const tokens = spec.split(/[\\/]/);
      const wildcardPos = tokens.indexOf("*");
      if (wildcardPos === -1) {
        if (fs.existsSync(spec)) return spec;
        continue;
      }
      const parent = tokens.slice(0, wildcardPos).join(path.sep);
      const suffix = tokens.slice(wildcardPos + 1).join(path.sep);
      try {
        const matches = fs.readdirSync(parent, { withFileTypes: true })
          .filter((dirent) => dirent.isDirectory())
          .map((dirent) => path.join(parent, dirent.name, suffix))
          .filter((full) => fs.existsSync(full))
          .map((full) => ({ full, mtime: fs.statSync(full).mtimeMs }))
          .sort((a, b) => b.mtime - a.mtime);
        if (matches.length) return matches[0].full;
      } catch {}
    }
    return null;
  }

  locateUncached(query) {
    const trimmed = String(query || "").trim();
    if (!trimmed) return null;
    if (/[\\/]/.test(trimmed)) {
      const resolved = path.resolve(trimmed);
      return fs.existsSync(resolved) ? resolved : null;
    }

    try {
      const tool = process.platform === "win32" ? "where.exe" : "which";
      const proc = spawnSync(tool, [trimmed], { windowsHide: true, encoding: "utf8", timeout: 3000 });
      if (proc.status === 0 && proc.stdout) {
        const rows = proc.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
        const filtered = process.platform === "win32" ? rows.filter((p) => WIN_EXT_RE.test(p)) : rows;
        const hit = filtered.find((p) => fs.existsSync(p));
        if (hit) return hit;
      }
    } catch {}

    if (process.platform === "win32") {
      const suffixes = /\.[a-z0-9]+$/i.test(trimmed) ? [""] : [".exe", ".cmd", ".bat", ".com"];
      for (const folder of this.readRegistryPathDirs()) {
        for (const ext of suffixes) {
          const probe = path.join(folder, `${trimmed}${ext}`);
          if (WIN_EXT_RE.test(probe) && fs.existsSync(probe)) return probe;
        }
      }
      return null;
    }

    const unixFolders = [
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
      path.join(this.userHome, ".local", "bin"),
      path.join(this.userHome, ".npm-global", "bin"),
      path.join(this.userHome, ".bun", "bin")
    ];
    for (const folder of unixFolders) {
      const probe = path.join(folder, trimmed);
      if (fs.existsSync(probe)) return probe;
    }
    return null;
  }

  locate(query) {
    const cacheKey = String(query || "").trim().toLowerCase();
    const cached = this.binCache.get(cacheKey);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS && (cached.result === null || fs.existsSync(cached.result))) {
      return cached.result;
    }
    const result = this.locateUncached(query);
    this.binCache.set(cacheKey, { at: Date.now(), result });
    return result;
  }

  unwrapCmdWrapper(binPath, knownRelativeJs = []) {
    if (!binPath) return null;
    if (process.platform !== "win32" || !/\.(cmd|bat)$/i.test(binPath)) {
      return { exe: binPath, argsPrefix: [], unwrapped: "direct" };
    }

    const folder = path.dirname(binPath);
    for (const relPath of knownRelativeJs) {
      const target = path.resolve(folder, relPath);
      if (fs.existsSync(target)) {
        return { exe: process.execPath, argsPrefix: [target], unwrapped: "node-known" };
      }
    }

    try {
      const stat = fs.statSync(binPath);
      if (stat.size <= 4096) {
        const script = fs.readFileSync(binPath, "utf8");
        const directExe = script.match(/^\s*["']?%dp0%[\\/]([^"'\r\n]+?\.(?:exe|com))["']?\s+%\*\s*$/im);
        if (directExe) {
          const target = path.resolve(folder, directExe[1]);
          if (fs.existsSync(target)) return { exe: target, argsPrefix: [], unwrapped: "exe-shim" };
        }
        const nodeEntry = script.match(/["']?%_prog%["']?\s+["']?%dp0%[\\/]([^"'\r\n]+?)["']?\s+%\*\s*$/im);
        if (nodeEntry) {
          const target = path.resolve(folder, nodeEntry[1]);
          if (fs.existsSync(target) && fs.statSync(target).isFile()) {
            return { exe: process.execPath, argsPrefix: [target], unwrapped: "node-shim" };
          }
        }
        if (/DeepSeek Harness\.exe/i.test(script) && /dsh-desktop-host/i.test(script)) {
          const electronHost = path.resolve(folder, "..", "..", "..", "..", "DeepSeek Harness.exe");
          const cliTail = ["dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js"];
          const candidates = [
            path.resolve(folder, "..", "..", "..", "app.asar", ...cliTail),
            path.resolve(folder, "..", "..", "..", "app.asar.unpacked", ...cliTail),
            path.resolve(folder, "..", "..", "..", "app", ...cliTail)
          ];
          const cliScript = candidates.find((p) => fs.existsSync(p)) || candidates[0];
          if (fs.existsSync(electronHost)) {
            return {
              exe: electronHost,
              argsPrefix: ["--expose-internals", cliScript],
              env: { ELECTRON_RUN_AS_NODE: "1" },
              unwrapped: "dsh-electron"
            };
          }
        }
      }
    } catch {}

    return { exe: binPath, argsPrefix: [], unwrapped: "direct" };
  }
}
