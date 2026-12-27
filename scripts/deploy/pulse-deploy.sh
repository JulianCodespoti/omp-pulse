#!/usr/bin/env bash
set -euo pipefail
# pulse-deploy: put this source tree live on your own daemon.
#
#   scripts/deploy/pulse-deploy.sh               whatever differs from what is live
#   scripts/deploy/pulse-deploy.sh --no-apk      daemon and web client, no Android build
#   scripts/deploy/pulse-deploy.sh --daemon      the daemon alone: no screen changes
#   scripts/deploy/pulse-deploy.sh --apk         and the Android app, changed or not
#   scripts/deploy/pulse-deploy.sh --build-only  build it, put nothing live
#   scripts/deploy/pulse-deploy.sh --rollback    go back to what the last deploy replaced
#   scripts/deploy/pulse-deploy.sh --phone       the daemon on this phone, from its own shell
#
# The web client, the daemon and the Android app are three parts, each with an
# identity of its own (scripts/release/release-id.sh). Only a part whose sources
# differ from what is live is built, beside the others, and none contains another:
#
#   web client   vite → <state>/client/<client id>/, served by the running daemon
#                as soon as <state>/client/for-<daemon id> names it. No restart.
#   daemon       cargo, without a client in it → ~/.local/opt/omp-pulse/, then
#                scripts/deploy/pulse-restart.sh puts it in the old one's place.
#   Android app  scripts/deploy/pulse-apk.sh, in the background: it takes minutes.
#
# They used to be one release: a changed line of CSS was embedded in the daemon,
# which was compiled again with the app inside it and restarted.
#
# Improve this file, not ad-hoc cargo/vite/gradle invocations.

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
source "$ROOT/scripts/deploy/pulse-target.sh"

BUILD_ONLY=0
PHONE=0
FORCE_APK=0
NO_APK=0
ROLLBACK=0
# The web client and the app stay as they are, whatever this tree has of them: for a
# change to the daemon while one to the screens waits for somebody's approval.
DAEMON_ONLY=0
for arg in "$@"; do
  case "$arg" in
  --apk) FORCE_APK=1 ;;
  --no-apk) NO_APK=1 ;;
  --daemon) DAEMON_ONLY=1 ;;
  --build-only) BUILD_ONLY=1 ;;
  --phone) PHONE=1 ;;
  --rollback) ROLLBACK=1 ;;
  *)
    echo "unknown flag: $arg" >&2
    exit 2
    ;;
  esac
done
if [ "$NO_APK" -eq 1 ] && [ $((FORCE_APK + BUILD_ONLY + PHONE + ROLLBACK + DAEMON_ONLY)) -gt 0 ]; then
  echo "--no-apk goes with no other flag" >&2
  exit 2
fi
if [ "$DAEMON_ONLY" -eq 1 ] && [ $((FORCE_APK + BUILD_ONLY + PHONE + ROLLBACK)) -gt 0 ]; then
  echo "--daemon goes with no other flag" >&2
  exit 2
fi

STATE="${OMP_PULSE_STATE_DIR:-$HOME/.local/state/omp-pulse}"
CLIENTS="$STATE/client"
# Every daemon that went live, under its identity and never written again:
# target/ belongs to the next build, and going back needs the previous one.
BINARIES="$HOME/.local/opt/omp-pulse"
# What was live after each deploy, "<daemon id> <client id>", the latest last.
DEPLOYED="$CLIENTS/.deployed"
KEEP=5

BEGAN=${EPOCHREALTIME/[.,]/}

say() { printf '%s\n' "$*"; }
fail() {
  say "$*" >&2
  exit 1
}
# Time since $1 (microseconds), in seconds.
since() {
  local tenths=$(((${EPOCHREALTIME/[.,]/} - $1) / 100000))
  printf '%d.%d s' $((tenths / 10)) $((tenths % 10))
}
# Wait for one of the files $2..., for at most $1 tenths of a second.
await() {
  local tries=$1 file
  shift
  while :; do
    for file in "$@"; do [ ! -e "$file" ] || return 0; done
    [ $((tries -= 1)) -ge 0 ] || return 1
    sleep 0.1
  done
}

mkdir -p "$CLIENTS" "$BINARIES"
# Two deploys at once would each take the other's client for the one to replace.
exec 9>"$CLIENTS/.lock"
flock -n 9 || {
  say "another deploy is running; this one follows it"
  flock 9
}
WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT

# ── what is live ─────────────────────────────────────────────────────────────
binary_of() { printf '%s/omp-pulse-%s' "$BINARIES" "$1"; }

# Sets LIVE_DAEMON and LIVE_CLIENT, empty for a daemon from before it had an
# identity of its own.
read_live() {
  local answer
  answer="$(curl -fsS --max-time 5 -H "Authorization: Bearer $(cat "$STATE/token")" "$PULSE_LOCAL/api/version")" || return 1
  LIVE_DAEMON="$(jq -r '.daemonId // ""' <<<"$answer")"
  LIVE_CLIENT="$(jq -r '.releaseId // ""' <<<"$answer")"
}

# ── putting things live ──────────────────────────────────────────────────────
# Name $2 in the file $1, whole or not at all: the daemon may be reading it.
point() {
  printf '%s\n' "$2" >"$CLIENTS/.$1.$$"
  mv -f -- "$CLIENTS/.$1.$$" "$CLIENTS/$1"
}

# Serve client $1 from the running daemon, and see that it does.
show_client() {
  point "for-$LIVE_DAEMON" "$1"
  local asked=0 until=$((SECONDS + 6))
  while [ "$SECONDS" -lt "$until" ]; do
    read_live && [ "$LIVE_CLIENT" = "$1" ] && return
    pulse_pause $((asked += 1))
  done
  fail "the daemon does not serve web client $1, though $CLIENTS/for-$LIVE_DAEMON names it. Its state directory may be another one (OMP_PULSE_STATE_DIR), or it could not watch this one (see its log); a restart serves it."
}

# Hand daemon $1, whose client is already in place, to what replaces the running
# one. Does not return.
swap_daemon() {
  local binary
  binary="$(binary_of "$1")"
  rm -rf -- "$WORK"
  exec 9>&-
  if [ "$PHONE" -eq 1 ]; then
    exec "${OMP_PULSE_PHONE_SWAP:-/root/projects/phone-harness/bin/pulse-swap}" "$binary"
  fi
  exec "$ROOT/scripts/deploy/pulse-restart.sh" "$binary"
}

# Keep the last $KEEP of everything, what is live, and what a kept daemon needs.
prune() {
  local path name kept=0
  while IFS= read -r path; do
    name="${path##*/omp-pulse-}"
    [ $((kept += 1)) -le "$KEEP" ] || [ "$name" = "$LIVE_DAEMON" ] || [ "$name" = "$DAEMON_ID" ] || rm -f -- "$path"
  done < <(ls -1dt "$BINARIES"/omp-pulse-* 2>/dev/null)
  # A daemon that is gone needs no client, and its pointer would keep one for good.
  for path in "$CLIENTS"/for-*; do
    name="${path##*/for-}"
    [ -e "$(binary_of "$name")" ] || [ "$name" = "$LIVE_DAEMON" ] || [ "$name" = "$DAEMON_ID" ] || rm -f -- "$path"
  done
  kept=0
  while IFS= read -r path; do
    name="$(basename "$path")"
    case "$name" in apk-*) continue ;; esac
    [ $((kept += 1)) -le "$KEEP" ] || grep -qxF -- "$name" "$CLIENTS"/for-* || rm -rf -- "$path"
  done < <(ls -1dt "$CLIENTS"/*/)
}

if [ "$PHONE" -eq 1 ]; then
  # The phone has no systemd service and no HTTPS endpoint, and its app is
  # installed by hand.
  PULSE_LOCAL="http://127.0.0.1:7681"
elif [ "$BUILD_ONLY" -eq 0 ]; then
  pulse_target || fail "could not resolve exactly one active omp-pulse service"
fi
LIVE_DAEMON=
LIVE_CLIENT=
if [ "$BUILD_ONLY" -eq 0 ]; then
  read_live || fail "the daemon at $PULSE_LOCAL does not say what it runs; is it up, and is $STATE its state directory?"
fi

# ── rollback ─────────────────────────────────────────────────────────────────
if [ "$ROLLBACK" -eq 1 ]; then
  touch "$DEPLOYED"
  mapfile -t deployed <"$DEPLOYED"
  live="$LIVE_DAEMON $LIVE_CLIENT"
  # What is above the live one was replaced by hand, or never came up.
  at=${#deployed[@]}
  for i in "${!deployed[@]}"; do [ "${deployed[i]}" != "$live" ] || at=$i; done
  [ "$at" -gt 0 ] || fail "nothing to go back to: $DEPLOYED has no deploy before daemon $LIVE_DAEMON with web client $LIVE_CLIENT"
  read -r DAEMON_ID CLIENT_ID <<<"${deployed[at - 1]}"
  [ -f "$CLIENTS/$CLIENT_ID/index.html" ] || fail "web client $CLIENT_ID is no longer kept in $CLIENTS"
  [ "$DAEMON_ID" = "$LIVE_DAEMON" ] || [ -x "$(binary_of "$DAEMON_ID")" ] || fail "daemon $DAEMON_ID is no longer kept in $BINARIES"
  # Cut here, so that another rollback goes one further back.
  printf '%s\n' "${deployed[@]:0:at}" >"$DEPLOYED"
  if [ "$DAEMON_ID" = "$LIVE_DAEMON" ]; then
    show_client "$CLIENT_ID"
    say "web client $CLIENT_ID is live again"
    exit 0
  fi
  point "for-$DAEMON_ID" "$CLIENT_ID"
  say "going back to daemon $DAEMON_ID with web client $CLIENT_ID"
  swap_daemon "$DAEMON_ID"
fi

# ── merged work ──────────────────────────────────────────────────────────────
# Work merged on GitHub must be in what is shipped. Deploys from a branch that had
# fallen behind left a dozen merged commits out for days, and nothing said so.
# What GitHub said last is asked at once; what it says now arrives beside the
# builds and is asked again before anything goes live.
require_merged() {
  local behind
  behind="$(git rev-list --count HEAD..refs/remotes/origin/main 2>/dev/null)" || return 0
  [ "$behind" -eq 0 ] || fail "$behind commits on GitHub's main are not in this branch. Merge them first: git merge origin/main"
}
require_merged
{
  if GIT_TERMINAL_PROMPT=0 timeout 20 git fetch --quiet origin +main:refs/remotes/origin/main; then
    : >"$WORK/fetched"
  else
    : >"$WORK/unreachable"
  fi
} >/dev/null 2>&1 9>&- &

# ── the Android app's state ──────────────────────────────────────────────────
APK_UNIT=omp-pulse-apk
APK_LOG="$STATE/logs/apk.log"

# What to do about the app: "current", "building", "failed", or "due" with the
# identity to build and the address it is for.
apk_state() {
  local id unit
  pulse_endpoint || return 1
  id="$(OMP_PULSE_SERVER_URL="$PULSE_URL" scripts/release/release-id.sh apk)" || return 1
  unit="$(systemctl --user show "$APK_UNIT" --property=ActiveState --property=Description 2>/dev/null || true)"
  if grep -qxF 'ActiveState=active' <<<"$unit" && grep -qxF "Description=$APK_UNIT $id" <<<"$unit"; then
    say building
  elif [ "$FORCE_APK" -eq 1 ]; then
    say "due $id $PULSE_URL"
  elif [ "$id" = "$(jq -r .releaseId "$CLIENTS/$(cat "$CLIENTS/apk" 2>/dev/null)/app-release.json" 2>/dev/null)" ]; then
    say current
  # Not again from the same sources: it is this machine that cannot build it.
  elif grep -qsxF "RESULT failed: $id" "$APK_LOG"; then
    say failed
  else
    say "due $id $PULSE_URL"
  fi
}
if [ "$NO_APK" -eq 0 ] && [ "$PHONE" -eq 0 ] && [ "$BUILD_ONLY" -eq 0 ] && [ "$DAEMON_ONLY" -eq 0 ]; then
  (
    apk_state >"$WORK/apk.new" 2>"$WORK/apk.log" || say unknown >"$WORK/apk.new"
    mv -- "$WORK/apk.new" "$WORK/apk"
  ) 9>&- &
fi

# ── builds ───────────────────────────────────────────────────────────────────
# scripts/release/build-part.sh keeps what it built, for the tests as well. A copy
# goes live: target/ belongs to the next build.
build_client() {
  local built new="$CLIENTS/.new"
  built="$(scripts/release/build-part.sh client)"
  [ "${built##*/client-}" = "$CLIENT_ID" ] || {
    say "the web client's sources changed since this began; deploy again"
    return 1
  }
  # Under a name of its own until it is whole.
  rm -rf -- "$new"
  cp -R -- "$built" "$new"
  mv -T -- "$new" "$CLIENTS/$CLIENT_ID"
}

build_daemon() {
  local built kept
  kept="$(binary_of "$DAEMON_ID")"
  built="$(scripts/release/build-part.sh daemon)"
  [ "${built##*/omp-pulse-}" = "$DAEMON_ID" ] || {
    say "the daemon's sources changed since this began; deploy again"
    return 1
  }
  install -m755 "$built" "$kept.new"
  mv -f -- "$kept.new" "$kept"
}

# Run a build beside the others. Its output matters only when it fails.
declare -A BUILDS=()
begin() {
  (
    began=${EPOCHREALTIME/[.,]/}
    "build_$1" >"$WORK/$1.log" 2>&1
    since "$began" >"$WORK/$1.took"
  ) 9>&- &
  BUILDS["$1"]=$!
}
built_in() { if [ -f "$WORK/$1.took" ]; then printf 'built in %s' "$(cat "$WORK/$1.took")"; else printf 'already built'; fi; }

scripts/release/release-id.sh client >"$WORK/client-id" &
ids=$!
DAEMON_ID="$(scripts/release/release-id.sh daemon)"
wait "$ids"
CLIENT_ID="$(cat "$WORK/client-id")"
if [ "$DAEMON_ONLY" -eq 1 ]; then
  [ "$CLIENT_ID" = "$LIVE_CLIENT" ] || say "web client   $CLIENT_ID  not put live (--daemon)"
  CLIENT_ID="$LIVE_CLIENT"
  # A release carries its client in the daemon, and the next one would not have it.
  [ -d "$CLIENTS/$CLIENT_ID" ] || fail "the live web client is part of the running daemon; deploy without --daemon once"
fi
CHANGED=1
if [ "$DAEMON_ID $CLIENT_ID" = "$LIVE_DAEMON $LIVE_CLIENT" ]; then CHANGED=0; fi

if [ "$CHANGED" -eq 1 ]; then
  [ -d "$CLIENTS/$CLIENT_ID" ] || begin client
  [ "$DAEMON_ID" = "$LIVE_DAEMON" ] || [ -x "$(binary_of "$DAEMON_ID")" ] || begin daemon
  broken=0
  for name in "${!BUILDS[@]}"; do
    wait "${BUILDS[$name]}" || {
      broken=1
      say "the $name build failed:" >&2
      tail -n 40 "$WORK/$name.log" >&2
    }
  done
  [ "$broken" -eq 0 ] || exit 1
  # What goes live now is the most recent, also when it had been built before.
  touch "$CLIENTS/$CLIENT_ID"
  if [ -e "$(binary_of "$DAEMON_ID")" ]; then touch "$(binary_of "$DAEMON_ID")"; fi
fi

if [ "$BUILD_ONLY" -eq 1 ]; then
  say "web client   $CLIENT_ID  $(built_in client)"
  say "daemon       $DAEMON_ID  $(built_in daemon)"
  say "nothing went live; the same command without --build-only does the rest"
  exit 0
fi

# ── live ─────────────────────────────────────────────────────────────────────
if [ "$CHANGED" -eq 1 ]; then
  # GitHub has usually answered within the time a build takes.
  await 20 "$WORK/fetched" "$WORK/unreachable" || true
  require_merged
  [ -e "$WORK/fetched" ] || say "GitHub did not answer; compared with its main as last seen here"
  {
    tail -n 20 "$DEPLOYED" 2>/dev/null || true
    # Something else than the last deploy may be live: that is what a rollback
    # has to find.
    if [ -n "$LIVE_DAEMON" ] && [ "$LIVE_DAEMON $LIVE_CLIENT" != "$(tail -n 1 "$DEPLOYED" 2>/dev/null)" ]; then
      say "$LIVE_DAEMON $LIVE_CLIENT"
    fi
    say "$DAEMON_ID $CLIENT_ID"
  } >"$CLIENTS/.deployed.new"
  if [ "$CLIENT_ID" = "$LIVE_CLIENT" ]; then client="unchanged"; else client="$(built_in client)"; fi
  if [ "$DAEMON_ID" = "$LIVE_DAEMON" ]; then
    show_client "$CLIENT_ID"
    say "web client   $CLIENT_ID  $client, live"
    say "daemon       $DAEMON_ID  unchanged"
  else
    point "for-$DAEMON_ID" "$CLIENT_ID"
    say "web client   $CLIENT_ID  $client"
    say "daemon       $DAEMON_ID  $(built_in daemon)"
  fi
  mv -f -- "$CLIENTS/.deployed.new" "$DEPLOYED"
  prune
  ahead="$(git rev-list --count refs/remotes/origin/main..HEAD 2>/dev/null || echo 0)"
  [ "$ahead" -eq 0 ] || say "$ahead commits are not in GitHub's main yet; open a pull request to test them on macOS and Windows"
else
  say "web client   $CLIENT_ID  unchanged"
  say "daemon       $DAEMON_ID  unchanged"
fi

# ── the Android app, on its own ──────────────────────────────────────────────
if [ "$NO_APK" -eq 1 ]; then
  say "Android app  not built or offered (--no-apk)"
elif [ "$PHONE" -eq 0 ] && [ "$DAEMON_ONLY" -eq 0 ]; then
  await 20 "$WORK/apk" || say "unknown" >"$WORK/apk"
  read -r apk apk_id apk_url <"$WORK/apk" || true
  case "$apk" in
  current) say "Android app  unchanged" ;;
  building) say "Android app  still being built in the background; see $APK_LOG" ;;
  failed) say "Android app  out of date: it did not build here ($APK_LOG); --apk tries again" ;;
  due)
    mkdir -p "$(dirname "$APK_LOG")"
    systemctl --user stop "$APK_UNIT" 2>/dev/null || true
    systemctl --user reset-failed "$APK_UNIT" 2>/dev/null || true
    environment=(--setenv=OMP_PULSE_SERVER_URL="$apk_url")
    for name in PATH HOME ANDROID_HOME OMP_PULSE_JDK OMP_PULSE_STATE_DIR; do
      [ -z "${!name:-}" ] || environment+=(--setenv="$name=${!name}")
    done
    # A unit of its own, because the shell this runs in can belong to the daemon.
    systemd-run --user --quiet --collect --unit="$APK_UNIT" --description="$APK_UNIT $apk_id" --nice=10 \
      --working-directory="$ROOT" "${environment[@]}" \
      bash -c "exec scripts/deploy/pulse-apk.sh >'$APK_LOG' 2>&1"
    say "Android app  $apk_id  being built in the background; it is on offer when $APK_LOG says so"
    ;;
  *) say "Android app  not looked at: $(tail -n 1 "$WORK/apk.log" 2>/dev/null)" ;;
  esac
fi

say "took $(since "$BEGAN")"
if [ "$CHANGED" -eq 1 ] && [ "$DAEMON_ID" != "$LIVE_DAEMON" ]; then
  say "putting the daemon live"
  swap_daemon "$DAEMON_ID"
fi
