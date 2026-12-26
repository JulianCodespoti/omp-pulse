#!/usr/bin/env bash
# The test must never use a developer's default model or credentials. Only run
# omp against the isolated profile's loopback fixture model.
set -eu
[[ ${PI_CODING_AGENT_DIR:?} == "${HOME%/home}/agent" ]] || exit 2
# Preserve the daemon's explicit opt-out for unattended jobs. Never inherit
# an opt-in, credentials or the developer's other omp settings.
qa=()
if [[ ${PI_AUTO_QA:-} == 0 ]]; then qa=(PI_AUTO_QA=0); fi
# Its settings and plans are asked of omp itself, which takes no model.
model=(--model=pulsefixture/director)
case ${1:-} in config | usage) model=() ;; esac
exec env -i \
  "${qa[@]}" \
  HOME="$HOME" \
  PATH="$PATH" \
  PI_CODING_AGENT_DIR="$PI_CODING_AGENT_DIR" \
  OMP_PULSE_LIBRARY_DIR="${OMP_PULSE_LIBRARY_DIR:-}" \
  OMP_PULSE_CHILD="${OMP_PULSE_CHILD:-}" \
  OMP_PULSE_DIRECTOR_URL="${OMP_PULSE_DIRECTOR_URL:-}" \
  OMP_PULSE_DIRECTOR_TOKEN="${OMP_PULSE_DIRECTOR_TOKEN:-}" \
  OMP_PULSE_DIRECTOR_SESSION="${OMP_PULSE_DIRECTOR_SESSION:-}" \
  omp "${model[@]}" "$@"
