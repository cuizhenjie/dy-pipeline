#!/usr/bin/env bash
# Platform deploy run: boot the Harness web app (the browser-facing half of
# DSH Desktop) on 127.0.0.1:5000. Harness rejects wildcard hosts on purpose;
# the platform proxy reaches the loopback address inside this container.
# The per-process auth token is printed to stdout — read it from deploy logs.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
cd "$PROJECT_DIR"

export DSH_HOME="${DSH_HOME:-$PROJECT_DIR/.dsh-home}"
mkdir -p "$DSH_HOME"

exec node build/harness-node-entry.mjs \
  node_modules/@deepseek-ai/dsh/lib/bin.js \
  web --host 127.0.0.1 --port 5000 --no-open
