#!/usr/bin/env bash
set -euo pipefail
# pulse-restart: change which daemon runs, with every chat left running.
#
#   scripts/deploy/pulse-restart.sh <binary>   install <binary> as the daemon and run it
#   scripts/deploy/pulse-restart.sh            run the installed one, for new settings
#   scripts/deploy/pulse-restart.sh --status   what runs, and is a change pending?
#   scripts/deploy/pulse-restart.sh --force [<binary>]
#                                              restart the service instead, which ends
#                                              every turn the daemon hosts
#
# `scripts/deploy/pulse-deploy.sh` ends by calling this with what it built.
#
# WHY not `systemctl restart`. That ends every omp the daemon hosts, so an update
# had to wait until none of them was at work; with a few chats going it waited for
# hours, and this script was a detached waiter around that. Now the daemon itself
# changes its program and keeps its agents (src/swap.rs): it takes a fraction of a
# second, it is safe from a chat that the daemon hosts, and a build that does not
# come up is replaced by the one that was there. What a person started from the
# phone and a change would cut off, such as a shell command, is waited for.
#
# A changed service definition (another ExecStart or environment) is systemd's to
# apply and still needs --force.

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
source "$ROOT/scripts/deploy/pulse-target.sh"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
STATE="${OMP_PULSE_STATE_DIR:-$HOME/.local/state/omp-pulse}"

fail() {
  echo "$*" >&2
  exit 1
}

FORCE=0
STATUS=0
NEW=
BEFORE=
# Set in the run of this script that sees a change through for an earlier one:
# --follow <instance that was> <file to put back> <binary>
FOLLOWING=0
if [ "${1:-}" = --follow ]; then
  FOLLOWING=1 was="$2" BEFORE="$3" NEW="$4"
  set --
fi
for arg in "$@"; do
  case "$arg" in
  --force) FORCE=1 ;;
  --status) STATUS=1 ;;
  -*) echo "unknown flag: $arg" >&2; exit 2 ;;
  *) [ -z "$NEW" ] || { echo "one binary at a time" >&2; exit 2; }; NEW="$arg" ;;
  esac
done

pulse_target || fail "could not resolve exactly one active omp-pulse service"

# api <path> [curl arguments]: the answer, then its status on a line of its own.
api() {
  local path="$1"
  shift
  curl -sS --max-time 20 -w '\n%{http_code}' -H "Authorization: Bearer $(cat "$STATE/token")" "$@" "$PULSE_LOCAL$path"
}
field() { jq -r "$1 // \"\"" <<<"$2" 2>/dev/null || true; }
# Which program runs, and which run of it. Sets DAEMON and INSTANCE.
read_live() {
  local swap version
  version="$(api /api/version 2>/dev/null)" || return 1
  [ "${version##*$'\n'}" = 200 ] || return 1
  DAEMON="$(field .daemonId "${version%$'\n'*}")"
  swap="$(api /api/swap 2>/dev/null)" || return 1
  SWAP="${swap%$'\n'*}"
  INSTANCE="$(field .daemonInstanceId "$SWAP")"
}

DAEMON=
INSTANCE=
SWAP=
if [ "$STATUS" -eq 1 ]; then
  echo "service:  $PULSE_SCOPE $PULSE_UNIT ($PULSE_EXE)"
  read_live || fail "daemon:   does not answer at $PULSE_LOCAL"
  echo "daemon:   ${DAEMON:-unknown}"
  case "$(field .swap.state "$SWAP")" in
  waiting) echo "change:   waiting for $(field .swap.for "$SWAP")" ;;
  failed) echo "change:   the last one failed: $(field .swap.error "$SWAP")" ;;
  none) echo "change:   none pending" ;;
  *) echo "change:   this daemon cannot change in place; --force restarts it" ;;
  esac
  exit 0
fi

# ── install ──────────────────────────────────────────────────────────────────
# The file the service starts is the one the daemon changes to, so that a reboot
# comes back to the same build.
if [ "$FOLLOWING" -eq 0 ] && [ -n "$NEW" ] && ! cmp -s -- "$NEW" "$PULSE_EXE"; then
  if [ ! -f "$NEW" ] || [ ! -x "$NEW" ]; then fail "not an executable file: $NEW"; fi
  # Another checkout's cargo output is not ours to replace: a deploy once put main
  # over a feature branch that the service was pointed at, and its features were
  # gone from the phone.
  case "$PULSE_EXE" in
  "$ROOT"/target/*) ;;
  */target/release/omp-pulse | */target/*/release/omp-pulse)
    fail "the service runs another checkout's build ($PULSE_EXE); deploy from there, or point the service at $HOME/.local/opt/omp-pulse/omp-pulse"
    ;;
  esac
  folder="$(dirname -- "$PULSE_EXE")"
  if [ -L "$PULSE_EXE" ] || [ ! -O "$PULSE_EXE" ] || [ ! -w "$folder" ]; then
    fail "refusing to replace $PULSE_EXE: it is a link, somebody else's, or in a folder that is not writable"
  fi
  BEFORE="$folder/.omp-pulse.before"
  ln -f -- "$PULSE_EXE" "$BEFORE"
  install -m755 -- "$NEW" "$folder/.omp-pulse.new"
  mv -f -- "$folder/.omp-pulse.new" "$PULSE_EXE"
fi
# What a daemon that does not come up leaves must not be what a reboot starts.
put_back() {
  [ -z "$BEFORE" ] || mv -f -- "$BEFORE" "$PULSE_EXE"
  fail "$*"
}

# What the daemon waits for can be the very command that runs this script. So
# that is left to a unit of its own, which says in the log how it went.
hand_on() {
  local log="$STATE/logs/restart.log" name
  local -a environment=()
  for name in PATH HOME OMP_PULSE_STATE_DIR OMP_PULSE_SERVER_URL; do
    [ -z "${!name:-}" ] || environment+=(--setenv="$name=${!name}")
  done
  mkdir -p "$(dirname "$log")"
  systemd-run --user --quiet --collect --unit=omp-pulse-change "${environment[@]}" \
    bash -c 'exec "$0" --follow "$1" "$2" "$3" >"$4" 2>&1' \
    "$ROOT/scripts/deploy/pulse-restart.sh" "$was" "$BEFORE" "$NEW" "$log"
  echo "the daemon changes as soon as that is over; see --status, or $log"
  exit 0
}

# ── change ───────────────────────────────────────────────────────────────────
began=${EPOCHREALTIME/[.,]/}
read_live || [ "$FORCE" -eq 1 ] || put_back "the daemon does not answer at $PULSE_LOCAL; --force restarts it"
[ "$FOLLOWING" -eq 1 ] || was="$INSTANCE"
if [ "$FOLLOWING" -eq 1 ]; then
  :
elif [ "$FORCE" -eq 1 ]; then
  if [ "$PULSE_SCOPE" = system ]; then
    sudo -n systemctl --system restart "$PULSE_UNIT"
  else
    systemctl --user restart "$PULSE_UNIT"
  fi
else
  [ -n "$was" ] || put_back "this daemon is from before updates in place. --force restarts it, which ends every turn it hosts"
  answer="$(api /api/swap -X POST)" || put_back "the daemon did not answer"
  [ "${answer##*$'\n'}" = 202 ] || put_back "nothing changed: $(field .error "$answer")"
fi

said=
since=$SECONDS
patience=$((SECONDS + 5))
# Whoever follows a change that waits has no hurry.
if [ "$FOLLOWING" -eq 1 ]; then asked=20; else asked=0; fi
while :; do
  if read_live; then
    [ -z "$INSTANCE" ] || [ "$INSTANCE" = "$was" ] || break
    case "$(field .swap.state "$SWAP")" in
    failed) put_back "still on daemon $DAEMON: $(field .swap.error "$SWAP")" ;;
    waiting)
      # Up to 15 minutes, and only for things that a change would cut off.
      since=$SECONDS
      for="$(field .swap.for "$SWAP")"
      [ "$for" = "$said" ] || [ "$for" = "its turn" ] || echo "waiting for $for"
      said="$for"
      [ "$FOLLOWING" -eq 1 ] || [ "$SECONDS" -lt "$patience" ] || hand_on
      ;;
    esac
  fi
  [ $((SECONDS - since)) -lt 60 ] || put_back "no daemon came up within a minute; see the log of $PULSE_UNIT"
  pulse_pause $((asked += 1))
done
# The new one is running, unless it is the old one put back in place.
error="$(field .swap.error "$SWAP")"
[ -z "$error" ] || put_back "the new daemon did not start, and the old one goes on: $error"
case "$NEW" in
*/omp-pulse-"$DAEMON") ;;
# It changes to the file it was started from, which the service definition may no
# longer name.
*/omp-pulse-*) fail "daemon $DAEMON runs, not the one in $NEW: was the service definition changed since it started? --force applies that" ;;
esac
[ -z "$BEFORE" ] || rm -f -- "$BEFORE"
took=$(((${EPOCHREALTIME/[.,]/} - began) / 1000))
echo "daemon $DAEMON is live, after $took ms"

# ── as the phone sees it ─────────────────────────────────────────────────────
pulse_endpoint || fail "it is live on this computer, but how the phone reaches it is not known"
seen="$(pulse_curl -fsS --max-time 10 -H "Authorization: Bearer $(cat "$STATE/token")" "$PULSE_ORIGIN/api/version" | jq -r '.daemonId // ""')" || seen=
[ "$seen" = "$DAEMON" ] || fail "the phone's address $PULSE_ORIGIN reaches daemon ${seen:-<none>} instead"
[ "$(pulse_curl -s --max-time 10 -o /dev/null -w '%{http_code}' "$PULSE_URL")" = 200 ] || fail "$PULSE_URL does not serve the app"
echo "and at $PULSE_URL"
