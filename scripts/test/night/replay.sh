#!/usr/bin/env bash
# Run from the clean tree being photographed. The very same camera script is
# used on both sides, including when the older tree predates the comparison.
set -euo pipefail
kit=$(cd "$(dirname "$0")" && pwd)
[[ $# = 1 && ! -e $1 ]] || { echo 'give a fresh output path' >&2; exit 2; }
[ -z "$(git status --porcelain --untracked-files=normal)" ] || { echo 'use a clean checkout' >&2; exit 1; }
sha=$(git rev-parse HEAD)
server=$(scripts/release/release-id.sh daemon)
client=$(scripts/release/release-id.sh client)
[ -x "target/parts/omp-pulse-$server" ] || { echo "get daemon $server from the hosted run" >&2; exit 1; }
unset OMP_PULSE_TEST_BIN OMP_PULSE_TEST_CLIENT OMP_PULSE_TEST_MODEL
exec e2e/with-test-daemon.sh --isolated-agent node "$kit/record.mjs" "$(realpath -m "$1")" "$sha" "$server" "$client"
