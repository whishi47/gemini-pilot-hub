// Gemini Pilot Hub - 桌面 CUA 桥接。
// SPDX-License-Identifier: AGPL-3.0-only
import { APP_VERSION } from "./version.mjs";
import fs from "node:fs";
import path from "node:path";
import { StdioMcpBridge } from "./bridge-stdio.mjs";

const STRUCTURED_TEXT_TOOLS = [
  "clipboard_read", "clipboard_write", "bring_to_front", "launch_app", "kill_app",
  "set_window_frame", "browser_prepare", "browser_dialog", "browser_download",
  "browser_set_input_files", "browser_pointer", "browser_motion_policy",
  "start_recording", "stop_recording", "get_recording_state", "replay_trajectory",
  "list_apps", "verify_state", "health_report", "check_permissions",
  "get_screen_size", "get_cursor_position", "debug_window_info"
];

function defaultDriverPath() {
  if (process.env.CUA_DRIVER_PATH) return process.env.CUA_DRIVER_PATH;
  const local = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || "", "AppData", "Local");
  return path.join(local, "Programs", "Cua", "cua-driver", "bin", "cua-driver.exe");
}

class DesktopBridge extends StdioMcpBridge {
  constructor() {
    super({
      label: "cua-bridge",
      clientName: "gemini-pilot-hub-cua-bridge",
      clientVersion: APP_VERSION,
      structuredTextTools: STRUCTURED_TEXT_TOOLS
    });
    this.binaryPath = defaultDriverPath();
  }

  configure(value) {
    if (typeof value === "string" && value.trim()) this.binaryPath = value.trim();
  }

  async planConnection() {
    return { command: this.binaryPath, args: ["mcp"], mode: "driver" };
  }

  status() {
    return {
      binaryPath: this.binaryPath,
      binaryExists: Boolean(this.binaryPath) && fs.existsSync(this.binaryPath),
      connected: this.connected,
      serverVersion: this.serverVersion
    };
  }
}

const bridge = new DesktopBridge();

export function attachDesktopBridge(cuaDriverPath) {
  bridge.configure(cuaDriverPath);
}

export function readDesktopBridgeStatus() {
  return bridge.status();
}

export async function invokeDesktopBridge(toolName, rawArgs = {}, timeoutMs = 60000) {
  return bridge.invoke(toolName, rawArgs, timeoutMs);
}

export function detachDesktopBridge() {
  bridge.reset();
}
