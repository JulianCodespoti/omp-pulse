#!/usr/bin/env bash
# Called by zsh on macOS and bash on Linux. Read both the install and PATH
# lines in this shell, not in a subshell with a different command search path.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${VM_KIND:-} == github-hosted ]]
if command -v omp || command -v omp-pulse; then exit 1; fi
test ! -e "$HOME/.omp"
sed -n '/curl .*https:\/\/omp\.sh\/install[ )]/{p;n;p;}' README.md > "$RUNNER_TEMP/install-omp.sh"
# shellcheck source=/dev/null
source "$RUNNER_TEMP/install-omp.sh"
omp --version
dirname "$(command -v omp)" >> "$GITHUB_PATH"
