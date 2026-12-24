#!/usr/bin/env bash
# Print the folder of a herdr for the terminal handoff suites: the installed one,
# else the release pinned here, which is fetched once per machine and checked.
#
# Without it those two suites failed on every machine whose owner does not use
# herdr, so what they guard was changed for weeks without anybody running them.
set -euo pipefail

if installed=$(command -v herdr); then
  dirname "$installed"
  exit
fi
version=0.9.5
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) name=herdr-linux-x86_64 digest=14d9e8bc8b4a9e0118d77c32266f76d461f09b40342eb23752960bd89f59929d ;;
  Linux-aarch64) name=herdr-linux-aarch64 digest=17d7536f2da50859523680ef279dffcac8e4a235f4e46fe8da6c2ec44141897c ;;
  *) echo "install herdr: this script has none for $(uname -sm)" >&2; exit 1 ;;
esac
dir=${XDG_CACHE_HOME:-$HOME/.cache}/omp-pulse-test/herdr-$version
if [ ! -x "$dir/herdr" ]; then
  mkdir -p "$dir"
  part=$(mktemp "$dir/part.XXXXXX")
  trap 'rm -f "$part"' EXIT
  curl -fsSL --retry 3 -o "$part" "https://github.com/herdrdev/herdr/releases/download/v$version/$name"
  echo "$digest  $part" | sha256sum -c - >/dev/null
  chmod 755 "$part"
  mv "$part" "$dir/herdr"
fi
echo "$dir"
