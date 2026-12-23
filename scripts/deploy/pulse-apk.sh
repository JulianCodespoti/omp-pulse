#!/usr/bin/env bash
set -euo pipefail
# pulse-apk: build the Android app for your own daemon and put it on offer there.
#
# scripts/deploy/pulse-deploy.sh runs this in the background when the app's own
# sources changed, or for its --apk. By hand it does the same in the foreground.
#
# The daemon serves it from disk, <state>/client/apk-<version>/, as soon as
# <state>/client/apk names that directory; it never was in the daemon's interest
# to carry the app, and rebuilding one for the other cost minutes.
#
# The order is not free: Capacitor copies public/app into the app and the phone's
# daemon has it compiled in, so the web client comes first; Gradle packages that
# daemon, so it comes second. A `gradlew clean` (after an AGP or Gradle bump, or a
# change of signing or R8 rules) deletes the phone's daemon and is safe before
# this, not in between.

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
source "$ROOT/scripts/deploy/pulse-target.sh"
CLIENTS="${OMP_PULSE_STATE_DIR:-$HOME/.local/state/omp-pulse}/client"
# JDK 21 for Gradle (the newer system default fails in jlink).
JDK="${OMP_PULSE_JDK:-/usr/lib/jvm/java-21-openjdk}"
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Android/Sdk}"

node_exec() {
  if command -v mise >/dev/null 2>&1; then
    mise exec node@22.23.2 -- "$@"
  else
    "$@"
  fi
}
# 75 (EX_TEMPFAIL) comes from a queue in front of cargo and npm on a shared
# machine: no turn for this build yet.
queued() {
  local status
  while :; do
    status=0
    "$@" || status=$?
    [ "$status" -eq 75 ] || return "$status"
    sleep 1
  done
}

pulse_endpoint
export OMP_PULSE_SERVER_URL="$PULSE_URL"
identities() { for part in apk client daemon; do scripts/release/release-id.sh "$part"; done | paste -sd' '; }
IDENTITIES="$(identities)"
read -r APK_ID CLIENT_ID DAEMON_ID <<<"$IDENTITIES"
# pulse-deploy.sh reads this line, so as not to try the same sources again.
trap '[ "$?" -eq 0 ] || echo "RESULT failed: $APK_ID"' EXIT
export OMP_PULSE_RELEASE_ID="$APK_ID"
echo "→ Android app $APK_ID for $PULSE_URL, with web client $CLIENT_ID and daemon $DAEMON_ID"

echo "→ web client"
(cd web && VITE_RELEASE_ID="$CLIENT_ID" node_exec node node_modules/vite/bin/vite.js build \
  --base=./ --outDir ../public/app --emptyOutDir --sourcemap false)

echo "→ capacitor sync android"
# mobile/node_modules is not committed: install it from the lockfile when it
# is missing or older than the lock (Gradle builds Capacitor from it).
[ mobile/node_modules/.package-lock.json -nt mobile/package-lock.json ] ||
  (cd mobile && queued node_exec npm ci --no-audit --no-fund)
(cd mobile && queued node_exec npx cap sync android)

queued scripts/android/build-runtime.sh

echo "→ gradle assembleRelease"
(cd mobile/android && JAVA_HOME="$JDK" ./gradlew assembleRelease)
APK="mobile/android/app/build/outputs/apk/release/app-release.apk"
[ -f "$APK" ] || {
  echo "$APK was not produced" >&2
  exit 1
}

# A debug-signed APK cannot update an installed release-signed one, so an
# unsigned or debug fallback here would be worse than failing.
AAPT2="$(find "$ANDROID_HOME/build-tools" -name aapt2 -type f 2>/dev/null | sort -r | head -n1)"
[ -n "$AAPT2" ] || {
  echo "aapt2 not found" >&2
  exit 1
}
# Read the version from the ARTEFACT, never from build.gradle: versionCode is
# computed there (epoch minutes + commit count) and a grep returns the
# expression, not the value.
BADGING="$("$AAPT2" dump badging "$APK")"
VERSION_CODE="$(sed -n "s/.*versionCode='\([0-9]*\)'.*/\1/p" <<<"$BADGING" | head -n1)"
VERSION_NAME="$(sed -n "s/.*versionName='\([^']*\)'.*/\1/p" <<<"$BADGING" | head -n1)"
[ -n "$VERSION_CODE" ] || {
  echo "could not read versionCode from the APK" >&2
  exit 1
}
MANIFEST="$("$AAPT2" dump xmltree "$APK" --file AndroidManifest.xml)"
grep -Fq "$APK_ID" <<<"$MANIFEST" || {
  echo "the APK does not carry the identity $APK_ID" >&2
  exit 1
}
[ "$(identities)" = "$IDENTITIES" ] || {
  echo "the sources changed during the build; what came out is none of them" >&2
  exit 1
}

NEW="$CLIENTS/.apk-new"
rm -rf -- "$NEW"
mkdir -p "$NEW"
cp -- "$APK" "$NEW/app-release.apk"
jq --arg id "$APK_ID" --arg client "$CLIENT_ID" --arg daemon "$DAEMON_ID" \
  --argjson code "$VERSION_CODE" --arg name "$VERSION_NAME" --argjson size "$(stat -c %s "$APK")" \
  --arg time "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" --arg sha "$(git rev-parse --short HEAD 2>/dev/null || echo no-git)" '
  if keys == ["minClientProtocolVersion", "protocolVersion"] then {
    apk: "app-release.apk",
    releaseId: $id,
    clientId: $client,
    daemonId: $daemon,
    protocolVersion,
    minClientProtocolVersion,
    capabilities: ["offlineRecovery", "deepLinks", "notifications", "bubbles", "explicitUpdates"],
    versionCode: $code,
    versionName: $name,
    size: $size,
    buildTime: $time,
    gitSha: $sha
  } else error("protocol-version.json must contain exactly protocolVersion and minClientProtocolVersion") end
' protocol-version.json >"$NEW/app-release.json"
# Whole before it has its name, and named last: a half-copied APK served to a
# phone is a corrupt install, not a retry.
rm -rf -- "$CLIENTS/apk-$VERSION_CODE"
mv -T -- "$NEW" "$CLIENTS/apk-$VERSION_CODE"
printf '%s\n' "apk-$VERSION_CODE" >"$CLIENTS/.apk.new"
mv -f -- "$CLIENTS/.apk.new" "$CLIENTS/apk"
# The one before stays for a phone that is still downloading it.
{ ls -1dt "$CLIENTS"/apk-[0-9]*/ || true; } | tail -n +3 | while IFS= read -r old; do rm -rf -- "$old"; done
echo "RESULT ok: Android app $VERSION_NAME ($VERSION_CODE, $(awk "BEGIN{printf \"%.1f\", $(stat -c %s "$CLIENTS/apk-$VERSION_CODE/app-release.apk") / 1048576}") MB) is on offer"
