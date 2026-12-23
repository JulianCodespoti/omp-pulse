#!/usr/bin/env bash
# Fetch one published omp for Linux x64 and check it against the digest GitHub
# records for that release.
#
#   scripts/omp/download.sh <version|pinned> <dir>   # writes <dir>/omp
#
# `pinned` is the version phone mode ships (runtime.json), so the browser gate
# tests what people run and an upstream release cannot turn a pull request red.
# Needs `gh` with a token (GH_TOKEN in CI) and `jq`.
set -euo pipefail

if [ "$#" -ne 2 ]; then
  sed -n '5p' "$0" | sed 's/^# *//' >&2
  exit 2
fi
version=$1 dir=$2
repo=can1357/oh-my-pi
if [ "$version" = pinned ]; then
  version=$(jq -er '.abis["arm64-v8a"].omp.version' "$(dirname "$0")/../../mobile/android/app/src/main/assets/runtime/runtime.json")
fi
tag="v${version#v}"
digest=$(gh api "repos/$repo/releases/tags/$tag" |
  jq -er '.assets[] | select(.name == "omp-linux-x64") | .digest | select(test("^sha256:[a-f0-9]{64}$")) | ltrimstr("sha256:")')
mkdir -p "$dir"
gh release download "$tag" --repo "$repo" --pattern omp-linux-x64 --output "$dir/omp" --clobber
echo "$digest  $dir/omp" | sha256sum -c - >/dev/null
chmod +x "$dir/omp"
echo "omp $tag"
