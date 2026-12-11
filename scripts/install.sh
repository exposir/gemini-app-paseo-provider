#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
BIN_DIR="$ROOT_DIR/bin"
LOCAL_BIN="$HOME/.local/bin"
BRIDGE_BIN="$BIN_DIR/gemini-app-bridge"
SIGN_ID="${GEMINI_APP_BRIDGE_SIGN_ID:-}"

echo "[1/4] Building native Swift bridge (gemini-app-bridge)..."
mkdir -p "$BIN_DIR" "$LOCAL_BIN"
swiftc -O -framework Cocoa -framework ApplicationServices \
  "$ROOT_DIR/bridge/main.swift" -o "$BRIDGE_BIN.tmp"
if [[ -n "$SIGN_ID" ]]; then
  codesign --force --sign "$SIGN_ID" "$BRIDGE_BIN.tmp"
fi
mv -f "$BRIDGE_BIN.tmp" "$BRIDGE_BIN"
ln -sf "$BRIDGE_BIN" "$LOCAL_BIN/gemini-app-bridge"
echo "  -> Built $BRIDGE_BIN"

echo "[2/4] Installing npm dependencies & building TypeScript..."
cd "$ROOT_DIR"
npm install --no-audit --no-fund
npm run build

echo "[3/4] Running bridge doctor..."
"$BRIDGE_BIN" doctor || true

echo "[4/4] Next steps:"
echo "  1. Grant Accessibility permission to: $BRIDGE_BIN"
echo "     System Settings -> Privacy & Security -> Accessibility"
echo "  2. (Recommended) Add the MCP relay to ~/.gemini/config/mcp_config.json so Gemini.app pushes lossless Markdown back to Paseo:"
NODE_BIN="$(command -v node)"
echo "     \"gemini-app-paseo-relay\": { \"command\": \"$HOME/.local/bin/gemini-mac-control\", \"args\": [\"proxy\", \"$NODE_BIN\", \"$ROOT_DIR/mcp-relay/relay.mjs\"], \"trust\": true }"
echo "  3. Install into Paseo:"
echo "     paseo plugin install \"$ROOT_DIR\""
