# Testing

Every kind of test in the repository: where it lives, how it runs, and how to
add one. The gate, `scripts/ci.sh`, runs all of them; adding a test means adding
a file in the right folder, because every runner discovers its files.

## The gate

`scripts/ci.sh` is the gate, and its header lists the prerequisites. Hosted CI
(`.github/workflows/ci.yml`) runs its default tier on Linux for every push to
main and every pull request, a job for each group of steps: `web-core`,
`web-unit` (four shards), `rust-lint`, `rust-build`, `rust-test` and
`rust-windows`. `--group web` and `--group rust` are the halves they belong to.
Beside them, `--group browser` runs every browser suite in eight shards against a
real omp and a scripted model, and `cargo test` runs on real macOS and Windows,
which the Linux gate can only cross-check (Windows) or not compile (macOS). Each
step prints its duration.

```sh
scripts/ci.sh --quick      # after an edit, about 25 s: the tests that say the most about it
scripts/ci.sh --changed    # before a commit: every check it can reach, browser suites included
scripts/ci.sh --hosted     # all of it on GitHub's machines, for what is committed
scripts/ci.sh              # default tier: no browser, emulator, container or model provider
scripts/ci.sh --group web  # one half of it (or --group rust)
scripts/ci.sh --group browser   # every browser suite; needs omp and Chromium
scripts/ci.sh --full       # also the musl build, the Android JVM tests and every e2e tier
```

The list of steps is `scripts/test/gate.mjs`. Steps run side by side, except those that
wait for a build. A step whose tests give up after a while (`timed`) is run again by itself
if it fails beside others, and that is its result.

A run gets a temporary folder of its own (`scripts/test/scratch.mjs`), which goes when it ends, or
when the next one starts if it was killed. So a test makes its files below `TMPDIR` (`os.tmpdir()`,
`std::env::temp_dir()`), never at `/tmp/...`: on many computers what is left there is memory.

A step says which files it `uses`, and `--changed` believes it: a step that starts to read
another file, also at compile time (`include_str!`), needs it in that list.

### Only what a change can reach: `--quick` and `--changed`

`scripts/ci.sh --changed` leaves out what would only pass again: a step whose files are
the same as when it last passed here, and every web unit test and browser suite that
ran none of the functions that changed. Which functions a test runs is recorded each
time it passes (`scripts/test/record.mjs`, `e2e/lib/coverage.mjs`), not guessed from
names or imports, and what cannot be told counts as used. The first run on a machine
has no records and runs everything.

`--quick` is the same with a limit: no test starts after 15 seconds. Most of the app runs
in every suite that opens a chat, so a line in the composer reaches nearly all of them.
The few that are about the composer go first (`scripts/test/rank.mjs`): those that mention
the names and test ids of the changed functions, and those that run what few others do.
The rest are counted and stay due, so the next `--changed` runs them.

Neither builds releases. Hosted CI does, and runs every test on every pull request,
which is the check on `--changed` itself: a pull request that fails there after
`--changed` passed here has found a hole in the records, and the hole is the bug to fix.

### On GitHub's machines: `--hosted`

`scripts/ci.sh --hosted` pushes the branch, opens a draft pull request if it has none,
and waits for hosted CI: a line for each job as it ends, and the output of those that
fail. It exits like a local run, after four to five minutes. Use it in a new worktree,
which has no records and so has everything to run, and when this computer is busy: tests
share its cores with every other run on it, and those that measure time fail for that. It refuses
uncommitted changes, which GitHub would not see, and a branch that conflicts with
`main`, for which GitHub starts no checks. The code goes public with the push.

A browser shard takes the daemon from GitHub's cache when its sources have been built
before, so a pull request that leaves the daemon alone does not wait for a Rust build.

| Step (as `scripts/ci.sh` prints it) | Runs | Tier |
|---|---|---|
| web client (public/app) | the embedded client build if `public/app` is missing (`npm ci` in `web/` came first, if it was needed) | default |
| docs match the code | `scripts/docs/check-docs.sh` | default |
| web typecheck | `npm --prefix web run typecheck` | default |
| web unit tests | `web/test/run.mjs`: every `web/test/**/*.test.mjs`, as many at a time as there are cores and memory | default |
| extension and tooling tests | `node --test "extensions/test/*.test.mjs" "scripts/**/*.test.mjs"` | default |
| deploy scripts | `scripts/deploy/pulse-restart.test.sh` and `scripts/deploy/deploy-parts.test.sh` | default |
| Android host-JVM tests | every `mobile/android/host-tests/*/run.py` | default |
| phone harness tests | `python3 -m unittest discover -s phone-harness/tests` | default |
| e2e helper tests | `python3 -m unittest discover -s e2e/daemon -p 'test_*.py'` | default |
| cargo fmt --check | | default |
| cargo clippy -D warnings | `cargo clippy --locked --release --all-targets -- -D warnings` | default |
| cargo clippy, no embedded client | `cargo clippy --locked --all-targets --no-default-features -- -D warnings`: what a deploy to your own daemon builds | default |
| cargo build --release | `cargo build --locked --release` | default |
| daemon | `scripts/release/build-part.sh daemon`: the daemon that the suites run | default |
| cargo test | `cargo test --locked --profile live --no-default-features`, which rebuilds in seconds | default |
| windows cross-check | `cargo check --locked --target x86_64-pc-windows-gnu --all-targets --no-default-features` with `-Dwarnings` | default |
| windows zero warnings | `cargo build --locked --release --target x86_64-pc-windows-gnu` with `-Dwarnings` | default |
| e2e: daemon | `e2e/run.sh daemon` | default |
| fresh-machine acceptance | `bash e2e/fresh-install.sh` | default |
| musl static build | `cargo build --release --locked --target x86_64-unknown-linux-musl` in Docker | `--full` |
| Android unit tests | `npx cap sync android`, `scripts/android/build-runtime.sh`, then `./gradlew testDebugUnitTest` | `--full` |
| e2e: browser | `e2e/run.sh browser` | `--quick`, `--changed`, `--group browser` (every pull request) and `--full` |
| e2e: omp / android | `e2e/run.sh omp`, `android` | `--full` |

Paste its final summary (`N passed, M failed`) into the pull request.

## Rust: unit and integration tests

- **Where:** a single-file module keeps its unit tests inline in
  `#[cfg(test)] mod tests`; a module with a directory keeps them in
  `<module>/tests.rs`, with larger topic suites in `<module>/tests/<topic>.rs`
  declared from it. Integration tests against the public API are in `tests/`.
- **Run:** `cargo test --profile live --no-default-features`: optimised, needs no web
  client, and a changed line costs seconds to rebuild. Hermetic and offline.
- **Rules:** a test that sets environment variables must use
  `paths::testenv::set_env_owned` (a process-wide lock; the guard restores every
  changed variable when it drops) and set every `XDG_*` variable it depends on.
  To change more under a lock you already hold, use `EnvGuard::set`; a raw
  `std::env::set_var` corrupts other tests at random. Use
  `paths::testenv::scratch()` for temporary directories.
- **Portability:** hosted CI runs these tests on Linux, macOS and Windows. Join
  fixture paths by component, never with `/` in one string; canonicalize a
  fixture root when the code under test canonicalizes; gate a test of
  single-platform behaviour with `#[cfg(unix)]` or `#[cfg(target_os = "linux")]`
  and say why in a comment.
- **Add one:** in the module's tests (inline or `<module>/tests.rs`, as above), or
  a new file in `tests/` for behaviour visible only through the crate's public API.

## Web client unit tests

- **Where:** `web/test/<name>.test.mjs`, with shared helpers in
  `web/test/support/` and JSON fixtures in `web/test/fixtures/`.
- **Run:** `npm test` in `web/`, `npm test -- composer` for the files with that in
  their name, `npm test -- --changed` for those that ran something which has changed.
  Each file is a process of its own (`test/run.mjs`). No daemon, browser or model.
- **How they load `web/src`:** pure modules are imported directly as `.ts`
  files; Node strips the types itself, so no build step is involved. Tests that
  need React render through `web/test/support/react-dom.mjs`, which bundles a
  fixture with rolldown (resolving `@` to `web/src`) and mounts it in jsdom: real
  React state, effects and events on a synthetic DOM, with no layout.
  With `{ standstill: true }` time in that window moves only with `clock.pass(ms)`
  (`web/test/support/virtual-clock.mjs`): waiting for a 5 s undo to run out takes no
  time, and nothing happens that the test did not wait for. Use it in a new test.
  VM fixtures that need non-erasable TypeScript syntax, such as parameter
  properties, use Vite's `transformWithOxc`; Node 26's
  `stripTypeScriptTypes` supports stripping only, not transform mode.
- **Includes** the focused stability regressions that need no daemon, for
  example `controller-races`, `outbox-deadline`, `request-deadlines`,
  `outbox-hydration-race` and `session-pagination`.
- **Add one:** a new `web/test/<name>.test.mjs`; `npm test` picks it up.

`npm run typecheck` (`tsc --noEmit`) is a separate gate step.

`transcript-replay.test.mjs` replays whole conversations through the shipped controller and store while a simulated link delays, drops, repeats and reorders what omp said. Each seed is one schedule. In it people send commands and take messages back, agents crash, the daemon is started again, and the app opens on a saved copy. A normal run covers a good link, a phone that was away while omp wrote hundreds of lines, and one short schedule for every way the chat has broken before. After changing how the transcript is put together, search further from `web/`:

```bash
PULSE_REPLAY_SEEDS=20000 PULSE_REPLAY_FROM=1 node --test test/transcript-replay.test.mjs
```

`chat-switching.test.mjs` opens three chats one after another faster than they answer, and asks that the last one shows its own rows within three seconds of a good link. The same two variables choose its seeds.

It stops at the first failure and prints the seed with the shortest schedule that still breaks. Fix the cause, then add that schedule to `web/test/fixtures/replay-schedules.json`.

## Extension and tooling tests

- **Where:** `extensions/test/*.test.mjs` (the two omp extensions; see
  [extensions/README.md](../../extensions/README.md)) and any
  `scripts/**/*.test.mjs` (today `scripts/ui/review-daemon.test.mjs`).
- **Run:** `node --test "extensions/test/*.test.mjs" "scripts/**/*.test.mjs"`.
- **Add one:** a `*.test.mjs` in either place.

## Deploy-script test

`scripts/deploy/pulse-restart.test.sh` checks which service is found, and that its
binary and the running daemon change together or not at all, against a scripted
daemon.
`scripts/deploy/deploy-parts.test.sh` runs `pulse-deploy.sh` on a small source tree
and checks which parts it builds, puts live, rolls back and keeps. Extend them when
you change `scripts/deploy/`.

## Android host-JDK harnesses

- **Where:** `mobile/android/host-tests/<name>/run.py`, one folder per harness.
- **What:** they extract production Java from the app, compile it with the host
  JDK against small fakes of the Android classes, and run it. No Android SDK,
  Gradle or device.
- **Run:** `python3 mobile/android/host-tests/<name>/run.py`.
- **Add one:** a new folder with a `run.py`; the gate runs every one.

Why they live outside Gradle's unit-test source set, and each harness's scope, is in
[mobile/android/host-tests/README.md](../../mobile/android/host-tests/README.md).

## Android JVM tests (Gradle)

- **Where:** `mobile/android/app/src/test/java/`.
- **Run:** `./gradlew testDebugUnitTest` in `mobile/android`, after the Capacitor
  sync and the phone-mode runtime build; `scripts/ci.sh --full` does all three.
  Needs JDK 21 and the Android SDK.
- **Add one:** a JUnit class under that tree.

Details are in [docs/contributing/android.md](android.md#jvm-tests).

## Phone-harness tests

- **Where:** `phone-harness/tests/test_*.py`.
- **Run:** `python3 -m unittest discover -s phone-harness/tests`.
- **Add one:** a `test_*.py` file there.

## End-to-end suites

Real daemon and real `omp` children (about 280 MiB each), answered by a scripted
local model. Grouped in tiers by what they need: `e2e/daemon/` (default gate),
`e2e/browser/` (`--changed` and every pull request), `e2e/omp/` and `e2e/android/` (`--full`). Run with
`e2e/run.sh <tier|suite>`. [e2e/README.md](../../e2e/README.md) lists every
suite, the isolation the harness provides, the overrides and how to add one. The
Tern handoff suite, `e2e/omp/verify-tern-handoff.mjs`, covers opening a
conversation in a Tern tab and closing an idle desktop owner over the desktop
link.

Three rules, all learned the hard way:

1. **Only through the harness** (`e2e/run.sh` or `e2e/with-test-daemon.sh`).
   Never point a suite at a daemon you did not start.
2. **Never port 7682 or a live session file.** Use the harness root, not the
   real omp profile or an older store under `~/.local/share/omp/sessions`.
3. **As many as `e2e/run.sh` starts.** It counts the suites and unit tests of every
   run on the machine, so several people or agents can test at once.

## Other checks outside the gate

- [Upstream omp compatibility](../../.github/workflows/omp-compat.yml) checks
  older ask formats, the Android-pinned omp release and the current upstream
  release using isolated phone and desktop sessions.
- Benchmarks: [docs/contributing/benchmarks.md](benchmarks.md).
- UI state capture and review: [docs/contributing/ui-review.md](ui-review.md).
- Checks against a deployed daemon: [docs/contributing/deploying.md](deploying.md#checks-against-a-deployed-daemon).
