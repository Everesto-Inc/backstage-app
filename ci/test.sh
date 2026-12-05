#!/usr/bin/env bash
# Loop `tests` job (test-command) — and locally: bash ci/test.sh
#   install · dependency audit (high+, exceptions in .yarnrc.yml) · type check · unit tests + coverage (coverage/lcov.info → SonarQube)
set -euo pipefail
exec "$(dirname "$0")/run-in-node.sh" '
  set -euo pipefail
  echo "::group::yarn install"; yarn install --immutable; echo "::endgroup::"
  yarn npm audit --all --recursive --severity high
  yarn tsc --pretty false
  CI=true yarn backstage-cli repo test --coverage
'
