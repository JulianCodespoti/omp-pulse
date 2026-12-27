#!/usr/bin/env bash
# Positive control. Two invented changes pass separately and overfill a fixed
# budget together. Use real commits, test processes, and the release-ID script.
set -euo pipefail
kit=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d); trap 'rm -rf -- "$tmp"' EXIT
cd "$tmp"; git init -q; git config user.name fixture; git config user.email fixture@example.invalid
mkdir -p scripts/release src extensions docs/user examples/plugins web/{src,test,public,build}
cp "$kit/../../release/release-id.sh" scripts/release/
touch build.rs Cargo.toml Cargo.lock protocol-version.json docs/user/plugins.md web/{index.html,package-lock.json,package.json,vite.config.ts,tsconfig.json} scripts/release/{targets.json,third-party-licenses.mjs}
touch src/a.rs extensions/a.ts examples/plugins/example web/public/x web/build/x; echo "{}" >web/package.json
for part in alpha beta; do
  echo 'export default 0;' > web/src/$part.mjs
  cat > web/test/$part.test.mjs <<END
import assert from 'node:assert/strict';
import value from '../src/$part.mjs';
assert.equal(value,1,'$part has no working slot');
END
done
cat > web/test/limit.test.mjs <<'END'
import assert from 'node:assert/strict';
import a from '../src/alpha.mjs';
import b from '../src/beta.mjs';
assert.ok(a+b<=1,'the two features exceeded the shared slot budget');
END
git add -- scripts src extensions docs examples web Cargo.toml Cargo.lock build.rs protocol-version.json
git commit -qm 'Control and probes'
base=$(git rev-parse HEAD)
for part in alpha beta; do
  echo 'export default 1;' >web/src/$part.mjs
  GIT_INDEX_FILE=$tmp/$part.index git read-tree "$base"
  GIT_INDEX_FILE=$tmp/$part.index git add -- web/src/$part.mjs
  rev=$(git commit-tree "$(GIT_INDEX_FILE=$tmp/$part.index git write-tree)" -p "$base" -m "$part alone")
  printf 'Status: ready\n%s\n' "$rev" >"$part.md"; printf '# Confirmed\n%s\n' "$rev" >"$part.verdict.md"
  echo "{\"id\":\"$part\",\"before\":\"$base\",\"after\":\"$rev\",\"suite\":\"web/test/$part.test.mjs\",\"red\":\"$part has no working slot\",\"reviewed\":true}" >>items
done
jq -s --arg b "$base" '{base:$b,items:.,guards:[{id:"limit",before:$b,suite:"web/test/limit.test.mjs"}]}' items >input
run() { node "$kit/contest.mjs" "$@"; }
run lock input plan .; run run plan cells; run rank plan cells >ranking
jq -e '.winner.selected==["alpha"] and .qualified==["alpha","beta"] and .interactions[0].lost[0].states==["pass","pass","pass","fail"]' ranking >/dev/null
mv cells/base.json base.json
if run rank plan cells 2>/dev/null; then exit 1; fi
jq '.experiment="stale"' base.json >cells/base.json
if run rank plan cells 2>/dev/null; then exit 1; fi
sed -i 's/Confirmed/Rejected/' alpha.verdict.md
if run lock input plan2 . 2>/dev/null; then exit 1; fi
echo 'Pair-only failure isolated. Missing, stale and rejected evidence refused.'
