#!/usr/bin/env bash
# The project's validation gate. Hosted CI (.github/workflows/ci.yml) runs it on
# Linux for every push to main and every pull request, so a new check goes into
# its list of steps, scripts/test/gate.mjs, and both places pick it up.
#
# Usage:
#   scripts/ci.sh --quick      # after an edit, about 20 s: the tests that say the
#                              # most about it, browser suites included
#   scripts/ci.sh --changed    # before a commit: every check that what changed
#                              # since it last passed here can reach. Leaves the
#                              # release builds to hosted CI and says so.
#   scripts/ci.sh              # everything that needs no browser, emulator,
#                              # container or model provider
#   scripts/ci.sh --group web  # only the non-cargo half (web, docs, tooling,
#                              # Android host-JVM, harness tests)
#   scripts/ci.sh --group rust # only the cargo half (fmt, clippy, build,
#                              # test, Windows, e2e daemon, fresh install)
#   scripts/ci.sh --group browser [--shard i/n]
#                              # every screen and gesture in headless Chromium
#                              # against a real omp and a scripted local model
#   scripts/ci.sh --full       # also the musl build, the Android JVM tests and
#                              # every end-to-end tier (browser, omp, emulator)
# Hosted CI runs the groups as parallel jobs, the browser one split into shards.
# web and rust together are exactly the default tier.
#
# Prerequisites on a fresh clone (Linux host):
#   - Rust stable with rustfmt + clippy, and the Windows target:
#       rustup target add x86_64-pc-windows-gnu
#     plus a MinGW-w64 C toolchain (x86_64-w64-mingw32-gcc) for `ring`.
#   - Node.js matching web/package.json "engines" (22.22+, 24.15+ or 26+), npm.
#     The first run installs web/node_modules and builds the embedded web
#     client into public/app, which build.rs requires.
#   - python3 with the websockets module (e2e: daemon), a JDK (17+; `java` on
#     PATH), curl, jq.
#   - omp on PATH is optional: the smoke suite skips its live-child checks
#     without it and names them.
#   - --quick, --changed and --group browser: omp on PATH or OMP_BIN
#     (scripts/omp/download.sh fetches one) and Chromium (OMP_PULSE_CHROMIUM).
#     No model account.
#   - --full only: docker (set DOCKER="sudo docker" if your user cannot reach
#     the daemon); omp on PATH with a model provider configured (for the
#     terminal handoff suites; the others use a scripted local model);
#     Chromium (OMP_PULSE_CHROMIUM, see e2e/lib/env.mjs); herdr on PATH; and
#     for the Android steps the Android SDK, JDK 21 (OMP_PULSE_JDK), an
#     aarch64 musl toolchain for the phone-mode daemon and an AVD (see the
#     header of e2e/with-emulator.sh).
here="$(dirname "${BASH_SOURCE[0]}")"
"$here/test/packages.sh" || exit
exec node "$here/test/gate.mjs" "$@"
