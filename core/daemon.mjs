#!/usr/bin/env node
// Gemini Pilot Hub - 守护进程入口（MCP 服务、隧道与桌面浮窗托管）
// SPDX-License-Identifier: AGPL-3.0-only
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { selectTunnelStrategy, TunnelController } from "./daemon-tunnel.mjs";
import { startDailyLogger } from "./logger.mjs";

if (process.argv.includes("--stdio") || process.env.MCP_TRANSPORT === "stdio") {
  await import("./mcp-server.mjs");
  await new Promise(() => {});
}

const BASE_DELAY_MS = 5_000;
const MAX_DELAY_MS = 60_000;
const STABLE_RESET_MS = 60_000;

function resolveDataDir(coreDir, userHome) {
  if (process.env.GEMINI_PILOT_DATA_DIR) {
    return path.resolve(process.env.GEMINI_PILOT_DATA_DIR);
  }
  const insideNodeModules = coreDir.split(path.sep).includes("node_modules");
  return path.resolve(insideNodeModules && userHome ? path.join(userHome, ".gemini-pilot-hub") : coreDir);
}

function ensureConfigReady(configFile, userHome, localAppData) {
  if (!fs.existsSync(configFile)) {
    const isWin = process.platform === "win32";
    const workspace = userHome || process.cwd();
    const initial = {
      host: "127.0.0.1",
      port: 28790,
      quotaPanelEnabled: true,
      secretPath: `/mcp-${crypto.randomBytes(16).toString("hex")}`,
      bearerToken: crypto.randomBytes(24).toString("hex"),
      requireBearerHeader: false,
      authMode: "legacy",
      secretShield: true,
      sensitivePathGuard: true,
      readOnlyMode: false,
      disableShell: false,
      allowAllPaths: false,
      allowedRoots: [workspace],
      defaultWorkspaceDir: workspace,
      defaultCwd: workspace,
      tunnelMode: "",
      publicDomain: "",
      tunnelName: "gemini-pilot",
      agyPath: isWin ? path.join(localAppData, "agy", "bin", "agy.exe") : "agy",
      agyStandardModel: "",
      agyHeavyModel: "",
      geminiCliPath: isWin ? "gemini.cmd" : "gemini",
      geminiCliAuthMode: "auto",
      geminiCliDefaultModel: "",
      agents: {},
      cuaDriverPath: isWin ? path.join(localAppData, "Programs", "Cua", "cua-driver", "bin", "cua-driver.exe") : "",
      chromeDevtoolsBrowserUrl: "auto",
      safeCleanupScript: "",
      disableUpdateCheck: false,
      maxOutputChars: 32000
    };
    fs.writeFileSync(configFile, JSON.stringify(initial, null, 2), "utf8");
    console.log(`[pilot-daemon] Generated initial config: ${configFile}`);
  }
  return JSON.parse(fs.readFileSync(configFile, "utf8").replace(/^\uFEFF/, ""));
}

function killChildTree(child) {
  if (!child?.pid) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 5000 });
      return;
    } catch {}
  } else {
    try {
      process.kill(-child.pid, "SIGTERM");
      return;
    } catch {}
  }
  try { child.kill("SIGKILL"); } catch {}
}

class PilotDaemon {
  constructor() {
    this.isWin = process.platform === "win32";
    this.isMac = process.platform === "darwin";
    this.coreDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
    this.repoRoot = path.resolve(this.coreDir, "..");
    this.userHome = process.env.USERPROFILE || process.env.HOME || os.homedir() || "";
    this.localAppData = process.env.LOCALAPPDATA || path.join(this.userHome, "AppData", "Local");
    this.dataDir = resolveDataDir(this.coreDir, this.userHome);
    fs.mkdirSync(this.dataDir, { recursive: true });

    this.logger = startDailyLogger(this.dataDir, {
      silentConsole: process.env.GEMINI_PILOT_DAEMON_SILENT === "1"
    });

    this.configFile = path.join(this.dataDir, "config.json");
    this.tunnelCfgPath = path.join(this.dataDir, "tunnel-config.yml");
    this.publicUrlFile = path.join(this.dataDir, "current-public-url.txt");
    this.publicQuotaUrlFile = path.join(this.dataDir, "current-quota-panel-url.txt");
    this.cfg = ensureConfigReady(this.configFile, this.userHome, this.localAppData);
    this.port = this.cfg.port || 28790;

    this.tunnelMode = selectTunnelStrategy(process.argv, this.cfg, this.tunnelCfgPath);
    this.tunnel = new TunnelController({
      mode: this.tunnelMode,
      cfg: this.cfg,
      port: this.port,
      rootDir: this.coreDir,
      dataDir: this.dataDir,
      localAppData: this.localAppData,
      tunnelCfgPath: this.tunnelCfgPath,
      publicUrlFile: this.publicUrlFile,
      publicQuotaUrlFile: this.publicQuotaUrlFile,
      logger: this.logger
    });

    this.mcpProc = null;
    this.awakeProc = null;
    this.hudProc = null;
    this.mcpRetryTimer = null;
    this.mcpStableTimer = null;
    this.mcpBackoffMs = BASE_DELAY_MS;
    this.closing = false;
  }

  acquireWakeLock() {
    if (this.closing || process.argv.includes("--no-sleep-lock") || this.cfg.preventSleep === false) return;
    try {
      if (this.isWin) {
        const script = [
          "Add-Type -Namespace Win32 -Name SleepGuard -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint flags);';",
          "[Win32.SleepGuard]::SetThreadExecutionState([uint32]2147483649) | Out-Null;",
          "while ($true) { Start-Sleep -Seconds 60 }"
        ].join(" ");
        this.awakeProc = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script], {
          stdio: "ignore",
          windowsHide: true
        });
        this.awakeProc.on("error", () => { this.awakeProc = null; });
        console.log("[pilot-daemon] Wake lock enabled (Windows)");
      } else if (this.isMac) {
        this.awakeProc = spawn("caffeinate", ["-is", "-w", String(process.pid)], { stdio: "ignore" });
        this.awakeProc.on("error", () => { this.awakeProc = null; });
        console.log("[pilot-daemon] Wake lock enabled (macOS caffeinate)");
      } else if (spawnSync("which", ["systemd-inhibit"], { encoding: "utf8" }).status === 0) {
        this.awakeProc = spawn(
          "systemd-inhibit",
          ["--what=idle", "--who=gemini-pilot-hub", "--why=Pilot MCP daemon", "--mode=block", "sleep", "infinity"],
          { stdio: "ignore", detached: true }
        );
        this.awakeProc.on("error", () => { this.awakeProc = null; });
        console.log("[pilot-daemon] Wake lock enabled (Linux systemd-inhibit)");
      }
    } catch {
      this.awakeProc = null;
    }
  }

  resolvePythonForHud() {
    const candidates = [];
    if (this.cfg.pythonPath && fs.existsSync(this.cfg.pythonPath)) {
      const pyw = path.join(path.dirname(this.cfg.pythonPath), "pythonw.exe");
      if (fs.existsSync(pyw)) candidates.push(pyw);
      candidates.push(this.cfg.pythonPath);
    }
    candidates.push("pythonw.exe", "python.exe");

    for (const item of candidates) {
      if (path.isAbsolute(item)) {
        if (fs.existsSync(item)) return item;
        continue;
      }
      const lookup = spawnSync("where.exe", [item], { encoding: "utf8", windowsHide: true, timeout: 3000 });
      if (lookup.status === 0 && lookup.stdout) {
        const hit = lookup.stdout.split(/\r?\n/).map((line) => line.trim()).find((p) => p && fs.existsSync(p));
        if (hit) return hit;
      }
    }
    return "";
  }

  startDesktopHud() {
    if (!this.isWin || this.closing || process.argv.includes("--no-hud") || this.cfg.hudWidget !== true) return;
    const hudEntry = [
      path.join(this.repoRoot, "hud", "widget.py"),
      path.join(this.coreDir, "widget.py")
    ].find((p) => fs.existsSync(p));

    if (!hudEntry) {
      this.logger.warn("pilot-daemon", "Desktop HUD script not found under hud/widget.py");
      return;
    }
    const pyBin = this.resolvePythonForHud();
    if (!pyBin) {
      this.logger.warn("pilot-daemon", "Python runtime not found; skipping desktop HUD launch");
      return;
    }

    try {
      this.hudProc = spawn(pyBin, [hudEntry, "--data-dir", this.dataDir], {
        cwd: path.dirname(hudEntry),
        stdio: "ignore",
        windowsHide: true
      });
      this.hudProc.on("error", (err) => {
        this.logger.warn("pilot-daemon", `Desktop HUD error: ${err?.message || err}`);
        this.hudProc = null;
      });
      this.hudProc.on("exit", () => { this.hudProc = null; });
      this.logger.info("pilot-daemon", `Desktop HUD launched (pid=${this.hudProc.pid})`);
    } catch (err) {
      this.logger.warn("pilot-daemon", `Failed to start desktop HUD: ${err?.message || err}`);
      this.hudProc = null;
    }
  }

  scheduleMcpRestart(reason) {
    if (this.closing || this.mcpRetryTimer) return;
    if (this.mcpStableTimer) {
      clearTimeout(this.mcpStableTimer);
      this.mcpStableTimer = null;
    }
    const delay = this.mcpBackoffMs;
    this.mcpBackoffMs = Math.min(MAX_DELAY_MS, this.mcpBackoffMs * 2);
    this.logger.error("pilot-daemon", `MCP worker exited (${reason}); restarting in ${delay / 1000}s`);
    this.mcpRetryTimer = setTimeout(() => {
      this.mcpRetryTimer = null;
      this.startMcpWorker();
    }, delay);
  }

  startMcpWorker() {
    if (this.closing) return;
    this.logger.info("pilot-daemon", "Launching Pilot MCP worker...");
    const proc = spawn(process.execPath, [path.join(this.coreDir, "mcp-server.mjs")], {
      cwd: this.coreDir,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: !this.isWin
    });
    this.mcpProc = proc;
    this.tunnel.pipeProcessLogs(proc, "mcp-server");

    if (this.mcpStableTimer) clearTimeout(this.mcpStableTimer);
    this.mcpStableTimer = setTimeout(() => {
      this.mcpStableTimer = null;
      this.mcpBackoffMs = BASE_DELAY_MS;
    }, STABLE_RESET_MS);

    proc.on("error", (err) => {
      if (this.mcpProc === proc) this.mcpProc = null;
      this.scheduleMcpRestart(`error=${err.message}`);
    });
    proc.on("exit", (code, sig) => {
      if (this.mcpProc === proc) this.mcpProc = null;
      this.scheduleMcpRestart(`code=${code}, signal=${sig}`);
    });
  }

  shutdown(reason) {
    if (this.closing) return;
    this.closing = true;
    this.logger.info("pilot-daemon", `Stopping daemon (${reason})...`);
    if (this.mcpRetryTimer) clearTimeout(this.mcpRetryTimer);
    if (this.mcpStableTimer) clearTimeout(this.mcpStableTimer);
    killChildTree(this.hudProc);
    killChildTree(this.awakeProc);
    this.tunnel.stop(killChildTree);
    killChildTree(this.mcpProc);
    process.exit(0);
  }

  run() {
    process.on("SIGINT", () => this.shutdown("SIGINT"));
    process.on("SIGTERM", () => this.shutdown("SIGTERM"));
    process.on("uncaughtException", (err) => {
      this.logger.error("pilot-daemon", `Uncaught exception: ${err?.stack || err}`);
      this.shutdown("uncaughtException");
    });
    process.on("unhandledRejection", (reason) => {
      const msg = reason instanceof Error ? (reason.stack || reason.message) : String(reason);
      this.logger.error("pilot-daemon", `Unhandled rejection: ${msg}`);
    });

    this.logger.info("pilot-daemon", `Supervisor started (pid=${process.pid}, logs=${this.logger.logsDir})`);
    this.acquireWakeLock();
    this.startMcpWorker();
    setTimeout(() => this.startDesktopHud(), 2000).unref();
    this.tunnel.scheduleBoot(1500);
  }
}

new PilotDaemon().run();
