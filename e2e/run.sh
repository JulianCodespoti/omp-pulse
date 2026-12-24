#!/usr/bin/env bash
# Run end-to-end suites, each against its own throwaway daemon: e2e/lib/run.mjs,
# which says how.
#
#   e2e/run.sh browser                        # every suite in e2e/browser/
#   e2e/run.sh omp browser android            # several tiers, in that order
#   e2e/run.sh e2e/browser/verify-send.mjs    # one suite
#   e2e/run.sh --shard 2/4 browser            # the second of four equal parts
#   e2e/run.sh --jobs 1 browser               # one after the other
here="$(dirname "${BASH_SOURCE[0]}")"
"$here/../scripts/test/packages.sh" || exit
exec node "$here/lib/run.mjs" "$@"
