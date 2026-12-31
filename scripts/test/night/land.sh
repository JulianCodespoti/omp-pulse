#!/usr/bin/env bash
# Explicit, serial merge of just the already-reviewed pull and the exact head
# and base checked by scripts/ci.sh --hosted. Never mark a failed gate ready.
set -euo pipefail
[[ $# = 6 && $1 == --confirmed-public && $2 =~ ^[0-9]+$ && $3 =~ ^[0-9]+$ && $4 =~ ^[0-9a-f]{40}$ && -s $6 ]] || { echo 'land.sh --confirmed-public PR CI_RUN EXPECTED_BASE TITLE BODY_FILE' >&2; exit 2; }
pr=$2 run=$3 base=$4
exec 9>"$(git rev-parse --git-common-dir)/checker-merge.lock"; flock -n 9
[ -z "$(git status --porcelain)" ]
head=$(git rev-parse HEAD)
git fetch -q origin main
[ "$(git rev-parse origin/main)" = "$base" ] && git merge-base --is-ancestor "$base" HEAD || { echo 'main changed; integrate it and run hosted again'; exit 1; }
gh pr view "$pr" --json state,headRefOid,baseRefName,headRefName,isDraft | jq -e --arg head "$head" --arg name "$(git branch --show-current)" '.state=="OPEN" and .headRefOid==$head and .headRefName==$name and .baseRefName=="main" and .isDraft' >/dev/null
gh run view "$run" --json event,headSha,conclusion,workflowName,jobs | jq -e --arg h "$head" '.headSha==$h and .event=="pull_request" and .workflowName=="CI" and .conclusion=="success" and (.jobs|length)>=20 and all(.jobs[];.conclusion=="success")' >/dev/null
checks=$(gh pr checks "$pr" --json name,state,link)
jq -e --arg id "/$run/" '([.[]|select(.state=="SUCCESS" and (.link|contains($id)))]|length)>=20 and all(.[]; .state=="SUCCESS" or (.state=="SKIPPED" and .name=="Publish to GitHub Pages"))' <<<"$checks" >/dev/null
jq -r 'group_by(.state)[]|"\(length) \(.[0].state)"' <<<"$checks"
gh pr edit "$pr" --title "$5" --body-file "$6" >/dev/null
[ "$(git ls-remote origin refs/heads/main | cut -f1)" = "$base" ]
gh pr ready "$pr"
gh pr merge "$pr" --merge --match-head-commit "$head"
git fetch -q origin main
git merge-base --is-ancestor "$head" origin/main && git diff --quiet "$head" origin/main || { echo 'main does not match the tested tree; do not deploy'; exit 1; }
git log --oneline -1 origin/main
echo "Tree $(git rev-parse HEAD^{tree}) matched"
