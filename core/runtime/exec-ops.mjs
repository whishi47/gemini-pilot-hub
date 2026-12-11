// Gemini Pilot Hub - 执行与诊断引擎。
// SPDX-License-Identifier: AGPL-3.0-only
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

import { runCapturedCommand, runBoundedCommand } from "./fs-ops.mjs";
import { locatePaths } from "./search-ops.mjs";
import { condenseLogText } from "./memory-vision.mjs";

class CommandComposer {
  static #stamp(prefix, extension, directory) {
    const target = directory || os.tmpdir();
    fs.mkdirSync(target, { recursive: true });
    return path.join(target, `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}${extension}`);
  }

  static powershell(command, { tmpDir, prefix = "hub_ps" } = {}) {
    const header = "[Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false)\r\n$ProgressPreference = 'SilentlyContinue'\r\n";
    const wrapped = header + String(command || "");
    const encoded = Buffer.from(wrapped, "utf16le").toString("base64");
    if (encoded.length <= 28000) {
      return { args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], tmpFile: null, mode: "encoded", cleanup() {} };
    }
    const file = this.#stamp(prefix, ".ps1", tmpDir);
    fs.writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(wrapped, "utf8")]));
    return {
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file],
      tmpFile: file,
      mode: "file",
      cleanup() { try { fs.rmSync(file, { force: true }); } catch {} }
    };
  }

  static shell(command, { tmpDir, prefix = "hub_sh" } = {}) {
    if (process.platform === "win32") {
      return { exe: "powershell.exe", ...this.powershell(command, { tmpDir, prefix }) };
    }
    const shell = fs.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
    const text = String(command || "");
    if (text.length <= 24000) {
      return { exe: shell, args: ["-c", text], tmpFile: null, mode: "posix-inline", cleanup() {} };
    }
    const file = this.#stamp(prefix, ".sh", tmpDir);
    fs.writeFileSync(file, text, "utf8");
    return {
      exe: shell,
      args: [file],
      tmpFile: file,
      mode: "posix-file",
      cleanup() { try { fs.rmSync(file, { force: true }); } catch {} }
    };
  }

  static script({ runtime, code, esm = false, tmpDir }) {
    const extension = runtime === "python" ? ".py" : (esm ? ".mjs" : ".cjs");
    const file = this.#stamp("hub_script", extension, tmpDir);
    fs.writeFileSync(file, String(code || ""), "utf8");
    return { filePath: file, cleanup() { try { fs.rmSync(file, { force: true }); } catch {} } };
  }
}

class DiagnosticRunner {
  static async #npxTool(projectDir, tool, args, timeoutMs) {
    const windows = process.platform === "win32";
    const local = path.join(projectDir, "node_modules", ".bin", windows ? `${tool}.cmd` : tool);
    if (fs.existsSync(local)) {
      return windows
        ? runBoundedCommand(process.env.ComSpec || "cmd.exe", ["/d", "/c", local, ...args], { cwd: projectDir, timeoutMs })
        : runBoundedCommand(local, args, { cwd: projectDir, timeoutMs });
    }
    return windows
      ? runBoundedCommand(process.env.ComSpec || "cmd.exe", ["/d", "/c", "npx", "--no-install", tool, ...args], { cwd: projectDir, timeoutMs })
      : runBoundedCommand("npx", ["--no-install", tool, ...args], { cwd: projectDir, timeoutMs });
  }

  static async run({ projectDir, kind = "auto", timeoutMs = 45000 }) {
    if (!fs.existsSync(projectDir)) throw new Error(`项目目录不存在：${projectDir}`);
    const resolved = kind === "auto"
      ? (fs.existsSync(path.join(projectDir, "tsconfig.json")) ? "tsc" : "node_syntax")
      : kind;

    if (resolved === "tsc" || resolved === "eslint") {
      const tool = resolved === "tsc" ? "tsc" : "eslint";
      const args = resolved === "tsc" ? ["--noEmit", "--pretty", "false"] : [".", "--format", "compact"];
      const result = await this.#npxTool(projectDir, tool, args, timeoutMs);
      const combined = `${result.stdout || ""}\n${result.stderr || ""}`.trim();
      const pattern = resolved === "tsc" ? /error TS\d+:/i : /Error -/i;
      const lines = combined.split(/\r?\n/).filter(Boolean);
      const problems = lines.filter((line) => pattern.test(line));
      if (result.exitCode === 0) {
        return { ok: true, kind: resolved, projectDir, errorCount: 0, output: (combined || "0 issues").slice(0, 6000) };
      }
      return {
        ok: false,
        kind: resolved,
        projectDir,
        errorCount: problems.length || 1,
        diagnostics: problems.slice(0, 60),
        ...(resolved === "tsc" ? { rawTail: combined.slice(-4000) } : {})
      };
    }

    if (resolved === "node_syntax") {
      const found = locatePaths({ rootDir: projectDir, pattern: "*.*js", maxResults: 120 });
      const files = found.files.filter((item) => /\.(m?js|cjs)$/i.test(item)).slice(0, 80);
      const errors = [];
      const deadline = Date.now() + Math.max(5000, timeoutMs);
      for (const relative of files) {
        const left = deadline - Date.now();
        if (left <= 500) {
          errors.push({ file: relative, error: `诊断超时（${timeoutMs}ms）` });
          break;
        }
        try {
          const result = await runCapturedCommand(process.execPath, ["--check", path.join(projectDir, relative)], {
            cwd: projectDir,
            timeout: Math.min(10000, left)
          });
          if (result.stderr) errors.push({ file: relative, error: result.stderr.trim().slice(0, 400) });
        } catch (error) {
          errors.push({ file: relative, error: (error.stderr || error.message || "").trim().slice(0, 400) });
        }
      }
      return {
        ok: errors.length === 0,
        kind: "node_syntax",
        projectDir,
        filesChecked: files.length,
        errorCount: errors.length,
        diagnostics: errors.slice(0, 40)
      };
    }

    throw new Error(`不支持的诊断类型：${kind}`);
  }
}

class CheckExecutor {
  static async run(checks, resolveAllowedPath, { timeoutSec = 45, defaultCwd } = {}) {
    const results = await Promise.all(checks.map(async (check, index) => {
      const name = check.name || `check_${index + 1}`;
      const cwd = resolveAllowedPath(check.cwd || defaultCwd || process.cwd());
      const started = Date.now();
      const invocation = CommandComposer.shell(check.command, { prefix: `hub_chk_${index}` });
      try {
        const outcome = await runBoundedCommand(invocation.exe, invocation.args, {
          cwd,
          timeoutMs: (check.timeoutSec || timeoutSec) * 1000,
          maxOutputBytes: 2 * 1024 * 1024
        });
        const combined = `${outcome.stdout || ""}\n${outcome.stderr || ""}`.trim();
        const compact = condenseLogText(combined, { maxChars: 2000, headLines: 12, tailLines: 20 });
        const ok = outcome.exitCode === 0 && outcome.signal !== "TIMEOUT";
        return { name, ok, exitCode: outcome.exitCode ?? 1, durationMs: Date.now() - started, output: compact.text };
      } catch (error) {
        const compact = condenseLogText(error?.message || String(error), { maxChars: 2500, headLines: 12, tailLines: 25 });
        return { name, ok: false, exitCode: error.code ?? 1, durationMs: Date.now() - started, output: compact.text };
      } finally {
        invocation.cleanup();
      }
    }));
    const passed = results.filter((item) => item.ok).length;
    return { allPassed: passed === results.length, passedCount: passed, failedCount: results.length - passed, results };
  }
}

export async function diagnoseProject(options) {
  return DiagnosticRunner.run(options);
}

export function composePowerShellCommand(command, options) {
  return CommandComposer.powershell(command, options);
}

export function composeShellCommand(command, options) {
  return CommandComposer.shell(command, options);
}

export function stageTempScript(options) {
  return CommandComposer.script(options);
}

export async function executeChecks(checks, resolveAllowedPath, options) {
  return CheckExecutor.run(checks, resolveAllowedPath, options);
}
