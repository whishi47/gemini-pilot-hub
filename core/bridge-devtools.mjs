// Gemini Pilot Hub - Chrome DevTools 桥接。
// SPDX-License-Identifier: AGPL-3.0-only
import { APP_VERSION } from "./version.mjs";
import fs from "node:fs";
import dns from "node:dns/promises";
import os from "node:os";
import path from "node:path";
import { StdioMcpBridge } from "./bridge-stdio.mjs";

const HOME = process.env.USERPROFILE || process.env.HOME || "";
const DEFAULT_PROFILE = path.join(HOME || os.tmpdir(), ".cache", "gemini-pilot-hub-chrome");
const DEFAULT_SCRIPT = HOME
  ? path.join(HOME, ".gemini", "config", "mcp-chrome-devtools", "node_modules", "chrome-devtools-mcp", "out", "Default", "gen", "src", "bin", "chrome-devtools-mcp.js")
  : "";

class BrowserBridge extends StdioMcpBridge {
  constructor() {
    super({ label: "devtools-bridge", clientName: "gemini-pilot-hub-devtools-bridge", clientVersion: APP_VERSION });
    Object.assign(this, {
      script: DEFAULT_SCRIPT,
      node: process.execPath || "node",
      browserUrl: "auto",
      wsEndpoint: "",
      autoConnect: false,
      channel: "",
      fallbackToLaunch: true,
      userDataDir: DEFAULT_PROFILE,
      isolated: false
    });
  }

  configure(input, nodeExe) {
    if (typeof input === "string" && input.trim()) this.script = input.trim();
    if (typeof nodeExe === "string" && nodeExe.trim()) this.node = nodeExe.trim();
    if (!input || typeof input !== "object") return;
    const options = input;
    if (typeof options.scriptPath === "string" && options.scriptPath.trim()) this.script = options.scriptPath.trim();
    if (typeof options.nodeExe === "string" && options.nodeExe.trim()) this.node = options.nodeExe.trim();
    if (typeof options.wsEndpoint === "string") this.wsEndpoint = options.wsEndpoint.trim();
    else if (typeof options.browserUrl === "string" && options.browserUrl.trim()) this.wsEndpoint = "";
    if (typeof options.browserUrl === "string") this.browserUrl = options.browserUrl.trim();
    if (typeof options.autoConnect === "boolean") this.autoConnect = options.autoConnect;
    if (typeof options.channel === "string") this.channel = options.channel.trim();
    if (typeof options.fallbackToLaunch === "boolean") this.fallbackToLaunch = options.fallbackToLaunch;
    if (typeof options.userDataDir === "string") this.userDataDir = options.userDataDir.trim() || DEFAULT_PROFILE;
    if (typeof options.isolated === "boolean") this.isolated = options.isolated;
  }

  async #probe(url, timeout = 500) {
    const base = String(url || "").replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(base)) return null;
    try {
      const parsed = new URL(base);
      const host = parsed.hostname.toLowerCase();
      if (!new Set(["127.0.0.1", "localhost", "::1", "[::1]"]).has(host)) return null;
      const addresses = await dns.lookup(host.replace(/^\[|\]$/g, ""), { all: true });
      if (addresses.some((entry) => !new Set(["127.0.0.1", "::1"]).has(entry.address))) return null;
    } catch {
      return null;
    }
    try {
      const response = await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(timeout), redirect: "error" });
      if (!response.ok) return null;
      const info = await response.json();
      if (!info?.webSocketDebuggerUrl && !info?.Browser) return null;
      return { base, browser: info.Browser || "Chrome" };
    } catch {
      return null;
    }
  }

  async planConnection({ forceIsolated = false } = {}) {
    if (forceIsolated && this.connected && this.mode !== "launched-isolated") this.reset();
    if (!this.script || !fs.existsSync(this.script)) {
      throw new Error(`chrome-devtools-mcp 脚本不存在：${this.script}，请在 config.json 中配置 chromeDevtoolsScript。`);
    }
    const args = [this.script];
    let mode = "launched";
    let attachedUrl = null;

    if (!forceIsolated && this.wsEndpoint) {
      args.push("--wsEndpoint", this.wsEndpoint);
      mode = "wsEndpoint";
      attachedUrl = this.wsEndpoint;
    } else if (!forceIsolated && this.browserUrl && this.browserUrl.toLowerCase() !== "auto") {
      const probed = await this.#probe(this.browserUrl, 700);
      if (probed) {
        args.push("--browserUrl", probed.base);
        mode = "browserUrl";
        attachedUrl = probed.base;
      } else if (!this.fallbackToLaunch) {
        throw new Error("浏览器调试地址未通过本机连接检查");
      } else {
        console.error(`[devtools-bridge] 调试端点 ${this.browserUrl} 不可达，回退到本地启动。`);
      }
    } else if (!forceIsolated && this.browserUrl.toLowerCase() === "auto") {
      const probed = await this.#probe("http://127.0.0.1:9222", 400);
      if (probed) {
        args.push("--browserUrl", probed.base);
        mode = "auto-9222";
        attachedUrl = probed.base;
      }
    }

    if (!attachedUrl && !forceIsolated && this.autoConnect) {
      args.push("--autoConnect");
      if (this.channel) args.push("--channel", this.channel);
      mode = "autoConnect";
    } else if (!attachedUrl) {
      if (this.channel) args.push("--channel", this.channel);
      if (forceIsolated || this.isolated) {
        args.push("--isolated");
        mode = "launched-isolated";
      } else if (this.userDataDir) {
        args.push("--userDataDir", this.userDataDir);
      }
    }
    return { command: this.node, args, mode, attachedUrl };
  }

  status() {
    return {
      scriptPath: this.script,
      scriptExists: Boolean(this.script) && fs.existsSync(this.script),
      ...super.statusBase(),
      configuredBrowserUrl: this.browserUrl,
      configuredWsEndpoint: Boolean(this.wsEndpoint),
      configuredAutoConnect: this.autoConnect,
      configuredUserDataDir: this.userDataDir,
      configuredIsolated: this.isolated
    };
  }

  async invoke(toolName, rawArgs = {}, timeoutMs = 60000) {
    const first = await super.invoke(toolName, rawArgs, timeoutMs);
    const profileLocked = (text) => /already running.*(?:chrome-profile|user-?data-?dir|profile)|Use --isolated/i.test(text);
    const firstText = first.content.map((item) => item?.text || "").join("\n");
    if (first.isError && this.mode === "launched" && profileLocked(firstText)) {
      this.reset();
      return super.invoke(toolName, rawArgs, timeoutMs, { forceIsolated: true });
    }
    return first;
  }

  async reattach(overrides = {}) {
    this.configure(overrides);
    this.reset();
    await super.invoke("list_tools", {}, 10000);
    return this.status();
  }
}

const bridge = new BrowserBridge();

export function attachBrowserBridge(scriptPathOrOpts, nodeExe) {
  bridge.configure(scriptPathOrOpts, nodeExe);
}

export function readBrowserBridgeStatus() {
  return bridge.status();
}

// 连接重建与命令串行，前一次失败不影响后续调用。
let queue = Promise.resolve();
function enqueue(operation) {
  const result = queue.then(operation);
  queue = result.catch(() => undefined);
  return result;
}

/** 根据指定调试地址重新连接，等待先前操作结束。 */
export async function reattachBrowserBridge(overrideOpts = {}) {
  return enqueue(() => bridge.reattach(overrideOpts));
}

export async function invokeBrowserBridge(toolName, rawArgs = {}, timeoutMs = 60000) {
  return enqueue(() => bridge.invoke(toolName, rawArgs, timeoutMs));
}

export function detachBrowserBridge() {
  bridge.reset();
}
