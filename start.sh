#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

PORT="${PORT:-3000}"
URL="http://localhost:${PORT}"

echo "=============================================="
echo "  Flux v0.8.0 - Local Server"
echo "=============================================="

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js is not installed or not in PATH."
  echo "Please install Node.js v22.5+ (recommended v24+)."
  exit 1
fi

read -r -p "Open Flux in your default browser at ${URL}? [y/N]: " OPEN_BROWSER
if [[ "${OPEN_BROWSER}" =~ ^[Yy]$ ]]; then
  if command -v open >/dev/null 2>&1; then
    open "${URL}" >/dev/null 2>&1 || true
  elif command -v xdg-open >/dev/null 2>&1; then
    xdg-open "${URL}" >/dev/null 2>&1 || true
  fi
fi

echo "Starting server on ${URL} ..."
exec node server/server.js
