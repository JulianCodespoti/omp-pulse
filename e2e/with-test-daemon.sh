#!/usr/bin/env bash
# Run a command against an ISOLATED omp-pulse instance.
#
# WHY: the suites used to point at the live daemon on 7682 — the one serving the
# user's phone — and delivered test prompts into a live conversation. Tests must
# not be able to reach anything real.
#
# This instance gets its own port, token, sessions root and state directory, so:
#   * `/api/sessions` sees only sessions this run creates (OMP_PULSE_SESSIONS_ROOT;
#     XDG_DATA_HOME must stay real or omp's native addon fails to load);
#   * the desktop link endpoint, push store and VAPID keys are throwaway;
#   * terminal-identity variables are unset below so spawned processes cannot
#     inherit the developer's live terminal session.
# Usage:  e2e/with-test-daemon.sh python3 e2e/daemon/pulse-smoke.py
#         e2e/with-test-daemon.sh node e2e/browser/verify-sockets.mjs
#         e2e/with-test-daemon.sh --isolated-agent node e2e/browser/verify-ask-compat.mjs
#         e2e/with-test-daemon.sh --scripted-model node e2e/browser/verify-send.mjs
#
# --isolated-agent gives omp a scratch home and agent directory; the suite
# writes its own models.yml. --scripted-model does that too, and adds the local
# model in e2e/lib/scripted-model.mjs as omp's default.
#
# Exports OMP_PULSE_TEST_BASE, OMP_PULSE_TEST_WS, OMP_PULSE_TEST_TOKEN,
# OMP_PULSE_TEST_STATE_DIR, OMP_PULSE_TEST_SESSIONS, OMP_PULSE_TEST_TMP,
# OMP_PULSE_TEST_HERDR_SESSION, OMP_PULSE_TEST_DAEMON_PID, HERDR_SESSION,
# HERDR_CONFIG_PATH, OMP_PULSE_STATE_DIR, and a temporary wrapper PATH.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# The daemon and the web client of this source tree, as a deploy ships them. A
# suite can no longer run against a build from before the change it is to check.
# e2e/run.sh has them built already.
BIN="${OMP_PULSE_TEST_BIN:-$("$ROOT/scripts/release/build-part.sh" daemon)}"
CLIENT="${OMP_PULSE_TEST_CLIENT:-$("$ROOT/scripts/release/build-part.sh" client)}"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/omp-pulse-test-XXXXXX")"
# What a suite makes for itself goes with the rest. e2e/run.sh has seen to that.
if [[ -z ${OMP_PULSE_SCRATCH:-} ]]; then
  mkdir "$TMP/tmp"
  export TMPDIR="$TMP/tmp"
fi
# Compatibility suites supply their own models.yml. A named profile overrides
# PI_CODING_AGENT_DIR, so clear profile and config overrides before either the
# daemon or a desktop omp starts. Keep XDG_DATA_HOME for native addons.
SCRIPTED_MODEL=
if [[ ${1:-} == --isolated-agent || ${1:-} == --scripted-model ]]; then
  [[ $1 == --scripted-model ]] && SCRIPTED_MODEL=1
  shift
  unset OMP_PROFILE PI_PROFILE PI_CONFIG_DIR PI_CONFIG_FILES OMP_PULSE_CONFIG OMP_PULSE_PUBLIC_DIR
  # omp signs in to a provider whose key is in the environment, whatever home it
  # has. With FIREWORKS_API_KEY exported, suites picked a real model and sent it
  # their prompts instead of using the one they came with.
  while IFS= read -r name; do
    case $name in
      OMP_*) ;;
      *_API_KEY | *_API_TOKEN | *_AUTH_TOKEN | *_OAUTH_TOKEN | GH_TOKEN | GITHUB_TOKEN | COPILOT_GITHUB_TOKEN | HF_TOKEN | AWS_* | AZURE_* | GOOGLE_*) unset "$name" ;;
    esac
  done < <(compgen -e)
  # Nor from the machine: another cloud's virtual machine answers at the address
  # AWS keeps credentials at, and on hosted CI a suite now and then picked a
  # Bedrock model it could not use.
  export AWS_EC2_METADATA_DISABLED=true
  # The smoke suite's websockets may be installed for the user, under the real home.
  export PYTHONUSERBASE="${PYTHONUSERBASE:-$HOME/.local}"
  export HOME="$TMP/home" XDG_CONFIG_HOME="$TMP/config" XDG_CACHE_HOME="$TMP/cache" XDG_STATE_HOME="$TMP/state"
  export PI_CODING_AGENT_DIR="$TMP/agent"
  mkdir -p "$HOME" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$PI_CODING_AGENT_DIR"
  # A fresh omp home would otherwise ask setup questions and check for updates.
  printf '%s\n' '{"startup":{"setupWizard":false,"checkUpdate":false},"marketplace":{"autoUpdate":"off"},"ask":{"notify":"off"}}' \
    >"$PI_CODING_AGENT_DIR/config.yml"
fi
TOKEN="$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \\n')"
mkdir -p "$TMP/data/omp/sessions" "$TMP/state/client" "$TMP/handoff-bin"
ln -s "$CLIENT" "$TMP/state/client/$(cat "$CLIENT/release-id")"
cat "$CLIENT/release-id" >"$TMP/state/client/for-${BIN##*/omp-pulse-}"
export HERDR_CONFIG_PATH="$TMP/herdr.toml"
export OMP_PULSE_STATE_DIR="$TMP/state"
# A daemon without push subscriptions takes over the ones an old release left in
# the home it sees. For a suite that needs the real home those are the owner's
# phones, which would have been told of every fixture.
echo '{}' >"$TMP/state/push.json"
# Sandbox attachments in test conversations must never read a real /mnt/data.
export OMP_PULSE_SANDBOX_IMAGE_ROOT="$TMP/sandbox-images"
# Plugins live under the CONFIG directory, which this harness leaves real. Point
# them at the scratch tree, or a test daemon would serve the developer's own
# plugins and run their host commands.
export OMP_PULSE_PLUGINS_DIR="$TMP/plugins"
# Outside --isolated-agent, omp's agent directory stays real (its sign-ins live
# there). Do not let the test daemon refresh the installed pulse-plugin skill.
export OMP_PULSE_SKIP_SKILL_REFRESH=1
export PATH="$TMP/handoff-bin:$PATH"

# Terminal identity must not survive into the daemon or anything it spawns.
unset HERDR_PANE_ID HERDR_SOCKET_PATH HERDR_TAB_ID \
  KITTY_LISTEN_ON KITTY_WINDOW_ID TMUX TMUX_PANE

# Herdr server identity and configuration must be throwaway as well. Unsetting
# HERDR_SOCKET_PATH alone made every call fall back to the developer's default
# server/config. This harness provides a named session and a config path inside
# TMP; tests may start Herdr explicitly or let the isolated daemon autostart it.
# The temporary PATH prefix lets that auto-start inherit each suite's omp test
# wrapper, which is created before any autostart scenario.
#
# NEVER isolate with HERDR_SOCKET_PATH alone: a `herdr server` started that way
# still restores ~/.config/herdr/session.json, relaunches `omp --resume` in
# every restored pane (a second writer on each of the developer's live
# sessions) and overwrites that file on exit. Measured 2026-09-25.
export HERDR_SESSION="omp-pulse-test-${TMP##*-}"

# Tern is isolated the same way: clear pane/window identity (Tern routes by
# inherited TERN_PANE / TERN_WINDOW_KEY) and point config AND daemon socket at
# private paths. Unsetting the socket alone falls back to the developer's real
# daemon. Nothing is started here; with empty private paths Tern CLI calls fail
# rather than reach real state.
unset TERN_PANE TERN_PANE_SOCKET TERN_WINDOW_KEY TERN_WINDOW_SOCKET \
  TERN_IDENTITY TERN_ACP TERN_COMPLETE TERN_PROMPT_ENV TERN_PROMPT_FILE \
  TERN_BLOB_DIR TERN_LENSES TERN_EXE
mkdir -p "$TMP/tern"
export TERN_CONFIG_DIR="$TMP/tern"
export TERN_DAEMON_SOCKET="$TMP/tern/daemon.sock"

PID=""
MODEL_PID=""
cleanup() {
  local code=$?
  if [ -n "$PID" ]; then
    kill "$PID" 2>/dev/null || true
    for _ in $(seq 1 30); do
      kill -0 "$PID" 2>/dev/null || break
      sleep 0.1
    done
    kill -9 "$PID" 2>/dev/null || true
  fi
  [ -z "$MODEL_PID" ] || kill "$MODEL_PID" 2>/dev/null || true
  # Keep the log when the run failed — it is the only record of why.
  if [ "$code" -ne 0 ] && [ -f "$TMP/daemon.log" ]; then
    echo "--- test daemon log (tail) ---" >&2
    tail -30 "$TMP/daemon.log" >&2 || true
    [ ! -f "$TMP/scripted-model.log" ] || tail -15 "$TMP/scripted-model.log" >&2
  fi
  # A suite that started this run's herdr server normally stops it; a crashed
  # one must not leave it, and the omp TUIs in its panes, running.
  if command -v herdr >/dev/null 2>&1; then
    herdr session stop "$HERDR_SESSION" >/dev/null 2>&1 || true
    herdr session delete "$HERDR_SESSION" >/dev/null 2>&1 || true
  fi
  # A terminal program that the suite has just told to stop writes here to its end.
  # It once made a run fail that had passed all its checks.
  for _ in $(seq 1 50); do
    rm -rf "$TMP" 2>/dev/null && break
    sleep 0.1
  done
  exit "$code"
}
trap cleanup EXIT INT TERM

if [ -n "$SCRIPTED_MODEL" ]; then
  node "$ROOT/e2e/lib/scripted-model.mjs" "$PI_CODING_AGENT_DIR" >"$TMP/scripted-model.log" 2>&1 &
  MODEL_PID=$!
  for _ in $(seq 1 500); do
    grep -qs '^ready$' "$TMP/scripted-model.log" && break
    kill -0 "$MODEL_PID" 2>/dev/null || break
    sleep 0.02
  done
  if ! grep -qs '^ready$' "$TMP/scripted-model.log"; then
    echo "the scripted model did not start" >&2
    cat "$TMP/scripted-model.log" >&2
    exit 1
  fi
fi

# Port 0: the kernel picks one that nobody has, so any number of runs go side by
# side and none can meet a daemon that is not its own. A fixed port did both.
OMP_PULSE_PORT=0 \
  OMP_PULSE_HOST="127.0.0.1" \
  OMP_PULSE_TOKEN="$TOKEN" \
  OMP_PULSE_SESSIONS_ROOT="$TMP/data/omp/sessions" \
  RUST_LOG="${RUST_LOG:-warn}" \
  "$BIN" >"$TMP/daemon.log" 2>&1 &
PID=$!

PORT=
for _ in $(seq 1 500); do
  # Written once the socket accepts.
  PORT="$(jq -r .port "$TMP/state/daemon.json" 2>/dev/null)" && [ -n "$PORT" ] && break
  kill -0 "$PID" 2>/dev/null || break
  sleep 0.02
done
if [ -z "$PORT" ] || [ "$PORT" = 7682 ]; then
  echo "test daemon failed to start" >&2
  exit 1
fi

export OMP_PULSE_TEST_BASE="http://127.0.0.1:$PORT"
export OMP_PULSE_TEST_WS="ws://127.0.0.1:$PORT"
export OMP_PULSE_TEST_TOKEN="$TOKEN"
export OMP_PULSE_TEST_STATE_DIR="$TMP/state"
export OMP_PULSE_TEST_SESSIONS="$TMP/data/omp/sessions"
export OMP_PULSE_TEST_TMP="$TMP"
export OMP_PULSE_TEST_HERDR_SESSION="$HERDR_SESSION"
export OMP_PULSE_TEST_DAEMON_PID="$PID"
export OMP_PULSE_TEST_BIN="$BIN" OMP_PULSE_TEST_CLIENT="$CLIENT"

"$@"
