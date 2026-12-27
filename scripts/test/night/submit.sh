#!/usr/bin/env bash
# Only for an explicitly reviewed PUBLIC set. Has no merge or deployment step.
set -euo pipefail
[ "${1:-}" = --reviewed-public ] && [[ ${2:-} =~ ^[a-z0-9-]+$ ]] && [ $# = 3 ] || { echo 'submit.sh --reviewed-public name locked-plan.json' >&2; exit 2; }
kit=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d); trap 'rm -rf -- "$tmp"' EXIT
node "$kit/contest.mjs" trees "$3" "$tmp/trees.json"
base=$(jq -er '.base' "$3"); parents=(-p "$base")
while read -r sha; do
  git merge-base --is-ancestor "$sha" "$base" || { echo "The comparison ref would publish more history: $sha. Use a reviewed integration commit as the base." >&2; exit 1; }
done < <(jq -r '.items[].after,.items[].before,.guards[].before' "$3" | sort -u)
export GIT_INDEX_FILE=$tmp/index
git read-tree "$base"
put() { git update-index --add --cacheinfo "100644,$(git hash-object -w "$1"),$2"; }
put "$kit/contest.mjs" scripts/test/night/contest.mjs
put "$kit/runners.yml" .github/workflows/night-check.yml
put "$3" plan.json
commit=$(git commit-tree "$(git write-tree)" "${parents[@]}" -m 'Compare the reviewed combinations on isolated runners')
ref=checker/compare-$2
git push -q origin "$commit:refs/heads/$ref"
echo "$ref $commit"
