#!/usr/bin/env bash
# Local entry point for the morning review. The plan, receipts and original
# commits must be available. Reranking does not rebuild or contact GitHub.
set -euo pipefail
[[ $# = 2 && -d $1 && ! -e $2 ]] || { echo 'compare.sh EVIDENCE_DIRECTORY NEW_REPORT_DIRECTORY' >&2; exit 2; }
kit=$(cd "$(dirname "$0")" && pwd)
source_dir=$(realpath "$1")
mkdir -p "$2"
out=$(realpath "$2")
ln -s "$source_dir/cells" "$out/cells"
cp "$source_dir/plan.json" "$source_dir/workers.json" "$out/"
node "$kit/contest.mjs" rank "$out/plan.json" "$out/cells" > "$out/result.json"
options=()
if [ -f "$source_dir/review-note.json" ]; then options+=("$source_dir/review-note.json"); fi
node "$kit/matrix.mjs" "$out" "$out/checks.html" "${options[@]}"
jq '{winner,optimal,qualified,interactions,unknown,unresolved,dependent,next}' "$out/result.json"
echo "$out/checks.html"
