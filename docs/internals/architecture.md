# Architecture

What the daemon is, where its boundaries are, and which invariants hold. This page
is the entry point; the [topic pages](#topic-pages) carry the detail.
[modules.md](modules.md) is the generated per-module index and
[performance.md](performance.md) holds the measurements. Code is named by file and
symbol, never by line number: line numbers rot, symbol search does not.

## The problem being solved

`omp` is a terminal coding agent that keeps each conversation in an append-only JSONL
session file. This daemon lets a phone read those conversations live and send prompts
into them, without the desktop giving up ownership. Everything hard about it follows
from two facts:

1. **omp rewrites a session file wholesale from memory.** Two writers therefore
   destroy history. This is why ownership detection exists at all, and why the daemon
   refuses rather than guesses.
2. **A file append is not an event stream.** Tailing a file gives coarse, committed
   content; token-level streaming only exists inside the process that is generating
   it. Hence three live paths: two token-level producers and one file tail,
   described below.

## Shape

One process. `src/bin/omp-pulse/main.rs` builds every module, then runs exactly one
router task that serializes events onto the client hub. Requests arrive over
HTTP/WebSocket (`src/server/http.rs`), content arrives from three sources, and
everything converges on the hub in `src/server/ws.rs`. Paths in the diagram are
relative to `src/`.

```
phone ──HTTP/WS──> server/http.rs ──> server/ws.rs (hub) ──> phone
                        │                ▲  ▲  ▲
                        │                │  │  └───── omp/desktop.rs (desktop link, token level)
                        │                │  └──────── omp/child.rs   (phone-driven, token level)
                        └───────────────>│  sessions/watcher.rs      (file tail, coarse)
              server/delta.rs (wire encoding)   authority/activity.rs (what runs now)
```

## Where the code lives

The library (`src/lib.rs`) has one module per subsystem directory, plus a few
crate-wide modules at the top level. A large module is a parent file plus a
directory of parts named for what they hold: the parent keeps the module's
header, its public types and API, and the parts hold the implementation
(`http.rs` is the router; `http/prompt.rs`, `http/files.rs` and `http/socket.rs`
are handlers). Every file starts with a `//!` header stating its job;
[modules.md](modules.md) lists them all.

- **`src/server/`: what the phone talks to.** `http.rs` builds the router and its
  `http/` parts hold the handlers by area (auth and pairing, history, prompt,
  control, files, sockets, receipts, rpc, search, notifications, status); `ws.rs`
  is the bounded per-client fan-out hub and `delta.rs` its streaming-text
  encoding; `assets.rs` serves the web app, compiled in or published on disk;
  `device_auth.rs` enrols devices; `push.rs` (with `push/` for turn bookkeeping, alerts and the RFC 8291
  Web Push code) builds notifications for Web Push and the Android stream;
  `asr.rs` and its `asr-server.py` sidecar do dictation; `git_changes.rs` backs
  the Changes tab; `preview.rs` (and `preview/`) is a second listener that carries a
  dev server on this computer to the phone.
- **`src/omp/`: driving omp processes.** `child.rs` (and `child/`) is the pool of
  `omp --mode rpc-ui` children the daemon spawns, including the helper extension
  they load; `desktop.rs` (and `desktop/`) is the desktop link every desktop omp's
  extension dials: its events, subagent rosters and open dialogs in, phone requests,
  subagent reads/follow-ups and dialog answers out; `ui_dialog.rs` builds dialog
  replies; `autotitle.rs` names new sessions; `ansi.rs` strips terminal escapes.
- **`src/sessions/`: omp's session files on disk.** `jsonl.rs` is the only parser
  (with `jsonl/usage.rs` for cost and context tallies); `watcher.rs` tails files as
  they grow; `index.rs` (and `index/`) is the listing index and its memos;
  `branch.rs` forks a session; `model_usage.rs` reads omp's model-usage index.
- **`src/authority/`: who may write each session and what it is doing.** `guard.rs`
  and `owner.rs` detect ownership; `session_state.rs` is the canonical per-session
  record; `activity.rs` tracks what runs now; `command_ledger.rs` and
  `receipt_proof.rs` keep durable delivery receipts; `interrupted.rs` records turns
  cut off by an exit or restart.
- **`src/terminal/`: launching conversations on the laptop.** `handoff.rs` opens a
  conversation in a herdr or Tern (`handoff/tern.rs`) tab under a common `Launcher`
  trait and closes an idle one through its desktop link; `herdr_startup.rs` starts
  herdr safely.
- **`src/plugins/`: sandboxed user plugins.** `manifest.rs` parses and hashes
  `pulse-plugin.toml`; `registry.rs` discovers plugins and stores approval decisions;
  `sources.rs` and `actions.rs` run declared host commands with concurrency limits;
  `skill.rs` installs the `/pulse-plugin` skill.
- **Top level:** `cli.rs` (the command line), `types.rs` (configuration and the
  shared vocabulary), `paths.rs`, `metrics.rs`, `service.rs` (login service
  install), `swap.rs` (changing to another build in place) and `doctor.rs` (self-test).
- **`src/bin/omp-pulse/`: the binary.** `main.rs` dispatches the CLI, wires
  `serve` and runs the router task; `native_publish.rs` is the synchronous Android
  archive publisher.

Outside `src/`: `web/` is the React client a release binary embeds, `mobile/` the Android
app, `extensions/` the two omp extensions the daemon ships, and `phone-harness/` the
phone agent's tooling seed.

## The live paths, and why there are three

- **Desktop link** (`src/omp/desktop.rs`): the desktop omp runs the bundled
  `extensions/omp-pulse-control.ts`, which dials the daemon over one loopback
  WebSocket, streams agent events (assistant `message_update`s compressed to source
  deltas, gated on whether any phone watches the conversation) and open dialogs,
  and takes phone prompts, settings, subagent reads/follow-ups and dialog answers
  back over the same socket, keeping the desktop omp the only writer.
- **Phone-driven** (`src/omp/child.rs`): the phone prompts a session the desktop is
  not holding. The daemon spawns `omp --mode rpc-ui` as a child, and that child's
  event stream is authoritative: token-level, ordered, complete. The pool is capped
  and never stops a busy child to make room.
- **File tail** (`src/sessions/watcher.rs`): no live producer (or a foreign desktop
  omp running without the extension). The session file is the only truth, read
  incrementally and paged over HTTP.

The desktop link and laptop handoff are described in
[desktop-integration.md](desktop-integration.md); the child pool, its admission and
reaping in [session-state.md](session-state.md#the-child-pool).

**INVARIANT: the file tail is always forwarded, also while a child is streaming.** Two
narrower rules were tried, and each lost rows that reach the phone only through the file,
such as the user's own prompt. The phone knows a saved line it has already heard live
(`handle_watch_event` in `main.rs`).

## Boundaries (stated as absences, because that is what is load-bearing)

- Nothing except the `child` module (`src/omp/child.rs` and `src/omp/child/`)
  spawns an omp process that writes a session: it owns the only `--mode rpc-ui`
  spawn (`ChildManager`'s `spawn`, in `child/spawn.rs`). The other omp
  invocations write no session file: version probes (the drift check in `main.rs`,
  `doctor.rs`) and the one-shot `omp -p --no-session` title request in
  `autotitle.rs`. The laptop handoff spawns no omp itself: it asks herdr or Tern to
  start the user's TUI, after our child has exited.
- Nothing at all writes a session JSONL file, but for the first line of a new one.
  `/api/new` only names a chat, so a phone can hold a path that has no file yet. The
  header is written just before its first agent opens it
  ([session-state.md](session-state.md#new-chats)).
- Nothing except the `http` module (`src/server/http.rs` and its parts) speaks
  HTTP, and nothing except `src/server/ws.rs` holds a client socket. A module that
  wants to reach a phone publishes an event.
- Nothing except `src/server/delta.rs` knows the client delta format; nothing except
  the `jsonl` module (`src/sessions/jsonl.rs` and its parts) parses a session file.
- `src/types.rs` is the shared vocabulary. It imports `std`, `serde` and
  `crate::paths` (for `Paths`), and names one more crate type by path:
  `authority::session_state::SourceStamp`, the producer stamp a `ChildEvent`
  carries. Nothing else in the crate; every other module may depend on it.
- There is no OpenSSL in the dependency tree, on any target, deliberately (see
  the dependency rules in `AGENTS.md`). Web Push encryption and VAPID signing are
  implemented in `src/server/push.rs` for that reason.
- There is no runtime read of the web app outside `src/server/assets.rs`. A release has
  it compiled in; one published for exactly this daemon under `<state_dir>/client/`
  goes before it (`assets/published.rs`), and `--public-dir` before both, for
  development only. What is published is listed once per change, never per request.
- Process-wide mutable state is NOT absent: there are 137 statics across 31 modules
  (counted over every file of a module, tests included), and pretending otherwise
  would mislead. They fall into six categories, and a new one should fit an existing
  category or justify itself:
  1. **Caches keyed by content, path or file identity.** `index.rs` (the listing
     index, the lock that coalesces cold scans, and the snippet, metadata, model,
     activity, pending-approval and per-file usage memos behind the cost and context meters),
     `jsonl.rs` (the session tree keyed by path+len+mtime, so scrolling a 44 MB
     file back does not re-parse it: measured 105 ms cold against 17 µs cached, and
     a header memo), `assets.rs` (the embedded client, and what is served now),
     `child.rs` (command catalogues keyed by cwd, mirrored on disk, plus the
     per-key gate that makes concurrent misses share one fetch),
     `child/extension.rs` (the content-hashed extension file name), `omp/admin`
     (omp's bundled agent definitions, unpacked once per omp binary), and
     `plugins/sources.rs` (the latest reading of
     each declared plugin source, keyed by plugin id, plugin hash and source id, so
     one command run serves every device for its interval).
  2. **Short-lived dedup, debounce and per-turn holding maps.** `http.rs` (recent
     `/api/new` calls, owner verdicts, the per-chat gates that keep a held send
     ahead of later ones), `autotitle.rs` (sessions with a title request in flight),
     `push/progress.rs` (when each running turn's notification was last sent),
     `push/show.rs` (the requests that wait for a phone to say it shows a chat),
     `handoff.rs` (the sessions mid-move), `http/control.rs` (sessions whose
     slash-command compaction is still waiting for omp's completion signal) and
     `http/bootstrap.rs` (the ETag each warmed cache last announced, so a reload
     that changed nothing sends no `invalidate`).
  3. **Process-lifetime registries.** `desktop.rs` (the pid→session link registry
     with each link's notices, open dialogs, subagent roster and watch state, plus
     the wake that lets a request wait out an owner's reconnect: the truth the
     linked desktops report about themselves), `activity.rs` (the live activity map
     with its hub, authority handle and notification wake: one small entry per
     working session, removed at turn end; and the last eight times the computer
     slept while chats were at work), `index.rs` (the listing socket hub,
     refresh notification and discovery flag), `interrupted.rs` (the in-flight turn
     journal), `director/jobs.rs` (wakes for job changes and live checkpoints,
     and whether any job wants checkpoints; the jobs are on disk) and `ui_dialog.rs` (a phone's typed `ask` answers held until its last
     question, and how many questions of each session's current `ask` the phone has
     answered: the only record of which question the owner is on until omp writes
     the result).
  4. **Locks and gates that make a multi-step operation atomic.** `http` (the
     lock in `http/socket.rs` that makes a socket's attach and the last socket's
     detach-and-unwatch one step, and the one in `http/dialog.rs` that keeps a
     question's position check and its delivery together), `http/files/file_io.rs`
     (the two-slot admission gate for blocking file work, see
     [io-bounds.md](io-bounds.md)), `handoff.rs` (the lock that serializes moves so
     two taps cannot both take a workspace's last tab), `http/providers.rs` (the
     one `omp login` allowed at a time, machine-wide, since omp's credential store
     is per user), `omp/admin` (a bound of three concurrent omp CLI processes, one
     unpack and one plugin write at a time, and a write gate per editable setting so
     two phones cannot interleave a read-merge-write of a record),
     `plugins/registry.rs` (the lock that makes a plugin decision's read-modify-write
     of `plugins.json` one step), `director_jobs.rs` (the same for `jobs.json`),
     `plugins/sources.rs` (the daemon-wide limit on
     plugin source and action commands running at once), `plugins/actions.rs` (the
     plugins with a host action running, so one plugin runs one action at a time),
     and the test-only environment lock in `paths.rs`.
  5. **Diagnostics and compiled regexes.** `metrics.rs`, `telemetry.rs` (whether
     recording is on, the queue to its writer and the rows that queue refused),
     `jsonl/ask_form.rs`, `director_jobs/look.rs`, `director_brief.rs`, and the boot timestamp in `index.rs`.
  6. **Unique identities.** The provider sign-in generation in `http/providers.rs`
     (so a poll never reads a newer sign-in as its own); counters for temporary-file
     names (`herdr_startup.rs`, `child/spawn.rs`, `child/extension.rs`,
     `http/export.rs`, `http/files/file_write.rs`), producer generations and binding
     epochs (`desktop.rs`), RPC request IDs (`desktop/rpc.rs`) and test fixtures
     (including the scratch-folder counter in `plugins/testkit.rs`).

## Back-pressure, which is where the subtlety lives

A phone on cellular is slow; a session file can grow by megabytes in a second.
`src/server/ws.rs` gives each client a bounded queue with **two** ceilings, frame
count and total bytes, because count alone is not a memory bound when one frame can
be megabytes. Past either ceiling everything pending is replaced by exactly one resync
order and nothing more is kept; the client then refetches history over HTTP, which is
paged and compressed. Deltas are keyed by `base_seq`, so a client that fell behind gets
a full snapshot, never a delta it cannot apply.

Three refinements were forced by measurement, not design:

- A resync frame is tiny, so it always fits the socket, so the queue reopened
  immediately and oscillated 123 times under a storm. A socket takes frames long after
  its phone has stopped reading them, so the order now waits until the client has
  answered a WebSocket ping, which every browser does by itself once it has read what
  came before. All that is dropped until then is covered by that one order.
- The watcher skips the read *and the parse* when no client can receive it: no
  client with queue headroom, or only hidden ones (a locked phone keeps its socket
  open). A 150 MiB append with no audience cost 320 MiB of RSS before that gate and
  0 after. With no audience at all the watcher's 250 ms tick parks.
- A hidden page is not sent the reply as it grows, and is brought up to date when it
  reports visible: the lines the watcher skipped, as ordinary `entries` frames, then
  the reply being written in a `live` frame. What only the socket tells (a command's
  output, a dialog's answer) still goes out at once. Only when some of that was lost,
  or the skipped lines are too many, is it ordered to refetch, once.

The measurements and the full mechanism are in [performance.md](performance.md).

## Ownership, and honesty about it

`src/authority/guard.rs` and `src/authority/owner.rs` answer one question: does
another process own this session? Three layers, each with a stated blind spot: a
sidecar file (works everywhere, including Windows, and is the only layer that sees a
TUI which never wrote), process arguments via `sysinfo` (cross-platform), and open
file handles (`/proc` on Linux, `libproc` on macOS, nothing on Windows).
`src/doctor.rs` reports which layers are live on this platform instead of implying
protection that is absent.

**INVARIANT: our own RPC children are never treated as foreign owners**, and when no
layer can prove ownership the daemon refuses to spawn a writer.

## Platform gating

`src/authority/guard.rs` compiles its open-file inspection per OS (`/proc` on Linux,
`libproc` on macOS, absent on Windows); `src/service.rs` generates the login-service
definition for systemd, launchd or Task Scheduler; `src/bin/omp-pulse/native_publish.rs`
compiles its `renameat2` publisher on Linux and returns an explicit unsupported
error elsewhere. The cross-check catches platform drift across all of them.

## What is deliberately not done

- No compression of small WebSocket frames. Deltas made streaming frames 100–200 B,
  where per-frame deflate measured only 0.34×, and a shared-dictionary scheme would
  need a WASM decoder on the phone. Frames of at least `ws_deflate_min` bytes
  (default 4096, `OMP_PULSE_WS_DEFLATE_MIN`) go as raw-DEFLATE binary to clients
  that advertise `defl`; the on-phone daemon's own loopback WebView gets none (see
  F3 in [performance.md](performance.md)).
- No session multiplexing over one child: `switch_session` accumulates RSS
  (291–582 MiB over five switches), so a warm child is retargeted only when the pool
  is full, and recycled past `child_rss_mb`.

## Topic pages

- [session-state.md](session-state.md): the per-session authority record, turns
  (stop, interrupted, mid-turn delivery) and the daemon's pool of omp children.
- [delivery.md](delivery.md): command ledger, receipts and receipt binding, device
  enrolment, browser and Android outboxes, drafts and migration.
- [desktop-integration.md](desktop-integration.md): desktop link, desktop control,
  subagent transcripts and follow-ups, and laptop handoff (herdr and Tern).
- [dialogs-and-controls.md](dialogs-and-controls.md): `ask` dialogs on both
  transports, finding blocked conversations, and the phone controls (plan mode,
  Go here, labels, `!!`).
- [web-client.md](web-client.md): web client internals: read state, session status,
  listing, usage meters, workspace tabs, images, file saves, offline cache, HTTPS.
- [live-preview.md](live-preview.md): a dev server's page on the phone: its own origin,
  the pass that opens it, comments on its elements and how it loads fast.
- [io-bounds.md](io-bounds.md): daemon I/O and memory bounds: file-I/O admission,
  session-index memos, watcher boundaries, socket queue accounting.
- [notifications.md](notifications.md): Web Push and the Android native stream: one
  payload, two transports.
- [updates-in-place.md](updates-in-place.md): how a new build takes over from the
  running daemon with every agent at work.
- [dictation.md](dictation.md): local speech-to-text.
- [voice-calls.md](voice-calls.md): voice calls over WebRTC, and who ends them.
- [phone-mode.md](phone-mode.md): the phone-mode runtime (proot, Alpine guest,
  install and upgrades, phone harness wiring).
- [performance.md](performance.md): measured baseline and findings F1–F13.
