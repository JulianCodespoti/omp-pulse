#!/usr/bin/env bash
# Verify which service is found, and that changing its daemon keeps the file the
# service starts and the daemon that runs in step, against a scripted daemon.
# What the daemon itself does is e2e/omp/verify-swap.mjs.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
tree="$fixture/tree"
state="$fixture/home/.local/state/omp-pulse"
installed="$fixture/opt/omp-pulse"
mkdir -p "$tree/scripts/deploy" "$fixture/bin" "$fixture/opt" "$fixture/built" "$state"
cp "$root/scripts/deploy/pulse-target.sh" "$root/scripts/deploy/pulse-restart.sh" "$tree/scripts/deploy/"
printf 'token\n' >"$state/token"
unset OMP_PULSE_STATE_DIR OMP_PULSE_SERVER_URL OMP_PULSE_FUNNEL PULSE_SERVE_HOST
export HOME="$fixture/home" PATH="$fixture/bin:$PATH" PULSE_TEST="$fixture" PULSE_TEST_EXE="$installed"

stand_in() { cat >"$1" && chmod 755 "$1"; }
# A binary is its own identity here, and the daemon is these files: `daemon` says
# which build runs, `instance` which run of it, `swap` how the last change went.
stand_in "$fixture/bin/curl" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
cd "$PULSE_TEST"
url=${!#}
case "$url" in
https://phone.test.ts.net/*)
  [[ " $* " == *' --resolve phone.test.ts.net:443:100.101.102.103 '* ]] || { echo 'lost the way to the tailnet address' >&2; exit 1; }
  if [[ $url == */app/ ]]; then printf 200
  elif [ -e phone-stale ]; then echo '{"daemonId":"old"}'
  else printf '{"daemonId":"%s"}\n' "$(cat daemon)"; fi
  exit ;;
esac
[ ! -e down ] || exit 7
case "$url $*" in
*/api/swap*'-X POST'*)
  if [ -e refuse ]; then printf '{"error":"the new build cannot take over: it is broken"}\n409'; exit; fi
  echo asked >>ran
  if [ -e waits ] || [ -e waits-on-us ]; then rm -f waits; echo '{"state":"waiting","for":"dictation"}' >swap
  elif [ -e breaks ]; then echo 2 >instance; echo '{"state":"failed","error":"no port"}' >swap
  elif [ -e stays ]; then echo '{"state":"failed","error":"cannot start it"}' >swap
  else cat "${started:-$PULSE_TEST_EXE}" >daemon; echo 2 >instance; fi
  printf '{"ok":true}\n202' ;;
*/api/swap*)
  echo >>questions
  [ ! -e before-swaps ] || { printf 'not found\n404'; exit; }
  printf '{"swap":%s,"daemonInstanceId":"%s"}\n200' "$(cat swap)" "$(cat instance)"
  if [ ! -e waits-on-us ] && grep -q waiting swap; then cat "$PULSE_TEST_EXE" >daemon; echo 2 >instance; echo '{"state":"none"}' >swap; fi ;;
*/api/version*) printf '{"daemonId":"%s"}\n200' "$(cat daemon)" ;;
*) echo "unexpected request: $url" >&2; exit 1 ;;
esac
SH
stand_in "$fixture/bin/systemctl" <<'SH'
#!/usr/bin/env bash
scope=system
case "${1:-}" in --user) scope=user; shift ;; --system) shift ;; esac
case "$*" in
'is-active --quiet omp-pulse.service') [[ " ${PULSE_TEST_ACTIVE-system} " == *" $scope "* ]] || exit 3 ;;
'show omp-pulse.service '*) printf 'path=%s ; argv[]=%s serve --port 7681 ;\n' "$PULSE_TEST_EXE" "$PULSE_TEST_EXE" ;;
'restart omp-pulse.service')
  echo "restarted $scope" >>"$PULSE_TEST/ran"
  rm -f "$PULSE_TEST/down" "$PULSE_TEST/before-swaps"
  cat "$PULSE_TEST_EXE" >"$PULSE_TEST/daemon"
  echo 2 >"$PULSE_TEST/instance" ;;
*) echo "unexpected systemctl call: $*" >&2; exit 1 ;;
esac
SH
# Never the host's: only this one command, and to the stand-in.
stand_in "$fixture/bin/sudo" <<'SH'
#!/usr/bin/env bash
[ "$*" = '-n systemctl --system restart omp-pulse.service' ] || exit 1
exec "$PULSE_TEST/bin/systemctl" --system restart omp-pulse.service
SH
# The command that waited for the daemon ends as this unit starts.
stand_in "$fixture/bin/systemd-run" <<'SH'
#!/usr/bin/env bash
rm "$PULSE_TEST/waits-on-us"
while [[ $1 == --* ]]; do shift; done
exec "$@"
SH
stand_in "$fixture/bin/tailscale" <<'SH'
#!/usr/bin/env bash
case "$*" in
'serve status --json') echo '{"TCP":{"443":{"HTTPS":true}},"Web":{"phone.test.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:7681"}}}}}' ;;
'ip -4') echo 100.101.102.103 ;;
*) exit 1 ;;
esac
SH

die() {
  echo "FAIL $*" >&2
  cat "$fixture/out" >&2
  exit 1
}
new="$fixture/built/omp-pulse-new"
stand_in "$new" <<<new
fresh() {
  (cd "$fixture" && rm -f questions ran down refuse waits waits-on-us breaks stays before-swaps phone-stale out)
  : >"$fixture/ran"
  printf '%s\n' old >"$fixture/daemon"
  echo 1 >"$fixture/instance"
  echo '{"state":"none"}' >"$fixture/swap"
  stand_in "$installed" <<<old
}
restart() { "$tree/scripts/deploy/pulse-restart.sh" "$@" >"$fixture/out" 2>&1; }
says() { grep -qF -- "$1" "$fixture/out" || die "expected it to say: $1"; }
installs() { [ "$(cat "$installed")" = "$1" ] || die "the service would start '$(cat "$installed")', not '$1'"; }
runs() { [ "$(cat "$fixture/daemon")" = "$1" ] || die "'$(cat "$fixture/daemon")' runs, not '$1'"; }
ran() { [ "$(paste -sd' ' "$fixture/ran")" = "$1" ] || die "expected '$1' to be done, not '$(paste -sd' ' "$fixture/ran")'"; }
tidy() { [ "$(ls -A "$fixture/opt")" = omp-pulse ] || die "left behind: $(ls -A "$fixture/opt")"; }

# ── which service ────────────────────────────────────────────────────────────
fresh
(
  source "$tree/scripts/deploy/pulse-target.sh"
  pulse_target && pulse_endpoint
  [[ $PULSE_SCOPE == system && $PULSE_EXE == "$installed" && $PULSE_LOCAL == http://127.0.0.1:7681 ]]
  [[ $PULSE_ORIGIN == https://phone.test.ts.net && $PULSE_URL == https://phone.test.ts.net/app/ && $PULSE_SERVE_HOST == phone.test.ts.net ]]
) || die "did not find the service"
PULSE_TEST_ACTIVE='user system' restart "$new" && die "chose between two services"
PULSE_TEST_ACTIVE='' restart "$new" && die "found a service where none runs"
installs old

# ── the change ───────────────────────────────────────────────────────────────
fresh
restart "$new" || die "did not change"
says 'daemon new is live, after'
says 'and at https://phone.test.ts.net/app/'
installs new && runs new && ran asked && tidy

# The installed one again, for new settings.
fresh
restart || die "did not start over"
installs old && ran asked && tidy

# A shell command somebody runs, or dictation, is waited for, and said.
fresh
touch "$fixture/waits"
restart "$new" || die "did not wait"
says 'waiting for dictation'
installs new && runs new && tidy

# It can be waiting for the command this very script runs in.
fresh
touch "$fixture/waits-on-us"
restart "$new" || die "waited for itself"
says 'as soon as that is over'
says "$state/logs/restart.log"
installs new && runs new && tidy
grep -q 'daemon new is live' "$state/logs/restart.log" || die "nobody saw it through"
[ "$(wc -l <"$fixture/questions")" -lt 25 ] || die "asked $(wc -l <"$fixture/questions") times within seconds"
fresh
touch "$fixture/waits-on-us" "$fixture/breaks"
restart "$new" || die "waited for itself"

# Quickly while it may be done any moment, and never often enough to be a nuisance:
# with what else a deploy asks, under 40 times in any minute.
(
  source "$tree/scripts/deploy/pulse-target.sh"
  slept=0 at=()
  sleep() { slept=$((slept + 10#${1/./})); }
  for ((asked = 0; slept < 900000; )); do
    at+=("$slept")
    pulse_pause $((asked += 1))
  done
  [ "${at[8]}" -le 1000 ] || die "the first second has ${at[8]} ms between nine questions"
  for ((i = 30; i < ${#at[@]}; i++)); do
    [ $((at[i] - at[i - 30])) -ge 60000 ] || die "30 questions within $((at[i] - at[i - 30])) ms"
  done
)

# ── what does not work leaves both as they were ──────────────────────────────
for case in refuse:'it is broken' stays:'still on daemon old: cannot start it' breaks:'the old one goes on: no port' down:'does not answer' before-swaps:'before updates in place'; do
  fresh
  touch "$fixture/${case%%:*}"
  restart "$new" && die "${case%%:*} went unnoticed"
  says "${case#*:}"
  installs old && runs old && tidy
done

# The daemon changes to the file it was started from.
fresh
stand_in "$fixture/elsewhere" <<<old
started="$fixture/elsewhere" restart "$new" && die "another program came up unnoticed"
says 'was the service definition changed'

fresh
touch "$fixture/phone-stale"
restart "$new" && die "the phone reaches another daemon, unnoticed"
says "reaches daemon old instead"

# ── files that are not ours to replace ───────────────────────────────────────
fresh
other="$fixture/other/target/release/omp-pulse"
mkdir -p "$(dirname "$other")"
stand_in "$other" <<<theirs
PULSE_TEST_EXE="$other" restart "$new" && die "replaced another checkout's build"
says "another checkout's build"
[ "$(cat "$other")" = theirs ] || die "replaced another checkout's build"
mv "$installed" "$fixture/real" && ln -s "$fixture/real" "$installed"
restart "$new" && die "replaced a link"
[ -L "$installed" ] || die "replaced a link"
rm "$installed"
fresh
restart "$fixture/missing" && die "installed a file that is not there"
installs old && ran ''

# ── by force ─────────────────────────────────────────────────────────────────
fresh
touch "$fixture/before-swaps"
restart --force "$new" || die "did not restart"
installs new && runs new && ran 'restarted system' && tidy
fresh
touch "$fixture/down"
PULSE_TEST_ACTIVE=user restart --force || die "did not restart a daemon that hangs"
ran 'restarted user'

# ── status ───────────────────────────────────────────────────────────────────
fresh
restart --status || die "no status"
says 'daemon:   old'
says 'change:   none pending'
echo '{"state":"waiting","for":"dictation"}' >"$fixture/swap"
restart --status || die "no status"
says 'change:   waiting for dictation'

echo 'service found, daemon and installed file changed together or not at all: ok'
