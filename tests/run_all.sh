#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

echo "Running Flux automated test suite..."
node tests/test_pwa_integrity.js
node tests/test_e2e_server.js
echo "ALL TESTS PASSED."
