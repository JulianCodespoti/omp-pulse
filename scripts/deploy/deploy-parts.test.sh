#!/usr/bin/env bash
# Verify that pulse-deploy.sh builds and puts live only the part that changed,
# against a small source tree, a scripted daemon and stand-ins for the builds.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
tree="$fixture/tree"
state="$fixture/home/.local/state/omp-pulse"
clients="$state/client"
binaries="$fixture/home/.local/opt/omp-pulse"
mkdir -p "$tree/scripts/deploy" "$tree/scripts/release" "$tree/scripts/test" "$fixture/bin" "$fixture/node/bin" "$state"
cp "$root/scripts/deploy/pulse-deploy.sh" "$root/scripts/deploy/pulse-target.sh" "$tree/scripts/deploy/"
cp "$root/scripts/release/release-id.sh" "$root/scripts/release/build-part.sh" "$tree/scripts/release/"
cp "$root/scripts/test/packages.sh" "$tree/scripts/test/"
printf 'token\n' >"$state/token"
unset OMP_PULSE_STATE_DIR OMP_PULSE_SERVER_URL OMP_PULSE_FUNNEL OMP_PULSE_PHONE_SWAP CARGO_TARGET_DIR
export HOME="$fixture/home" PATH="$fixture/bin:$PATH" PULSE_TEST="$fixture"
export GIT_CONFIG_GLOBAL=/dev/null GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t

# One file of every part.
write() { mkdir -p "$(dirname "$tree/$1")" && printf '%s\n' "$2" >"$tree/$1"; }
for file in src/lib.rs src/tests.rs extensions/link.ts extensions/test/link.test.mjs examples/plugins/a.js \
  docs/user/plugins.md build.rs Cargo.toml Cargo.lock protocol-version.json web/src/app.ts web/public/sw.js \
  web/build/finish.ts web/index.html web/package.json web/package-lock.json web/vite.config.ts web/tsconfig.json \
  scripts/release/targets.json scripts/release/third-party-licenses.mjs mobile/app.java phone-harness/bin/tool \
  scripts/android/build-runtime.sh; do
  write "$file" "$file"
done
write web/node_modules/.package-lock.json installed
touch -d '1 minute ago' "$tree/web/package-lock.json"
write .gitignore $'/target\nnode_modules'

# What the deploy runs, each noting that it ran.
stand_in() { cat >"$1" && chmod 755 "$1"; }
stand_in "$tree/scripts/deploy/pulse-restart.sh" <<'SH'
#!/usr/bin/env bash
printf 'restart %s\n' "$1" >>"$PULSE_TEST/ran"
[ -e "$PULSE_TEST/no-restart" ] || cat "$1" >"$PULSE_TEST/live-daemon"
SH
stand_in "$tree/scripts/deploy/pulse-apk.sh" <<'SH'
#!/usr/bin/env bash
exit 1
SH
stand_in "$fixture/bin/mise" <<'SH'
#!/usr/bin/env bash
[ "$1" = where ] && printf '%s/node\n' "$PULSE_TEST"
SH
stand_in "$fixture/node/bin/node" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
echo web >>"$PULSE_TEST/ran"
[ ! -e "$PULSE_TEST/broken-web" ] || { echo 'the page does not compile'; exit 1; }
while [ "$1" != --outDir ]; do shift; done
mkdir -p "$2/assets"
touch "$2/assets/app.js.map"
printf '%s\n' "$VITE_RELEASE_ID" >"$2/release-id"
printf 'page\n' >"$2/index.html"
SH
stand_in "$fixture/bin/cargo" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
[[ " $* " == *' --profile live --no-default-features '* ]]
if [ -e "$PULSE_TEST/cargo-queue" ]; then rm "$PULSE_TEST/cargo-queue"; exit 75; fi
echo cargo >>"$PULSE_TEST/ran"
mkdir -p target/live
printf '%s' "$OMP_PULSE_DAEMON_ID" >target/live/omp-pulse
SH
# The daemon: serves what is named for it, else the client it carries.
stand_in "$fixture/bin/curl" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
[ "${!#}" = http://127.0.0.1:7690/api/version ]
daemon=$(cat "$PULSE_TEST/live-daemon")
client=$(cat "$HOME/.local/state/omp-pulse/client/for-$daemon" 2>/dev/null || echo carried)
printf '{"daemonId":"%s","releaseId":"%s"}\n' "$daemon" "$client"
SH
stand_in "$fixture/bin/systemctl" <<'SH'
#!/usr/bin/env bash
case "$*" in
  '--user is-active --quiet omp-pulse.service') exit 0 ;;
  *'is-active --quiet omp-pulse.service') exit 3 ;;
  *'show omp-pulse.service '*) echo 'path=/bin/sh ; argv[]=/bin/sh serve --port 7690 ;' ;;
  *'show omp-pulse-apk '*) cat "$PULSE_TEST/apk-unit" 2>/dev/null || printf 'ActiveState=inactive\nDescription=omp-pulse-apk.service\n' ;;
  *'stop omp-pulse-apk' | *'reset-failed omp-pulse-apk') : ;;
  *) echo "unexpected systemctl call: $*" >&2; exit 1 ;;
esac
SH
stand_in "$fixture/bin/systemd-run" <<'SH'
#!/usr/bin/env bash
for argument in "$@"; do case "$argument" in --description=*) echo "apk ${argument##* }" >>"$PULSE_TEST/ran" ;; esac; done
SH
stand_in "$fixture/bin/tailscale" <<'SH'
#!/usr/bin/env bash
echo '{"TCP":{"443":{"HTTPS":true}},"Web":{"pulse.test.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:7690"}}}}}'
SH

git init -q --bare -b main "$fixture/github"
git -C "$tree" init -q -b main
git -C "$tree" remote add origin "$fixture/github"
git -C "$tree" add -A
git -C "$tree" commit -qm first
git -C "$tree" push -q origin main

die() {
  echo "FAIL $*" >&2
  cat "$fixture/out" >&2
  exit 1
}
deploy() { : >"$fixture/ran" && "$tree/scripts/deploy/pulse-deploy.sh" "$@" >"$fixture/out" 2>&1; }
id() { (cd "$tree" && scripts/release/release-id.sh "$1"); }
apk_id() { (cd "$tree" && OMP_PULSE_SERVER_URL=https://pulse.test.ts.net/app/ scripts/release/release-id.sh apk); }
ran() { [ "$(sort "$fixture/ran" | paste -sd' ')" = "$1" ] || die "expected '$1' to run, not '$(sort "$fixture/ran" | paste -sd' ')'"; }
live() { cat "$clients/for-$(cat "$fixture/live-daemon")"; }
offer_apk() {
  mkdir -p "$clients/apk-1"
  printf '{"releaseId":"%s"}\n' "$(apk_id)" >"$clients/apk-1/app-release.json"
  echo apk-1 >"$clients/apk"
}

# A daemon from before the parts had identities: everything is new to it.
echo >"$fixture/live-daemon"
touch "$fixture/cargo-queue"
deploy || die 'first deploy'
first="$(id daemon)" one="$(id client)"
ran "apk $(apk_id) cargo restart $binaries/omp-pulse-$first web"
[ "$(live)" = "$one" ] || die 'the new daemon has no client'
offer_apk

deploy || die 'nothing changed'
ran ''
grep -q "web client   $one  unchanged" "$fixture/out" || die 'did not say that nothing changed'

# The web client alone: no Rust, no restart.
write web/src/app.ts two
two="$(id client)"
deploy || die 'web change'
ran web
[ "$(id daemon)" = "$first" ] && [ "$(live)" = "$two" ] || die 'the web client is not live'
[ -f "$clients/$one/index.html" ] || die 'the previous client went at once'
[ -z "$(find "$clients" -name '*.map')" ] || die 'source maps went live'

# Tests end up in neither part.
write src/tests.rs changed
write extensions/test/link.test.mjs changed
write web/test/app.test.mjs new
deploy || die 'test change'
ran ''

# The daemon alone, with the client there already is.
write src/lib.rs two
second="$(id daemon)"
deploy || die 'daemon change'
ran "cargo restart $binaries/omp-pulse-$second"
[ "$second" != "$first" ] && [ "$(live)" = "$two" ] || die 'the new daemon does not serve the client'

# --daemon leaves the client and the app as they are, whatever the tree has of them.
write web/src/app.ts waiting
write mobile/app.java waiting
write src/lib.rs alone
alone="$(id daemon)"
deploy --daemon || die 'daemon alone'
ran "cargo restart $binaries/omp-pulse-$alone"
[ "$(live)" = "$two" ] && [ ! -e "$clients/$(id client)" ] || die 'the waiting client went live'
grep -q 'not put live' "$fixture/out" || die 'did not say that a client waits'
if deploy --daemon --apk; then die 'the app went along'; fi
deploy --rollback || die 'rollback of the daemon alone'
[ "$(live)" = "$two" ] || die 'the rollback lost the client'
write web/src/app.ts two
write mobile/app.java mobile/app.java
write src/lib.rs two

# Back over the daemon, then over the client before it, then no further.
deploy --rollback || die 'daemon rollback'
ran "restart $binaries/omp-pulse-$first"
[ "$(live)" = "$two" ] || die 'the previous daemon lost its client'
deploy --rollback || die 'client rollback'
ran ''
[ "$(live)" = "$one" ] || die 'the previous client is not live'
if deploy --rollback; then die 'went back beyond the first deploy'; fi
grep -q 'nothing to go back to' "$fixture/out" || die 'no reason given'

# What was built before is not built again.
deploy || die 'deploy after a rollback'
ran "restart $binaries/omp-pulse-$second"
[ "$(live)" = "$two" ] || die 'the client did not come back'

# A daemon that never came up does not count as what was live.
write src/lib.rs three
touch "$fixture/no-restart"
deploy || die 'deploy of a daemon that does not come up'
rm "$fixture/no-restart"
[ "$(cat "$fixture/live-daemon")" = "$second" ] || die 'fixture'
deploy --rollback || die 'rollback past a daemon that never came up'
[ "$(cat "$fixture/live-daemon")" = "$first" ] || die 'went back to the wrong daemon'
deploy || die 'deploy again'

# A build that fails, and one whose sources changed meanwhile, put nothing live.
before="$(live)"
write web/src/app.ts broken
touch "$fixture/broken-web"
if deploy; then die 'a broken build went live'; fi
grep -q 'the page does not compile' "$fixture/out" || die 'the reason is not shown'
rm "$fixture/broken-web"
[ "$(live)" = "$before" ] || die 'a broken build changed what is live'

# --build-only leaves everything as it is, and the next deploy has it built.
write web/src/app.ts prepared
deploy --build-only || die 'build only'
ran web
[ "$(live)" = "$before" ] || die '--build-only put something live'
deploy || die 'deploy of what was prepared'
ran ''
[ "$(live)" = "$(id client)" ] || die 'what was prepared is not live'

# The app: for its own sources or when asked, once, and never in the way.
write mobile/app.java two
deploy || die 'native change'
ran "apk $(apk_id)"
printf 'ActiveState=active\nDescription=omp-pulse-apk %s\n' "$(apk_id)" >"$fixture/apk-unit"
deploy --apk || die 'app being built'
ran ''
rm "$fixture/apk-unit"
echo "RESULT failed: $(apk_id)" >"$state/logs/apk.log"
deploy || die 'app that does not build here'
ran ''
grep -q -- '--apk tries again' "$fixture/out" || die 'does not say that the app is out of date'
deploy --apk || die 'app asked for'
ran "apk $(apk_id)"
offer_apk

# Only so much is kept: five clients, and those that a kept daemon needs.
for n in 1 2 3 4 5 6 7; do
  write web/src/app.ts "kept $n"
  deploy || die "deploy $n"
done
kept=$(find "$clients" -mindepth 1 -maxdepth 1 -type d ! -name 'apk-*' | wc -l)
named=$(cat "$clients"/for-* | sort -u | wc -l)
[ "$kept" -ge 5 ] && [ "$kept" -le $((5 + named)) ] || die "keeps $kept clients"
while IFS= read -r client; do [ -d "$clients/$client" ] || die "client $client is named and gone"; done < <(cat "$clients"/for-*)
for n in 1 2 3 4 5 6 7; do
  write src/lib.rs "kept $n"
  deploy || die "daemon $n"
done
[ "$(find "$binaries" -type f | wc -l)" -eq 5 ] || die 'does not keep five daemons'
[ "$(find "$clients" -name 'for-*' | wc -l)" -eq 5 ] || die 'names clients for daemons that are gone'

# A checked desktop batch can ship without a local Android build. The next
# normal deploy must still see the APK as due.
write mobile/app.java deferred
write web/src/app.ts desktop
write src/lib.rs desktop
deploy --no-apk || die 'defer APK'
ran "cargo restart $binaries/omp-pulse-$(id daemon) web"
[ "$(live)" = "$(id client)" ] || die 'wrong client after --no-apk'
grep -q -- '--no-apk' "$fixture/out" || die 'must say APK was deferred'
for arg in --daemon --apk --phone --rollback --build-only; do
  if deploy --no-apk "$arg"; then die "accepted --no-apk $arg"; fi
done
deploy || die 'offer deferred app'
ran "apk $(apk_id)"

# Work merged on GitHub meanwhile stops the deploy, known before or not.
before="$(live)"
git clone -q "$fixture/github" "$fixture/colleague"
git -C "$fixture/colleague" commit -q --allow-empty -m merged
git -C "$fixture/colleague" push -q origin main
write web/src/app.ts behind
for known in no yes; do
  if deploy; then die "shipped without GitHub's main (known before: $known)"; fi
  grep -q "1 commits on GitHub's main are not in this branch" "$fixture/out" || die 'no reason given'
  [ "$(live)" = "$before" ] || die 'went live before the refusal'
done
ran ''

echo 'only the changed part is built, put live, rolled back and kept: ok'
