#!/usr/bin/env bash
# Runs a command in node:22 (the .nvmrc version) with the repo mounted at the SAME path — coverage paths stay valid
# for SonarQube — and node_modules in throw-away volumes (never mixed with the host's macOS/arm64 ones).
# Used by ci/test.sh and ci/lint.sh; without Docker (or inside the container) the command runs directly.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ "${INSIDE_NODE:-}" = "1" ] || ! docker info >/dev/null 2>&1; then
  exec bash -c "$*"
fi
exec docker run --rm -e INSIDE_NODE=1 -e CI="${CI:-}" \
  -v "$PWD":"$PWD" -w "$PWD" \
  -v "$PWD/node_modules" -v "$PWD/packages/app/node_modules" -v "$PWD/packages/backend/node_modules" \
  node:22-bookworm bash -c "$*"
