#!/usr/bin/env bash
# Read-only after deployment. Resolve both addresses from the active service,
# not an origin in a finding or in a candidate. Never save a session or a token.
set -euo pipefail
[[ $# = 2 && $1 =~ ^[0-9a-f]{40}$ && ! -e $2 ]] || { echo 'prove.sh CHECKED_TREE new-proof.json' >&2; exit 2; }
[ "$(git rev-parse HEAD^{tree})" = "$1" ]
[ "$(git rev-parse origin/main^{tree})" = "$1" ]
git diff --quiet HEAD -- . ':(exclude)scripts/deploy/pulse-deploy.sh'
source scripts/deploy/pulse-target.sh
unset OMP_PULSE_SERVER_URL OMP_PULSE_FUNNEL
pulse_target
pulse_endpoint
client=$(scripts/release/release-id.sh client)
daemon=$(scripts/release/release-id.sh daemon)
asset=target/parts/client-$client
binary=target/parts/omp-pulse-$daemon
[ -x "$binary" ] && [ -r "$asset/index.html" ] || { echo 'missing checked build' >&2; exit 1; }
args=(); if [ "$PULSE_SCOPE" = user ]; then args=(--user); fi
systemctl "${args[@]}" is-active --quiet "$PULSE_UNIT"
pid=$(systemctl "${args[@]}" show -p MainPID --value "$PULSE_UNIT")
[[ $pid =~ ^[1-9][0-9]*$ ]]
cmp --silent "$binary" "$PULSE_EXE"
cmp --silent "$binary" "/proc/$pid/exe"
state=${OMP_PULSE_STATE_DIR:-$HOME/.local/state/omp-pulse}
[ "$(tail -1 "$state/client/.deployed")" = "$daemon $client" ]
[ "$(cat "$state/client/for-$daemon")" = "$client" ]
diff -qr "$asset" "$state/client/$client" >/dev/null
entry=$(sed -nE 's/.*src="\.\/(assets\/index-[a-zA-Z0-9_-]+\.js)".*/\1/p' "$asset/index.html")
[[ $entry =~ ^assets/index-[a-zA-Z0-9_-]+\.js$ ]]
# Never follow redirects with the owner's credentials. Only the two API
# endpoints need authorisation. Discard the listing after the shape check.
api() {
  printf 'Authorization: Bearer %s\n' "$(cat "$state/token")" | pulse_curl --max-time 15 -fsS -H @- "$1"
}
for url in "$PULSE_LOCAL" "$PULSE_ORIGIN"; do
  api "$url/api/version" | jq -e --arg c "$client" --arg d "$daemon" '.daemonId==$d and .releaseId==$c' >/dev/null
  api "$url/api/sessions?limit=5" | jq -e '(.sessions // .)|type=="array"' >/dev/null
  pulse_curl --max-time 15 -fsS "$url/app/" | cmp --silent "$asset/index.html" -
  pulse_curl --max-time 15 -fsS "$url/app/$entry" | cmp --silent "$asset/$entry" -
  echo "${url%%:*} matched version, listing, shell and entry script"
done
[ "$(systemctl "${args[@]}" show -p MainPID --value "$PULSE_UNIT")" = "$pid" ]
restarts=$(systemctl "${args[@]}" show -p NRestarts --value "$PULSE_UNIT")
sha() { sha256sum "$1" | cut -d' ' -f1; }
set -C
jq -n --arg commit "$(git rev-parse HEAD)" --arg tree "$1" --arg at "$(date -u +%FT%TZ)" \
  --arg daemon "$daemon" --arg client "$client" --arg executable "$(sha "$binary")" --arg shell "$(sha "$asset/index.html")" \
  --arg entry "$(sha "$asset/$entry")" --argjson restarts "$restarts" \
  '{commit:$commit,tree:$tree,at:$at,daemon:$daemon,client:$client,restarts:$restarts,sha256:{executable:$executable,shell:$shell,entry:$entry},verified:["process","installed files","HTTP","HTTPS"],apk:"not checked"}' >"$2"
