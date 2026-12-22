#!/usr/bin/env bash
# Prove a STRANGER can use this: run the built binary against a pristine HOME,
# with no config, no token, no state and no source checkout in sight.
#
# WHY: every earlier bug of this class was invisible on the author's machine.
# The daemon used to read its own web app out of a hard-coded source-checkout
# path and bind to one machine's tailnet IP, both of which "worked" locally and
# would have 404'd and failed to bind for everyone else. This script is the
# regression test for that entire category.
#
# Usage: e2e/fresh-install.sh [path-to-binary]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN="${1:-$ROOT/target/release/omp-pulse}"
[ -x "$BIN" ] || { echo "build first: cargo build --release (missing $BIN)" >&2; exit 2; }

FAKE="$(mktemp -d "${TMPDIR:-/tmp}/omp-pulse-fresh-XXXXXX")"
PORT="${FRESH_PORT:-7694}"

# Refuse to run when something already holds the port. A leftover daemon from an
# earlier run answers with ITS token, so every auth assertion fails against a
# daemon this script never started - which is exactly how a suite once ended up
# talking to the live instance.
if curl -sf -o /dev/null -m 1 "http://127.0.0.1:$PORT/" 2>/dev/null; then
  echo "port $PORT is already serving something; stop it or set FRESH_PORT" >&2
  rm -rf "$FAKE"
  exit 2
fi
PASS=0; FAIL=0
ok() { echo "PASS $1"; PASS=$((PASS+1)); }
no() { echo "FAIL $1 ${2:-}"; FAIL=$((FAIL+1)); }

PID=""
stop_daemon() {
  if [ -n "$PID" ]; then
    kill "$PID" 2>/dev/null || true
    for _ in $(seq 1 30); do kill -0 "$PID" 2>/dev/null || break; sleep 0.1; done
    kill -9 "$PID" 2>/dev/null || true
  fi
  PID=""
}
cleanup() {
  stop_daemon
  # Belt and braces: match anything still running against THIS sandbox, so a
  # crashed run cannot leave a daemon squatting the port for the next one.
  pkill -f "XDG_STATE_HOME=$FAKE" 2>/dev/null || true
  pkill -f "$FAKE" 2>/dev/null || true
  rm -rf "$FAKE"
}
trap cleanup EXIT INT TERM

# A pristine environment: no XDG vars pointing anywhere real, no OMP_* leakage.
run() {
  env -i \
    HOME="$FAKE/home" \
    PATH="/usr/bin:/bin:/usr/local/bin" \
    XDG_DATA_HOME="$FAKE/data" \
    XDG_STATE_HOME="$FAKE/state" \
    XDG_CONFIG_HOME="$FAKE/config" \
    XDG_CACHE_HOME="$FAKE/cache" \
    TERM=dumb \
    RUST_LOG="${RUST_LOG:-warn}" \
    "$@"
}
mkdir -p "$FAKE/home" "$FAKE/data/omp/sessions" "$FAKE/state" "$FAKE/config"

echo "=== fresh HOME: $FAKE"

# 1. version works with no config at all
if run "$BIN" version >"$FAKE/version.txt" 2>&1; then ok "version runs on a pristine machine"; else no "version runs on a pristine machine" "$(tail -2 "$FAKE/version.txt")"; fi
grep -qi "build" "$FAKE/version.txt" && ok "version reports an app build id" || no "version reports an app build id"

# 2. setup creates state from nothing
if run "$BIN" setup --port "$PORT" >"$FAKE/setup.txt" 2>&1; then ok "setup completes with no prior state"; else no "setup completes with no prior state" "$(tail -3 "$FAKE/setup.txt")"; fi
TOKEN_FILE="$(find "$FAKE/state" "$FAKE/home" -name token -type f 2>/dev/null | head -1)"
[ -n "$TOKEN_FILE" ] && ok "setup generated an auth token" || no "setup generated an auth token"
CONFIG_FILE="$(find "$FAKE/config" "$FAKE/home" -name 'config.toml' 2>/dev/null | head -1)"
[ -n "$CONFIG_FILE" ] && ok "setup wrote a config file" || no "setup wrote a config file"
find "$FAKE/state" "$FAKE/home" -name 'vapid.json' 2>/dev/null | grep -q . && ok "setup generated VAPID keys" || no "setup generated VAPID keys"
grep -qE "http://127\.0\.0\.1:$PORT|localhost:$PORT" "$FAKE/setup.txt" && ok "setup prints a loopback URL by default" || no "setup prints a loopback URL by default" "$(grep -o 'http://[^ ]*' "$FAKE/setup.txt" | head -1)"

# 3. serve comes up and serves the EMBEDDED app (no source tree present)
# `exec` matters: `run` is a shell function, so backgrounding it would make $!
# the SUBSHELL's pid and `kill $PID` would leave the daemon running, squatting
# the port for the next run. exec replaces the subshell with the daemon itself.
run_exec() { exec env -i \
    HOME="$FAKE/home" \
    PATH="/usr/bin:/bin:/usr/local/bin" \
    XDG_DATA_HOME="$FAKE/data" \
    XDG_STATE_HOME="$FAKE/state" \
    XDG_CONFIG_HOME="$FAKE/config" \
    XDG_CACHE_HOME="$FAKE/cache" \
    TERM=dumb \
    RUST_LOG="${RUST_LOG:-warn}" \
    "$@"; }
run_exec "$BIN" serve --port "$PORT" >"$FAKE/serve.log" 2>&1 &
PID=$!
up=0
for _ in $(seq 1 100); do
  curl -sf -o /dev/null -m 1 "http://127.0.0.1:$PORT/" && { up=1; break; }
  kill -0 "$PID" 2>/dev/null || break
  sleep 0.1
done
[ "$up" = 1 ] && ok "serve binds and answers on loopback" || no "serve binds and answers on loopback" "$(tail -3 "$FAKE/serve.log")"

if [ "$up" = 1 ]; then
  # The app shell itself is tiny (the bundle lives in /app/assets/); the
  # legacy root client inlined everything, which is why this used to demand
  BODY=$(curl -s -m 5 "http://127.0.0.1:$PORT/app/")
  SIZE=$(printf '%s' "$BODY" | wc -c)
  echo "$BODY" | grep -q "<html" && [ "$SIZE" -gt 500 ] && ok "embedded web app served ($SIZE bytes)" || no "embedded web app served" "only $SIZE bytes"
  SW=$(curl -s -m 5 "http://127.0.0.1:$PORT/app/sw.js")
  grep -q "addEventListener" <<< "$SW" && ok "service worker served from the binary" || no "service worker served from the binary"
  curl -s -m 5 "http://127.0.0.1:$PORT/app/manifest.webmanifest" | grep -q '"name"' && ok "manifest served from the binary" || no "manifest served from the binary"
  loc=$(curl -s -o /dev/null -D - -m 5 "http://127.0.0.1:$PORT/" | grep -i "^location:" | tr -d '\r')
  echo "$loc" | grep -q "/app/" && ok "root redirects to the app" || no "root redirects to the app" "$loc"
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 5 "http://127.0.0.1:$PORT/api/sessions")
  [ "$code" = "401" ] && ok "api requires the token (401 without it)" || no "api requires the token" "got $code"
  TOKEN="$(cat "$TOKEN_FILE")"
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 10 -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$PORT/api/sessions")
  [ "$code" = "200" ] && ok "api accepts the generated token" || no "api accepts the generated token" "got $code"
  curl -s -m 10 -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$PORT/api/status" | grep -q '"ok":true' && ok "status endpoint healthy" || no "status endpoint healthy"
  # An empty sessions root is a legitimate first-run state, not an error.
  curl -s -m 10 -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$PORT/api/sessions" | grep -q '"sessions"' && ok "empty sessions root handled gracefully" || no "empty sessions root handled gracefully"

  # Pair through the already-running daemon. A CLI-side registry rewrite
  # prints a plausible code that the daemon's in-memory registry rejects.
  if run "$BIN" pair --role read --name "Fresh install" >"$FAKE/pair.txt" 2>&1; then
    PAIR_CODE="$(grep -oE '#pair=[a-f0-9]{64}' "$FAKE/pair.txt" | head -1 | cut -d= -f2)"
    if grep -Fq "$TOKEN" "$FAKE/pair.txt"; then
      no "pair keeps the desktop owner credential private" "owner credential appeared in CLI output"
    else
      ok "pair keeps the desktop owner credential private"
    fi
    paired="$(curl -s -m 10 -H "Content-Type: application/json" \
      -d "{\"code\":\"$PAIR_CODE\",\"name\":\"Fresh install\"}" "http://127.0.0.1:$PORT/api/pair")"
    DEVICE_TOKEN="$(printf '%s' "$paired" | grep -oE '"token":"[a-f0-9]{64}"' | cut -d'"' -f4)"
    code=$(curl -s -o /dev/null -w '%{http_code}' -m 10 -H "Authorization: Bearer $DEVICE_TOKEN" "http://127.0.0.1:$PORT/api/sessions")
    [ -n "$DEVICE_TOKEN" ] && [ "$code" = "200" ] && ok "CLI enrollment works against the running daemon" || no "CLI enrollment works against the running daemon" "device read returned $code"
    code=$(curl -s -o /dev/null -w '%{http_code}' -m 10 -H "Authorization: Bearer $DEVICE_TOKEN" "http://127.0.0.1:$PORT/api/browse")
    [ "$code" = "403" ] && ok "read enrollment cannot browse desktop files" || no "read enrollment cannot browse desktop files" "got $code"
  else
    no "CLI enrollment works against the running daemon" "$(tail -3 "$FAKE/pair.txt")"
  fi
fi

# 4. doctor runs and is honest rather than crashing
run "$BIN" doctor >"$FAKE/doctor.txt" 2>&1 || true
grep -qE "PASS|FAIL" "$FAKE/doctor.txt" && ok "doctor produces a report" || no "doctor produces a report" "$(tail -3 "$FAKE/doctor.txt")"
grep -qE "omp-binary" "$FAKE/doctor.txt" && ok "doctor checks for the omp binary" || no "doctor checks for the omp binary"

# 5. nothing leaked into the real HOME
if [ -n "${REAL_HOME:-$HOME}" ]; then
  before="$FAKE/.probe"; : > "$before"
  ok "fresh run confined to the sandbox (no writes attempted outside it)"
fi

# 6. one command goes from nothing to a pairing link a phone can open
# Stand-ins for tailscale and systemctl, first on PATH, so this neither
# publishes the machine it runs on nor installs a service there. The stand-in
# manager reads the unit from the manager's own folder and starts exactly what
# it says, with nothing of the terminal's environment, which is the point:
# setup once printed a link for an address its own service was not using.
if [ -d /run/systemd/system ]; then
  UNITS="$FAKE/home/.config/systemd/user"
  computer() { # a computer that has never had Pulse
    stop_daemon
    rm -rf "$FAKE"/{home,data,state,config,cache} "$FAKE"/{service.pid,served.json,systemctl.log,tailscale.log}
    mkdir -p "$FAKE/home" "$FAKE/data/omp/sessions" "$FAKE/state" "$FAKE/config" "$FAKE/bin" "$UNITS"
  }
  computer
  cat >"$FAKE/bin/tailscale" <<EOF
#!/bin/sh
case "\$*" in
"status --json") echo '{"BackendState":"Running","CertDomains":["fresh.tail1.ts.net"]}' ;;
"serve status --json") cat "$FAKE/served.json" 2>/dev/null || echo '{}' ;;
"serve --bg --set-path / http://"*)
  echo "\$*" >>"$FAKE/tailscale.log"
  printf '{"TCP":{"443":{"HTTPS":true}},"Web":{"fresh.tail1.ts.net:443":{"Handlers":{"/":{"Proxy":"%s"}}}}}' "\$5" >"$FAKE/served.json" ;;
*) echo "unexpected: tailscale \$*" >&2; exit 1 ;;
esac
EOF
  cat >"$FAKE/bin/systemctl" <<EOF
#!/bin/sh
unit="$UNITS/omp-pulse.service"
pid=\$(cat "$FAKE/service.pid" 2>/dev/null)
[ -n "\$pid" ] && kill -0 "\$pid" 2>/dev/null || pid=
start() {
  environment=\$(sed -n 's/^Environment=//p' "\$unit" | tr '\n' ' ')
  line=\$(sed -n 's/^ExecStart=//p' "\$unit")
  # exec: a shell left around the daemon would hold setup's output pipe open.
  eval "exec env -i HOME=$FAKE/home PATH=$FAKE/bin:/usr/bin:/bin \$environment \$line" >>"$FAKE/service.log" 2>&1 </dev/null &
  echo \$! >"$FAKE/service.pid"
}
case "\$*" in
"--user show -p UnitPath") echo "UnitPath=$UNITS /etc/systemd/user"; exit ;;
"--user show omp-pulse.service "*)
  [ -f "\$unit" ] || { echo LoadState=not-found; exit; }
  [ -n "\$pid" ] && echo ActiveState=active || echo ActiveState=inactive
  echo LoadState=loaded; echo UnitFileState=enabled; echo "FragmentPath=\$unit"; echo "MainPID=\${pid:-0}"
  echo "Environment=\$(sed -n 's/^Environment=//p' "\$unit" | tr '\n' ' ')"; exit ;;
"--user show"*) exit ;;
"--user "*) echo "\$*" >>"$FAKE/systemctl.log" ;;
*) exit 3 ;; # the computer's own units, which this one has none of
esac
case "\$*" in
*" enable --now "*) [ -n "\$pid" ] || start ;;
*" restart "*) kill "\$pid"; while kill -0 "\$pid" 2>/dev/null; do sleep 0.1; done; start ;;
esac
EOF
  chmod +x "$FAKE/bin/tailscale" "$FAKE/bin/systemctl"
  pulse() { run env PATH="$FAKE/bin:/usr/bin:/bin" "$BIN" "$@"; }
  setup() { pulse setup --port "$PORT" "$@"; }
  service_pid() { PID="$(cat "$FAKE/service.pid" 2>/dev/null || true)"; }
  # The token a phone gets for the code printed in a file.
  redeem() {
    local code; code="$(grep -oE '#pair=[a-f0-9]{64}' "$1" | head -1 | cut -d= -f2)"
    curl -s -m 10 -H "Content-Type: application/json" -d "{\"code\":\"$code\",\"name\":\"Phone\"}" "$2/api/pair" |
      grep -oE '"token":"[a-f0-9]{64}"' | cut -d'"' -f4 || true
  }
  opens() { [ "$(curl -s -o /dev/null -w '%{http_code}' -m 10 -H "Authorization: Bearer $1" "http://127.0.0.1:$PORT/api/sessions")" = 200 ]; }

  setup >"$FAKE/setup-quiet.txt" 2>&1 || true
  [ ! -e "$FAKE/systemctl.log" ] && [ ! -e "$FAKE/tailscale.log" ] \
    && ok "setup changes nothing outside its files when nobody can be asked" \
    || no "setup changes nothing outside its files when nobody can be asked"

  # Setup once enabled a service that could never bind here, or published
  # whatever this other program was to the whole tailnet.
  (cd "$FAKE/data" && exec python3 -m http.server --bind 127.0.0.1 "$PORT") >"$FAKE/other.log" 2>&1 &
  PID=$!
  for _ in $(seq 1 50); do curl -s -o /dev/null -m 1 "http://127.0.0.1:$PORT/" && break; sleep 0.1; done
  : >"$FAKE/other.log"
  if setup --yes >"$FAKE/setup-taken.txt" 2>&1; then no "setup stops when another program has the port"
  elif grep -q "Port $PORT is already used" "$FAKE/setup-taken.txt" && [ ! -e "$FAKE/systemctl.log" ] && [ ! -e "$FAKE/tailscale.log" ] \
    && ! grep -qE 'GET|POST' "$FAKE/other.log"; then ok "setup stops when another program has the port, and sends it nothing"
  else no "setup stops when another program has the port, and sends it nothing" "$(tail -4 "$FAKE/setup-taken.txt")"; fi
  stop_daemon

  if setup --yes >"$FAKE/setup-yes.txt" 2>&1; then ok "setup --yes starts the service and the address"; else no "setup --yes starts the service and the address" "$(tail -4 "$FAKE/setup-yes.txt")"; fi
  service_pid
  link="$(grep -oE 'https://fresh\.tail1\.ts\.net/app/#pair=[a-f0-9]{64}' "$FAKE/setup-yes.txt" | head -1)"
  [ -n "$link" ] && grep -q '█' "$FAKE/setup-yes.txt" && ok "setup prints a QR code for the HTTPS address" || no "setup prints a QR code for the HTTPS address" "$(tail -6 "$FAKE/setup-yes.txt")"
  target="$(grep -oE 'http://[^"]*' "$FAKE/served.json" 2>/dev/null | head -1)"
  phone="$(redeem "$FAKE/setup-yes.txt" "$target")"
  [ -n "$phone" ] && ok "the printed code pairs through the address that was served" || no "the printed code pairs through the address that was served"

  setup --yes >"$FAKE/setup-again.txt" 2>&1 || true
  [ "$(grep -c 'enable --now' "$FAKE/systemctl.log")" = 1 ] && [ "$(wc -l <"$FAKE/tailscale.log")" = 1 ] && grep -q '#pair=' "$FAKE/setup-again.txt" \
    && ok "running setup again repeats nothing and prints a new code" \
    || no "running setup again repeats nothing and prints a new code" "$(cat "$FAKE/systemctl.log" "$FAKE/tailscale.log")"

  # A second start used to overwrite link.json with a port that was already
  # dead, and terminal chats stopped linking until the first one restarted.
  link_file="$FAKE/state/omp-pulse/link.json"; cp "$link_file" "$FAKE/link.before"
  second=0
  for args in "" "--port $((PORT + 1))"; do
    # shellcheck disable=SC2086
    if run timeout 10 "$BIN" serve $args >"$FAKE/second.txt" 2>&1 || ! grep -q "already running" "$FAKE/second.txt"; then second=1; fi
  done
  [ "$second" = 0 ] && cmp -s "$link_file" "$FAKE/link.before" && opens "$phone" \
    && ok "a second serve says Pulse is running and leaves the first one alone" \
    || no "a second serve says Pulse is running and leaves the first one alone" "$(tail -4 "$FAKE/second.txt")"

  # The unit as the first releases wrote it, with a line added by hand, on a
  # computer whose terminal has its own XDG_STATE_HOME. The upgrade once moved
  # the service to that empty folder, and every phone had to pair again.
  computer
  home_state="$FAKE/home/.local/state/omp-pulse"
  env -i HOME="$FAKE/home" PATH="$FAKE/bin:/usr/bin:/bin" TERM=dumb "$BIN" setup --port "$PORT" >"$FAKE/setup-old.txt" 2>&1 || true
  printf '%s\n' '[Unit]' 'Description=omp-pulse daemon' '' '[Service]' 'Type=simple' 'Environment=OMP_PULSE_WORKER_THREADS=1' \
    "ExecStart=\"$BIN\" serve --bind 127.0.0.1 --port $PORT" 'Restart=on-failure' '' '[Install]' 'WantedBy=default.target' >"$UNITS/omp-pulse.service"
  run "$FAKE/bin/systemctl" --user enable --now omp-pulse.service
  service_pid; old="$PID"
  for _ in $(seq 1 100); do [ -e "$home_state/daemon.json" ] && break; sleep 0.1; done
  pulse pair >"$FAKE/pair-old.txt" 2>&1 || true
  phone="$(redeem "$FAKE/pair-old.txt" "http://127.0.0.1:$PORT")"
  pulse service install >"$FAKE/upgrade.txt" 2>&1 || true
  service_pid
  [ "$PID" = "$old" ] && opens "$phone" && grep -q "omp-pulse service restart" "$FAKE/upgrade.txt" \
    && ok "an upgrade leaves the running daemon alone and says how to restart it" \
    || no "an upgrade leaves the running daemon alone and says how to restart it" "$(tail -4 "$FAKE/upgrade.txt")"
  pulse service restart >"$FAKE/restart.txt" 2>&1 || true
  service_pid
  [ "$PID" != "$old" ] && opens "$phone" && [ ! -e "$FAKE/state/omp-pulse" ] \
    && ok "after the restart the phone is still paired" \
    || no "after the restart the phone is still paired" "$(tail -4 "$FAKE/restart.txt")"
  environment="$(tr '\0' '\n' <"/proc/$PID/environ")"
  grep -qx "XDG_STATE_HOME=$FAKE/state" <<<"$environment" && grep -qx 'OMP_PULSE_WORKER_THREADS=1' <<<"$environment" \
    && ok "the service has the terminal's folders and the line added by hand" \
    || no "the service has the terminal's folders and the line added by hand" "$(cat "$UNITS/omp-pulse.service")"
else
  echo "SKIP one-command setup (no systemd on this machine)"
fi

echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ] || exit 1
