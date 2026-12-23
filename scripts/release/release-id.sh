#!/usr/bin/env bash
# Print the identity of one part of omp-pulse, from this source tree:
#
#   scripts/release/release-id.sh client   # the web client
#   scripts/release/release-id.sh daemon   # the Rust daemon
#   scripts/release/release-id.sh apk      # the Android app's own code
#
# An identity is a fingerprint of the files that part is made from and of nothing
# else: not the commit, and not the other parts. One identity for all three made
# a changed line of CSS look like a new daemon, which had to be compiled and
# restarted. Uncommitted and untracked files count, generated ones do not.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

# INVARIANT: build.rs `daemon_id` lists the same inputs and hashes them the same
# way; the daemon carries the result. A deploy passes it the ID printed here, and
# the build stops when the two differ.
daemon_files() {
  find src extensions build.rs Cargo.toml Cargo.lock protocol-version.json docs/user/plugins.md examples/plugins \
    -type d \( -name test -o -name tests -o -name testdata \) -prune -o -type f ! -name '*tests.rs' -print
}

# Cargo.toml, Cargo.lock and the release targets decide the licence notices that
# the client carries (scripts/release/third-party-licenses.mjs).
client_files() {
  find web/src web/public web/build web/index.html web/package.json web/package-lock.json web/vite.config.ts \
    web/tsconfig.json protocol-version.json Cargo.toml Cargo.lock \
    scripts/release/targets.json scripts/release/third-party-licenses.mjs -type f
}

# The web client and the daemon that the app also carries have identities of their
# own and are left out: a phone that shows its computer's Pulse needs no new app
# when one of them changes. git knows which files below mobile/ are generated.
apk_files() {
  git ls-files --cached --others --exclude-standard -- mobile phone-harness protocol-version.json \
    scripts/android/build-runtime.sh ':!mobile/android/host-tests' ':!mobile/android/app/src/test' ':!phone-harness/tests' |
    while IFS= read -r file; do [ ! -f "$file" ] || printf '%s\n' "$file"; done
}

fingerprint() { LC_ALL=C sort | tr '\n' '\0' | xargs -0 sha256sum -- | sha256sum | cut -c1-20; }

case "${1:-}" in
client) client_files | fingerprint ;;
daemon) daemon_files | fingerprint ;;
# The app is built for one computer, so that is an input as well.
apk) { apk_files | fingerprint && printf '%s\n' "${OMP_PULSE_SERVER_URL:-}"; } | sha256sum | cut -c1-20 ;;
*)
  echo "usage: $0 client|daemon|apk" >&2
  exit 2
  ;;
esac
