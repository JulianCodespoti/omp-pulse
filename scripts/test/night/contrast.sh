#!/usr/bin/env bash
# Rebuild a visual four-way contrast on a common, explicitly reviewed control.
# Run from a clean checkout with cached daemons. The names refer to the plan,
# not input paths, and neither the current branch nor index changes.
set -euo pipefail
[[ $# = 5 && ! -e $5 && $2 =~ ^[a-f0-9]{8,40}$ ]] || { echo 'contrast.sh PLAN CONTROL A B NEW_OUT' >&2; exit 2; }
kit=$(cd "$(dirname "$0")" && pwd)
base=$(git rev-parse --verify "$2^{commit}")
[ "$3" != "$4" ]
out=$(realpath -m "$5"); mkdir -p "$out"
tmp=$(mktemp -d); trap 'rm -rf -- "$tmp"' EXIT
for set in neither a b both; do
  export GIT_INDEX_FILE=$tmp/index
  git read-tree "$base"
  for part in a b; do
    if [[ $set = both || $set = "$part" ]]; then
      if [[ $part = a ]]; then name=$3; else name=$4; fi
      before=$(jq -er --arg id "$name" '.items[]|select(.id==$id)|.before' "$1")
      after=$(jq -er --arg id "$name" '.items[]|select(.id==$id)|.after' "$1")
      [[ $before =~ ^[0-9a-f]{40}$ && $after =~ ^[0-9a-f]{40}$ ]]
      git diff --binary --no-ext-diff --no-textconv "$before" "$after" | git apply --cached --3way
    fi
  done
  tree=$(git write-tree); unset GIT_INDEX_FILE
  commit=$(git commit-tree "$tree" -p "$base" -m "Compare $3 and $4: $set")
  printf '%s %s %s\n' "$set" "$commit" "$tree" >>"$out/trees"
  # A worktree lives only for the duration of the replay. Use a local clone
  # so there are no dangling worktree registrations on interruption.
  git clone --quiet --shared --no-checkout . "$tmp/$set"
  git -C "$tmp/$set" switch --quiet --detach "$commit"
  server=$(cd "$tmp/$set" && scripts/release/release-id.sh daemon)
  mkdir -p "$tmp/$set/target/parts"
  cp --reflink=auto "target/parts/omp-pulse-$server" "$tmp/$set/target/parts/"
  if cmp -s web/package-lock.json "$tmp/$set/web/package-lock.json" && [ -e web/node_modules/.package-lock.json ]; then
    cp -a --reflink=auto web/node_modules "$tmp/$set/web/"
    touch "$tmp/$set/web/node_modules/.package-lock.json"
  fi
  (cd "$tmp/$set" && "$kit/replay.sh" "$out/$set.json")
done
