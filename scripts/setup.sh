#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
CORE_DIR="${ROOT_DIR}/core"
DATA_DIR="${GEMINI_PILOT_DATA_DIR:-${CORE_DIR}}"
CONFIG_PATH="${DATA_DIR}/config.json"

echo "=== Gemini Pilot Hub — macOS / Linux Setup ==="

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js 20+ not found. Please install Node.js 20+ first."
  exit 1
fi
echo "[OK] Node.js: $(node -v)"

echo "[1/3] Installing npm dependencies..."
(cd "${ROOT_DIR}" && npm install --omit=dev)

echo "[2/3] Scanning locally installed CLI agents..."
node -e '
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const presets = ["agy","gemini","claude","codex","cline","opencode","aider","dsh"];
const extraDirs = ["/opt/homebrew/bin","/usr/local/bin","/usr/bin", path.join(process.env.HOME||"",".local","bin"), path.join(process.env.HOME||"",".npm-global","bin")];
for (const id of presets) {
  let found = "";
  const r = spawnSync("which", [id], { encoding: "utf8" });
  if (r.status === 0 && r.stdout.trim()) found = r.stdout.trim().split("\n")[0];
  if (!found) {
    for (const d of extraDirs) {
      const p = path.join(d, id);
      if (fs.existsSync(p)) { found = p; break; }
    }
  }
  console.log(`  - ${id.padEnd(10)} : ${found ? "INSTALLED (" + found + ")" : "not installed"}`);
}
'

echo "[3/3] Checking tunnel tools..."
command -v tailscale >/dev/null 2>&1 && echo "  [OK] tailscale found (recommended for free permanent HTTPS via Tailscale Funnel)" || echo "  [INFO] tailscale not found (install from https://tailscale.com for free permanent HTTPS)"
command -v cloudflared >/dev/null 2>&1 && echo "  [OK] cloudflared found" || echo "  [INFO] cloudflared not found (optional)"

echo ""
echo "Setup complete! Start with:"
echo "  bash scripts/start.sh                # Interactive tunnel picker"
echo "  node core/daemon.mjs --tailscale"
echo "  node core/mcp-server.mjs --stdio      # Standard stdio MCP for Claude/Cursor/VS Code"
echo ""
echo "Tip: Toggle agents in core/config.json under agents.<id>.enabled; view the OAuth PIN with node core/mcp-server.mjs --oauth-pin."
