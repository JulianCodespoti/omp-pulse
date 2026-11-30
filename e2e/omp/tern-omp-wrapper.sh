#!/bin/sh
# omp for e2e/omp/verify-tern-handoff.mjs, passed to the harness as OMP_BIN.
#
# A Tern pane's PATH comes from the user's shell, so a wrapper on the harness
# PATH never reaches the tab's omp. The daemon launches the tab by the absolute
# path it resolved (OMP_BIN), which is this script; it finds its per-run
# settings beside the private Tern config the harness exports.
run="$(dirname "$TERN_CONFIG_DIR")"
# shellcheck disable=SC2046  # the flags file is one space-separated line, no spaces inside values
exec "$(cat "$run/tern-handoff-omp-bin")" $(cat "$run/tern-handoff-omp-flags") "$@"
