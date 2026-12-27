#!/usr/bin/env bash
# Fetch only evidence bound to this run, selected plan and checker. No pushes.
set -euo pipefail
[[ $# = 3 && $1 =~ ^[0-9]+$ && -f $2 && ! -e $3 ]] || { echo 'collect.sh RUN PLAN FRESH_DIRECTORY' >&2; exit 2; }
kit=$(cd "$(dirname "$0")" && pwd)
run=$1 out=$3
mkdir -p "$out"
gh run view "$run" --json name,headSha,startedAt,updatedAt,url,jobs,conclusion >"$out/workers.json"
commit=$(jq -er 'select(.conclusion=="success" and .name=="Compare locked combinations")|.headSha' "$out/workers.json")
if ! git cat-file -e "$commit^{commit}" 2>/dev/null; then git fetch --quiet origin "$commit"; fi
for file in contest.mjs runners.yml; do
  path=scripts/test/night/contest.mjs
  if [ "$file" = runners.yml ]; then path=.github/workflows/night-check.yml; fi
  git show "$commit:$path" | cmp -s - "$kit/$file"
done
git show "$commit:plan.json" | cmp -s - "$2"
cp "$2" "$out/plan.json"
gh run download "$run" -p 'cells-*' --dir "$out/artefacts"
mkdir "$out/cells"
while IFS= read -r -d "" cell; do
  ln "$cell" "$out/cells/$(basename "$cell")"
done < <(find "$out/artefacts" -type f -name "*.json" -print0)
node "$kit/contest.mjs" rank "$out/plan.json" "$out/cells" >"$out/result.json"
jq '{winner,optimal,interactions,unresolved,unknown,next}' "$out/result.json"
