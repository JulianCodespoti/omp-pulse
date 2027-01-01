# Documentation

Start with [Getting started](user/getting-started.md) to install Pulse and pair
a phone. Everything else is here, by reader.

## For users

- [Getting started](user/getting-started.md): install Pulse, pair your phone and start your first conversation.
- [Reviewing what an agent builds](user/reviewing.md): open the page your agent is working on, tap what should change, compare before and after, turn a 3D part.
- [Agent knowledge and idle review](user/knowledge.md): on-demand learning, evidence and corrections.
- [Rules for Director and omp](user/rules.md): decide what to remember, where it applies and when to review it.
- [Configuration and operation](user/configuration.md): commands, `config.toml`, environment variables, files, platform support, troubleshooting.
- [Networking](user/networking.md): reaching the daemon from a phone (Tailscale, Cloudflare Tunnel, LAN) and why HTTPS matters.
- [Windows](user/windows.md): setup on Windows and what is degraded there.
- [Phone mode](user/phone-mode.md): running omp and the daemon on an Android phone.
- [Plugins](user/plugins.md): adding small views fed by host commands, the manifest, the script API, review and the security model.
- [Security policy](../SECURITY.md): threat model, credentials and roles, reporting a vulnerability.

## For contributors

- [CONTRIBUTING.md](../CONTRIBUTING.md): setup, the gate, where things live and where new things go.
- [AGENTS.md](../AGENTS.md): the rules for coding agents (and humans).
- [Paired memory trials](contributing/memory-trials.md): compare whole tasks with and without memory.
- [Testing](contributing/testing.md): every kind of test, how it runs, and what the gate runs.
- [Android](contributing/android.md): building the APK on a laptop or a phone, side-by-side installs, runtime pins, bumping omp, adding an ABI.
- [Deploying](contributing/deploying.md): putting a change live on your own daemon, and checks against a deployed daemon.
- [Releasing](contributing/releasing.md): release builds, release identity, licences, forks.
- [Benchmarks](contributing/benchmarks.md): the bench harness, corpus, running each suite.
- [Brand](contributing/brand.md): the name, colours, type and icon, and how to change a token.
- [Design](contributing/design.md): how every screen looks and speaks, and which component does each job.
- [UI review](contributing/ui-review.md): photographing every UI state, the review daemon, README media.

Directory guides:

- [e2e/README.md](../e2e/README.md): end-to-end tiers and every suite.
- [scripts/README.md](../scripts/README.md): every maintainer script.
- [mobile/android/host-tests/README.md](../mobile/android/host-tests/README.md): the Android host-JDK harnesses.
- [extensions/README.md](../extensions/README.md): the two omp extensions the daemon embeds.
- [phone-harness/README.md](../phone-harness/README.md): the phone agent's optional tools (shipped in the APK).
- [web/AGENTS.md](../web/AGENTS.md): web client boundaries and commands.

## Internals

- [Architecture](internals/architecture.md): the problem, the shape, where code lives, the three live paths, boundaries and invariants.
- [Module index](internals/modules.md): one line per Rust module, generated from the `//!` headers by `scripts/docs/codemap.sh`.
- [Session state](internals/session-state.md): the per-session authority record, turns, and the pool of omp children.
- [Delivery](internals/delivery.md): command ledger, receipts, device enrolment, browser and Android outboxes, drafts.
- [Desktop integration](internals/desktop-integration.md): desktop link, desktop control, subagent transcripts and follow-ups, laptop handoff (herdr and Tern).
- [Dialogs and controls](internals/dialogs-and-controls.md): `ask` dialogs, blocked conversations, phone controls.
- [omp administration](internals/omp-admin.md): settings, agents and roles, plugins, skills, jobs and MCP through omp's own CLI; compaction styles, spending caps and other session controls.
- [Web client](internals/web-client.md): read state, session listing, usage meters, workspace tabs, images, offline cache.
- [Live previews](internals/live-preview.md): a dev server's page on the phone, why it has an address of its own, comments on its elements and how it loads fast.
- [I/O bounds](internals/io-bounds.md): file-I/O admission, session-index memos, watcher boundaries, socket queue accounting.
- [Notifications](internals/notifications.md): Web Push and the Android native stream.
- [Updates in place](internals/updates-in-place.md): how a new daemon takes over from the running one with every agent at work.
- [Dictation](internals/dictation.md): local speech-to-text.
- [Voice calls](internals/voice-calls.md): talking with omp, and who ends a call.
- [Performance](internals/performance.md): measured baseline and findings F1 to F13.
- [The recording](internals/telemetry.md): what the opt-in recording holds, what it never holds, and the report that ranks problems from it.
- [Phone mode internals](internals/phone-mode.md): the on-device runtime, install, upgrades and harness wiring.
