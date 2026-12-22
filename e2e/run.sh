#!/usr/bin/env bash
# Run end-to-end suites one at a time, each against its own throwaway daemon.
#
#   e2e/run.sh daemon                         # every suite in e2e/daemon/
#   e2e/run.sh omp browser android            # several tiers, in that order
#   e2e/run.sh e2e/browser/verify-send.mjs    # one suite
#   e2e/run.sh --shard 2/4 browser            # the second of four equal parts
#
# A tier is a directory of suites grouped by what running them needs (see
# e2e/README.md). A suite is any *.mjs or *.py file directly in it, except the
# unit tests of the suites' own helpers (*.test.mjs, test_*.py), which the gate
# runs separately. So adding a suite is adding a file: nothing to register.
#
# Every suite runs under e2e/with-test-daemon.sh (its own port, token, sessions
# root, state and runtime directories); android suites also under
# e2e/with-emulator.sh. Suites run sequentially on purpose: they spawn real omp
# children and are load-sensitive, so running two at once produces failures
# that look exactly like regressions.
set -uo pipefail
cd "$(dirname "$0")/.."

SHARD=1 SHARDS=1
if [ "${1:-}" = --shard ]; then
  if ! [[ ${2:-} =~ ^([1-9][0-9]*)/([1-9][0-9]*)$ ]] || ((BASH_REMATCH[1] > BASH_REMATCH[2])); then
    echo "e2e/run.sh: --shard needs i/n with 1 <= i <= n, not '${2:-}'" >&2
    exit 2
  fi
  SHARD=${BASH_REMATCH[1]} SHARDS=${BASH_REMATCH[2]}
  shift 2
fi

if [ "$#" -eq 0 ]; then
  sed -n '2,7p' "$0" | sed 's/^# \{0,1\}//' >&2
  exit 2
fi

suites=()
for target in "$@"; do
  if [ -d "e2e/$target" ] && [ "$target" != lib ]; then
    while IFS= read -r suite; do suites+=("$suite"); done < <(
      find "e2e/$target" -maxdepth 1 -type f \( -name '*.mjs' -o -name '*.py' \) \
        ! -name '*.test.mjs' ! -name 'test_*.py' | LC_ALL=C sort
    )
  elif [ -f "$target" ]; then
    suites+=("$target")
  else
    echo "e2e/run.sh: no tier or suite named '$target' (tiers: daemon omp browser android)" >&2
    exit 2
  fi
done

pass=0
declare -a failed=()
for index in "${!suites[@]}"; do
  ((index % SHARDS == SHARD - 1)) || continue
  suite=${suites[index]}
  case "$suite" in
  *.py) command=(python3 "$suite") ;;
  *) command=(node "$suite") ;;
  esac
  case "$suite" in
  e2e/android/*) harness=(e2e/with-test-daemon.sh e2e/with-emulator.sh) ;;
  */verify-director.mjs) harness=(env OMP_BIN="$PWD/e2e/lib/director-omp.sh" e2e/with-test-daemon.sh --isolated-agent) ;;
  */verify-stream-continuity.mjs|*/verify-ask-compat.mjs|*/verify-desktop-control.py|*/verify-desktop-dialogs.py|*/verify-modes.py|*/verify-private-surfaces.py) harness=(e2e/with-test-daemon.sh --isolated-agent) ;;
  # These open omp in the developer's own terminal programs, which look for
  # their configuration in the real home.
  */verify-tern-handoff.mjs|*/verify-laptop-handoff.mjs) harness=(e2e/with-test-daemon.sh) ;;
  *)
    harness=(e2e/with-test-daemon.sh)
    # The scripted model, unless a real one was asked for by name.
    [ -n "${OMP_PULSE_TEST_MODEL:-}" ] || harness+=(--scripted-model)
    ;;
  esac
  printf '  %-52s' "$suite"
  started=$SECONDS
  # Each suite gets its own TMPDIR, removed afterwards. Suites mkdtemp
  # fixture trees (~130 MB each) and never deleted them; a few tier runs
  # filled the per-user /tmp quota, after which the daemon aborted on start
  # ("Disk quota exceeded") and 40 suites failed in 0 s like a regression.
  scratch="$(mktemp -d "${TMPDIR:-/tmp}/e2e.XXXXXX")"
  # A suite waiting for something that never comes held the whole tier for 15
  # minutes. TERM first, so the harness still stops its daemon.
  if output="$(TMPDIR="$scratch" timeout --kill-after=20 "${OMP_PULSE_SUITE_LIMIT:-300}" "${harness[@]}" "${command[@]}" 2>&1)"; then
    echo "ok ($((SECONDS - started))s)"
    pass=$((pass + 1))
  else
    echo "FAIL ($((SECONDS - started))s)"
    failed+=("$suite")
    # A failed harness appends 30 lines of daemon output. Taking the last
    # 25 hid every check and the exception that actually failed the suite.
    report="${output%%--- test daemon log (tail) ---*}"
    printf '%s\n' "${report:-$output}" | tail -25 | sed 's/^/      /'
    # The whole output and what the suite left behind (screenshots), for CI to
    # attach: 25 lines are rarely enough to fix a failure on a machine nobody
    # can open.
    if [ -n "${OMP_PULSE_E2E_FAILURES:-}" ]; then
      kept="$OMP_PULSE_E2E_FAILURES/$(basename "$suite")"
      mkdir -p "$kept"
      printf '%s\n' "$output" >"$kept/output.log"
      find "$scratch" -name '*.png' -size -5M -exec cp -t "$kept" {} + 2>/dev/null || true
    fi
  fi
  rm -rf "$scratch"
done

echo "e2e: ${pass} passed, ${#failed[@]} failed"
if [ "${#failed[@]}" -ne 0 ]; then
  printf 'failed: %s\n' "${failed[*]}"
  exit 1
fi
