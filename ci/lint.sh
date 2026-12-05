#!/usr/bin/env bash
# Loop `lint` job (lint-command) — and locally: bash ci/lint.sh   (Loop lints the Dockerfile with hadolint itself)
set -euo pipefail
exec "$(dirname "$0")/run-in-node.sh" '
  set -euo pipefail
  echo "::group::yarn install"; yarn install --immutable; echo "::endgroup::"
  yarn lint:all
'
