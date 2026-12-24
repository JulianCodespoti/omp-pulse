#!/usr/bin/env bash
# Install the packages of the web client if they are not those of its lock file.
# The tooling for tests is made of them as well (scripts/test/sources.mjs), so
# this comes before any of it starts.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../web"
status=75
while [ "$status" -eq 75 ]; do
  [ ! node_modules/.package-lock.json -nt package-lock.json ] || exit 0
  # 75 (EX_TEMPFAIL) comes from a queue in front of npm on a shared machine: no turn yet.
  status=0
  npm ci --no-audit --no-fund >&2 || status=$?
  [ "$status" -ne 75 ] || sleep 1
done
exit "$status"
