#!/usr/bin/env bash
# Platform deploy build: install the runtime dependencies Harness needs.
# Electron itself is never built here — the service runs the Harness web app
# on Node, not the desktop shell.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
cd "$PROJECT_DIR"

npm ci --no-audit --no-fund
