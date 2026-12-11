#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
CORE_DIR="${ROOT_DIR}/core"

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js 20+ is required. Install via Homebrew (brew install node) or https://nodejs.org"
  exit 1
fi

if [ ! -d "${ROOT_DIR}/node_modules" ]; then
  echo "[setup] Installing dependencies..."
  (cd "${ROOT_DIR}" && npm install --omit=dev)
fi

if [ $# -gt 0 ]; then
  exec node "${CORE_DIR}/daemon.mjs" "$@"
fi

echo "============================================================"
echo " Gemini Pilot Hub — Cross-Platform Launcher"
echo "============================================================"
echo "  [1] Tailscale Funnel (Recommended: free permanent *.ts.net HTTPS, no domain needed)"
echo "  [2] Cloudflare Quick Tunnel (Instant temporary trycloudflare.com URL)"
echo "  [3] Cloudflare Named Tunnel (Your own domain via tunnel-config.yml)"
echo "  [4] Local Only (127.0.0.1:28790)"
echo ""
read -r -p "Select tunnel mode [1-4] (default 1): " choice
choice="${choice:-1}"

case "${choice}" in
  1) MODE="--tailscale" ;;
  2) MODE="--quick" ;;
  3) MODE="--named" ;;
  4) MODE="--local" ;;
  *) MODE="--tailscale" ;;
esac

echo "[launch] Starting Gemini Pilot Hub (${MODE})..."
exec node "${CORE_DIR}/daemon.mjs" "${MODE}"
