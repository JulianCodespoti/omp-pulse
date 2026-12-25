# AGENTS.md

Instructions for AI coding agents (and humans) changing this repository: the
things that are easy to get wrong without being told. For layout, use search:
every `src/**/*.rs` starts with a `//!` header stating its job, and
`docs/internals/modules.md` is the generated index. The repository map and
where new things go are in [CONTRIBUTING.md](CONTRIBUTING.md); every other doc
is indexed in [docs/README.md](docs/README.md).

## What this is

`omp-pulse` is a single-binary Rust daemon (tokio/axum) with an embedded React web
client. It lets a phone browse and drive [omp](https://github.com/can1357/oh-my-pi)
coding sessions over authenticated HTTP/WebSocket APIs. The same web client ships
in a Capacitor Android app, which can also run omp and the daemon on the phone
itself ("phone mode").

Live data reaches the phone three ways: `omp --mode rpc-ui` children the daemon
spawns (`src/omp/child.rs`), the desktop link each desktop omp's extension dials
(`src/omp/desktop.rs`), and session-file tailing
(`src/sessions/watcher.rs` → `src/sessions/jsonl.rs`). `src/server/ws.rs` is
the bounded per-client fan-out hub; `src/server/delta.rs` encodes streaming
text deltas. Why three, and how they meet:
[docs/internals/architecture.md](docs/internals/architecture.md#the-live-paths-and-why-there-are-three).

## The gate: `scripts/ci.sh`

`scripts/ci.sh` is the gate. Hosted CI (`.github/workflows/ci.yml`) runs it on
Linux for every push to main and every PR, as parallel jobs (`--group web-core`,
`web-unit` in four shards, `rust-lint`, `rust-build`, `rust-test`, `rust-windows`,
and `browser` in eight shards), plus `cargo test` on real macOS and Windows. To
add a check, add it to its list of steps, `scripts/test/gate.mjs`, inside the
group it belongs to.

**After an edit: `scripts/ci.sh --quick`**, about 25 seconds: types, lint, and the unit
tests and browser suites that say the most about what you changed. **Before a commit:
`scripts/ci.sh --changed`**, every check that the change can reach: seconds for a screen
of its own, two or three minutes for code that every chat runs. Both leave out what would
only pass again, because the functions that each test runs are recorded when it passes. So
do not pick suites by hand, and do not run a whole tier to be sure. Hosted CI runs
everything on the pull request. If that fails where `--changed` passed, the records have
a hole: fix it (`scripts/test/`, `e2e/lib/affected.mjs`), not only the test.

**In a new worktree, or with other work running here: commit, then
`scripts/ci.sh --hosted`** in place of `--changed`. It pushes the branch, opens a draft
pull request (which is public), has GitHub run all of the checks on machines of its own,
and prints each as it ends, with the output of those that fail. That is four to five
minutes, whatever this computer is doing. The first `--changed` of a worktree took 30 on
the same commit, beside other agents, and four suites failed in it that pass on GitHub.

```sh
scripts/ci.sh --quick     # while you work
scripts/ci.sh --changed   # before a commit; the first run on a machine runs everything
scripts/ci.sh --hosted    # all of it on GitHub's machines, for what is committed
scripts/ci.sh          # web client (public/app), docs match the code, web typecheck,
                       # web unit tests, extension and tooling tests, deploy scripts,
                       # Android host-JVM tests, phone harness tests, e2e helper tests,
                       # cargo fmt --check, cargo clippy -D warnings, cargo build --release,
                       # cargo test, windows cross-check, windows zero warnings,
                       # e2e: daemon, fresh-machine acceptance
scripts/ci.sh --group web|rust   # one half: the non-cargo steps, or the cargo ones
scripts/ci.sh --group browser    # every browser suite; hosted CI runs it on every PR
scripts/ci.sh --full   # adds musl static build, Android unit tests, e2e: omp, e2e: browser,
                       # e2e: android
```

Prerequisites are in its header (JDK 17+ with `java` on PATH; the
`x86_64-pc-windows-gnu` target and MinGW-w64). Every test kind and how to add
one: [docs/contributing/testing.md](docs/contributing/testing.md).

**Two targets, both at zero warnings.** `cargo build --release` and
`cargo build --release --target x86_64-pc-windows-gnu` must each emit zero
warnings. Windows-only warnings are invisible from a host build. Platform-gated
code is real here: `src/authority/guard.rs` gates open-file inspection by OS,
`src/service.rs` builds systemd/launchd/Task Scheduler definitions per platform,
and `src/bin/omp-pulse/native_publish.rs` compiles its publisher only on Linux.
Check both targets after touching platform-gated code.

## Changing the web client: the fast loop

A UI change should cost the edit plus well under a minute of checks. In order:

1. **Look at it** with the state camera, not a hand-driven browser:
   `node scripts/ui/states/capture.mjs --serve --vite` keeps a throwaway
   daemon, corpus, vite and headless Chromium up; each Enter re-shoots in
   seconds (`--only <id>` for one state). Shots land in `audit/ui-states.html`
   with a diff against the baseline. A new screen or state gets a recipe in
   `scripts/ui/states/recipes.mjs`. Do not drive a shared desktop browser for
   this: a backgrounded tab renders no frames, so screenshots show stale
   state and timing-based checks lie. [Details](docs/contributing/ui-review.md).
2. **Check it**: `scripts/ci.sh --quick`. While you work on one thing,
   `npm test -- <name>` in `web/` and `e2e/run.sh <suite>` run single tests;
   nothing has to be built first.
3. **On the phone**: `scripts/android/install-phone.sh` builds the signed APK
   in stage order, installs it over adb and checks the phone serves the new
   web client.

An agent harness that formats on write (omp's `lsp.formatOnWrite`) reflows all
of `web/src/styles.css` on any edit: blank lines everywhere and `a > b`
squashed to `a>b`, which also breaks the unit tests that parse its selectors.
If an edit's diff balloons, restore the file and reapply only your lines.

**One route per job; no legacy paths.** When a flow is replaced (connecting a
computer, switching machines, pairing), delete the old one in the same change:
its UI, its bridge method on both sides (`web/src/platform/local-mode.ts` and
`mobile/.../bridge/*.java`), its stubs and its tests. Do not keep "older shell"
fallbacks or `typeof bridge.x === "function"` checks: a changed bridge method
changes the app's own sources, so the deploy that ships the web side builds the
APK as well (`scripts/deploy/pulse-deploy.sh`). Every entry point to a job (a settings row,
the pair screen, a scanner) calls the same function; a second implementation
is how a scan ended up on a route that only half-worked.

## `public/app` is a compile-time input of a release

`include_dir!` bakes `public/app` into the binary when cargo compiles, and cargo
cannot see that on its own. `build.rs` declares it and refuses to build when
`public/app/index.html` is missing (a binary without it 404s `/app/` while looking
healthy). `cargo build --release` therefore needs `public/app` built first. The suites
do not: they run the parts that a deploy ships. Any new directory embedded at compile time
MUST be declared in `build.rs`. The web build command is in
[CONTRIBUTING.md](CONTRIBUTING.md#web-client-reactvite); `npm run build` writes
`web/dist`, which nothing embeds.

A deploy to your own daemon embeds nothing: see the next section.

## A deploy builds and ships by part

`scripts/deploy/pulse-deploy.sh` puts a change live on your own daemon. The web
client, the daemon and the Android app each have an identity, a fingerprint of their
own sources (`scripts/release/release-id.sh client|daemon|apk`), and only a part
that differs from what is live is built. A web change is published beside the running
daemon in seconds, without Rust and without a restart; a Rust change embeds no
client; the APK is built in the background. Keep it that way: an input that one part
takes from another makes every change cost all three again. Improve the script rather
than running ad-hoc build sequences.

- What `build.rs` hashes for the daemon and what `release-id.sh daemon` hashes must
  be the same files. A new `include_str!` from outside `src/` and `extensions/`
  belongs in both lists.
- Spawn tasks through `crate::task`, not `tokio::spawn`: its header says what the
  difference costs every build.
- Everything a daemon needs is in place before `scripts/deploy/pulse-restart.sh`
  puts it live. That changes the running daemon's program and keeps its agents, so
  deploy at any time, also from a chat it hosts. A bare `systemctl restart` ends
  every turn the daemon hosts: only when the person running it asks.
- What the daemon learns once about a running agent, or starts for a person, must
  survive that change or be waited for:
  [docs/internals/updates-in-place.md](docs/internals/updates-in-place.md#rules).
- `--rollback` goes back to what the last deploy replaced.

Details: [docs/contributing/deploying.md](docs/contributing/deploying.md).

**One `main`.** Local `main` and GitHub's drift apart when work lands on only one
of them: 209 commits once waited here while 12 others waited there, touching the
same files. Merge `origin/main` before you start and before you land, and open a
pull request the day work lands, so hosted CI tests it on macOS and Windows.
`pulse-deploy.sh` refuses to ship a branch that lacks merged work.

## Phone mode

Building the APK, runtime pins and bumping omp:
[docs/contributing/android.md](docs/contributing/android.md); the runtime itself:
[docs/internals/phone-mode.md](docs/internals/phone-mode.md). The rules:

- `libomppulse.so` is the daemon as a static aarch64 musl executable, not a
  library. `scripts/android/build-runtime.sh` builds it into
  `mobile/android/app/build/generated/runtime-jni/arm64-v8a/`; Gradle fails
  without it and `gradle clean` deletes it.
- Edit `mobile/android/app/src/main/assets/runtime/runtime.json` only with
  `node scripts/android/runtime-pins.mjs --update-omp <tag|latest>`, then
  `--check`. A wrong pin breaks first run on every phone.
- `mobile/android/vendor/proot/arm64-v8a/*.so` are unmodified Termux binaries
  (see `PROVENANCE.md` there) and only run while the APK keeps
  `useLegacyPackaging true`.
- Gradle needs JDK 21 (a newer JDK fails in jlink); set `OMP_PULSE_JDK`.

## Tests that touch the outside world

`cargo test` is hermetic. The suites under `e2e/` are not: they spawn real
`omp --mode rpc-ui` children (about 280 MiB each), answered by the scripted model
in `e2e/lib/scripted-model.mjs`. Rules:

1. **Always run them through the harness**: `e2e/run.sh <tier|suite>`, or
   `e2e/with-test-daemon.sh <command>` by hand. It creates a throwaway port,
   token, sessions root, state directory, runtime directory and herdr session.
   Never point a suite at a daemon you did not start (the conventional
   real-daemon port 7682 is refused), never write to a session file under
   an omp profile, `~/.omp/agent/sessions`, or `~/.local/share/omp/sessions`, and
   never fall back to a real token when the
   harness variables are missing: fail with a clear message instead. A suite
   that once reached a real daemon delivered its test prompts into a live
   conversation.
2. **Start as many runs as you like, through `e2e/run.sh`.** It counts the suites
   and unit tests of every run on the machine and starts no more than fit. A suite
   wrapped by hand is not counted. One that "passed only alone" is a suite to fix.
3. **Wait for what you want to see** (`e2e/lib/wait.mjs`), never for a guessed time.

Tiers, every suite and its overrides: [e2e/README.md](e2e/README.md). Fixture
session `cwd`s must exist on disk, or omp cannot switch into them. After
changing `src/sessions/watcher.rs`, `src/server/ws.rs` or `src/server/delta.rs`,
run the memory bench ([docs/contributing/benchmarks.md](docs/contributing/benchmarks.md)),
not just unit tests.

## Dependencies: no OpenSSL

No dependency may pull `openssl-sys`, on any target: it breaks the Windows and
musl builds. Web Push (RFC 8291 encryption, RFC 8292 VAPID) is implemented in
`src/server/push.rs` over `p256`/`hkdf`/`aes-gcm`/`ureq` for exactly this reason.
`tokio-tungstenite` uses `rustls-tls-native-roots`, never `native-tls`. `termios` is
a Unix-only dependency. After editing `Cargo.toml`, check:

```sh
cargo tree -i openssl-sys     # "did not match any packages" is the pass
cargo check --target x86_64-pc-windows-gnu --all-targets
```

## Invariants worth knowing before you edit

- **One writer per session file.** omp rewrites a session file wholesale from
  memory, so a second writer destroys history. Route writes through the existing
  ownership decision (`src/authority/guard.rs`, `src/authority/owner.rs`,
  `src/omp/child.rs`, `src/omp/desktop.rs`). When no detection layer can prove
  who owns a file, refuse and explain that the desktop omp needs the bundled
  control extension; never write and hope.
- **Bounded hot path.** The watcher skips reading and parsing when no client is
  listening. `ws.rs` caps each client by frame count and bytes, and a client over
  either cap gets one resync order. `delta.rs` deltas are keyed by `base_seq`; a
  client that fell behind must get a full snapshot. Never add unbounded buffering.
- **State paths.** Legacy `~/.omp/omp-remote.*` state is copied to the new state
  directory, never moved, and migration never overwrites an existing file.
  Configuration precedence: CLI flag, then `OMP_PULSE_*` env (legacy
  `OMP_REMOTE_*` accepted), then `config.toml`, then the default.
- Tests that set environment variables must use `paths::testenv::set_env_owned`
  (a process-wide lock; the guard restores every changed variable when it drops)
  and set every `XDG_*` variable they depend on. To change more under a lock you
  already hold, use `EnvGuard::set`. A raw `std::env::set_var` corrupts other
  tests at random.
- Tests must pass on Linux, macOS and Windows (hosted CI runs all three). Build
  fixture paths by component (`dir.join("a").join("b")`, not `"a/b"`), and
  canonicalize a fixture root when the code under test canonicalizes (macOS
  temp is behind `/var` → `/private/var`; Windows temp is an 8.3 name). A test
  of behaviour that exists on one platform only gets `#[cfg(unix)]` or
  `#[cfg(target_os = "linux")]` with a comment saying why.
- Never hold a mutex or other blocking lock across `.await`. No `unwrap`/`expect`
  outside tests or genuinely infallible local operations.
- Never log tokens, push endpoints or session content.

## Conventions

- Comments explain WHY, and name the bug that motivated the code. Several are
  load-bearing history; do not compress them into restatements.
- `// INVARIANT:` marks a rule the code depends on. Read it before editing nearby.
- `docs/internals/modules.md` is generated: change the module's `//!` header and
  run `scripts/docs/codemap.sh`. `scripts/docs/check-docs.sh` (part of the gate)
  fails when the index drifts, a path or link in a doc does not exist, or a
  checkable claim in `docs/internals/architecture.md` stops being true.
- The GitHub owner/repo appears in many files. Never hand-edit it: run
  `scripts/release/set-repo.sh <owner> [name]`.
- User-facing strings: British/neutral English, no emoji.

## Deciding what to fix

When someone reports that Pulse misbehaved, or asks what to improve, read the
recording before the code: `node scripts/telemetry/report.mjs` ranks what went
wrong on their devices, and `--around <time>` shows the phone's and the daemon's
side of one moment in order. It is opt-in, so it may be empty. A feature that can
fail without anyone noticing should add a row for it. Rows, limits and what must
never be recorded: [docs/internals/telemetry.md](docs/internals/telemetry.md).

## Commands with real side effects

- `omp-pulse push-test` sends real notifications to subscribed devices.
- `scripts/release/release.sh --publish` publishes a public GitHub release.
- Pushing a `v*` tag starts `.github/workflows/release.yml`, which attaches
  daemon archives to that tag's (draft) release.
- Restarting the daemon service ends every turn it hosts.
