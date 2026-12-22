#!/usr/bin/env bash
# The test must never use a developer's default model or credentials. Only run
# omp against the isolated profile's loopback fixture model.
set -eu
[[ ${PI_CODING_AGENT_DIR:?} == "${HOME%/home}/agent" ]] || exit 2
exec env -i \
  HOME="$HOME" \
  PATH="$PATH" \
  PI_CODING_AGENT_DIR="$PI_CODING_AGENT_DIR" \
  OMP_PULSE_CHILD="${OMP_PULSE_CHILD:-}" \
  OMP_PULSE_DIRECTOR_URL="${OMP_PULSE_DIRECTOR_URL:-}" \
  OMP_PULSE_DIRECTOR_TOKEN="${OMP_PULSE_DIRECTOR_TOKEN:-}" \
  OMP_PULSE_DIRECTOR_SESSION="${OMP_PULSE_DIRECTOR_SESSION:-}" \
  omp --model=pulsefixture/director "$@"
