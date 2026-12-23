#!/usr/bin/env bash
# Build one part of omp-pulse from this source tree and print where it is:
#
#   scripts/release/build-part.sh client   # target/parts/client-<id>/
#   scripts/release/build-part.sh daemon   # target/parts/omp-pulse-<id>, without a client in it
#
# What is there already is not built again: <id> is the identity of the part's
# sources (scripts/release/release-id.sh). A deploy ships these files and the
# browser suites run against them, so what is shipped is what was tested, and a
# deploy after a test run has nothing left to build.
#
# Source maps go beside the client, not into it: target/parts/client-<id>.maps/.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
PARTS=target/parts
KEEP=6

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

unchanged() {
  [ "$(scripts/release/release-id.sh "$1")" = "$ID" ] || {
    echo "the sources of the $1 changed while it was being built; try again" >&2
    return 1
  }
}

# $1 becomes $2 at once and whole. Another build of the same may have been first.
place() {
  if [ -e "$2" ]; then rm -rf -- "$1"; else mv -- "$1" "$2"; fi
}

prune() {
  local path kept=0
  while IFS= read -r path; do
    [ $((kept += 1)) -le "$KEEP" ] || rm -rf -- "$path" "$path.maps"
  done < <(find "$PARTS" -mindepth 1 -maxdepth 1 -name "$1-*" ! -name '*.maps' -printf '%T@ %p\n' | sort -rn | cut -d' ' -f2-)
}

build_client() {
  local new="$PARTS/.client.$$" node=node
  if command -v mise >/dev/null 2>&1; then
    # The binary itself: `mise exec` and npx each cost a start-up of their own.
    node="$(mise where node@22.23.2)/bin/node"
  fi
  [ web/node_modules/.package-lock.json -nt web/package-lock.json ] || (cd web && queued npm ci --no-audit --no-fund)
  (cd web && VITE_RELEASE_ID="$ID" "$node" node_modules/vite/bin/vite.js build \
    --base=./ --outDir "../$new" --emptyOutDir --sourcemap hidden)
  mkdir -p "$new.maps"
  find "$new" -name '*.map' -exec mv -t "$new.maps" -- {} +
  unchanged client
  place "$new.maps" "$OUT.maps"
  place "$new" "$OUT"
}

build_daemon() {
  local new="$PARTS/.omp-pulse.$$"
  # The environment may switch incremental builds off, over the profile.
  CARGO_INCREMENTAL=1 OMP_PULSE_DAEMON_ID="$ID" \
    queued cargo build --locked --profile live --no-default-features --target-dir target
  install -m755 target/live/omp-pulse "$new"
  # build.rs has refused if the sources are not those of $ID.
  mv -f -- "$new" "$OUT"
}

case "${1:-}" in
client) name=client ;;
daemon) name=omp-pulse ;;
*)
  echo "usage: $0 client|daemon" >&2
  exit 2
  ;;
esac
mkdir -p "$PARTS"
trap 'rm -rf -- "$PARTS"/.*."$$" "$PARTS"/.*."$$".maps' EXIT
ID="$(scripts/release/release-id.sh "$1")"
OUT="$PARTS/$name-$ID"
if [ -e "$OUT" ]; then
  touch -- "$OUT"
else
  "build_$1" >&2
  prune "$name"
fi
printf '%s\n' "$PWD/$OUT"
