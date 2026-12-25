# Performance: baseline and findings

This page holds the daemon's measured baseline, what shipped against it, and the
ranked findings F1–F13 with their status. Code comments cite the F-numbers, so they
are stable. The architecture they shaped is in [architecture.md](architecture.md);
how to run the benchmarks is in [benchmarks.md](../contributing/benchmarks.md).

The baseline was measured 2026-08-12 on a development laptop (Intel Core Ultra 9
285H, 30 GB RAM, NVMe), binary `target/release/omp-pulse`, against an **isolated**
daemon with a synthetic corpus of 3365 sessions (largest 44 MiB, one 11 MiB). Every
number below is reproducible with the commands in
[benchmarks.md](../contributing/benchmarks.md#running). The sections under
[Later measurements](#later-measurements) state their own scope.

Nothing here ran against a real daemon or real sessions: a benchmark that can reach
a real conversation is a benchmark that can damage one.

## Baseline

### Latency (p50 unless noted, ≥5 samples, warmup discarded)

| path | cost | note |
|---|---|---|
| `/api/sessions` cold (cache expired) | **134.2 ms** | 3365 files; 71.2 ms is the syscall floor, 63.1 ms is ours (18.7 µs/file) |
| `/api/sessions` cached (within 3 s TTL) | **43.5 ms** | still stats + serializes the page. The 1.87 MiB in this row is the pre-paging whole listing; `MAX_PAGE_SIZE` is 50 rows, measured at 74,256 B identity / 12,395 B gzip-9 for 50 rows on a 3.3 GB store (2026-11-05) |
| `/proc` owner sweep, per refresh | 7.5 ms | 815 pids, 456 fd links |
| `/api/history` page 1, small session | 0.60 ms | |
| `/api/history` page 1, 11 MiB session | 5.07 ms | whole file read per page |
| `/api/history` page 1, 44 MiB session | **36.4 ms** | whole file read per page, 70 KiB returned |
| `/api/history`, 2 MiB single line | 13.9 ms | backward window grows to the whole file |
| `/api/open` handler, cold / warm | 0.96 ms / 0.53 ms | boot is async behind it |
| child boot (omp's own) | **2719 ms** | daemon's `child_boot_ms`; ~1.3 s on a warm page cache |
| `/api/rpc get_state` warm / cold | 15.5 ms / 2449 ms | |
| WS attach | 14.7 ms | |

Concurrency: `/api/sessions` saturates at **~295 req/s** with p95 rising 8.8× from
C=1 to C=64 (sub-linear, not pathological); `/api/history` holds ~4.8k req/s.

### Wire (per streaming turn, one client)

| reply size | wire bytes | frames | amplification | savable |
|---|---|---|---|---|
| 821 B | 32.4 KB | 23 | **39.5×** | 97.5% |
| 4032 B | **305.7 KB** | 50 | **75.8×** | 98.7% |

Fan-out is exactly linear (`linearity 1.0`): each extra client pays the whole
stream again. Idle cost per attached phone: **185 KB/h** (28 B heartbeats are
negligible; the client's 60 s tail poll dominates), rising to **2.17 MB/h** when
the WebSocket is down and the client falls back to 5 s polling.

Compression left on the table (gzip-6, measured on real payloads):

| payload | ratio | saved |
|---|---|---|
| `/api/sessions` listing (1.96 MB) | 0.128× | 1.71 MB |
| `/api/history` page, 44 MiB session | 0.0151× | 69.5 KB |
| `index.html` (279 KB, the legacy single-file client) | 0.242× | 211 KB |
| one 600-word turn's frames (306 KB) | 0.024× | 298 KB |

### Memory

| item | value |
|---|---|
| daemon at boot | 12.4 MiB |
| after listing 3365 sessions | 23.2 MiB (+10.8) |
| after open + stream | 47.2 MiB (+24.0) |
| per extra WS client on one session | ~0.15 MiB |
| per watched session (daemon side) | 0.155 MiB |
| **per omp RPC child** | **281 MiB p50, 305 MiB p95, 493 MiB peak at boot** |
| 8 MiB unterminated line held in `partial` | **0.0 MiB** (disproven as a concern) |

The daemon itself is lean. **All meaningful memory is children, and at the time of
the baseline their count was not actually bounded**: see F1.

## After: what shipped, and what it measures

Same harness, same corpus, same box. Every row was re-measured after the change;
the A/B row comes from `bench/protocol-ab.py`, which attaches a legacy client and
an optimised client to the SAME streaming turn, so the difference cannot be an
artifact of reply length.

| measurement | before | after | factor |
|---|---|---|---|
| streaming turn, 4 KB reply (one client) | 244,174 B | **25,290 B** | **9.7x** |
| turn amplification vs final text | 57.8x | **6.0x** | 9.6x |
| text delivered (equivalence check) | 4228 chars | 4228 chars | identical |
| `/api/sessions` cold p50 | 134.2 ms | **1.5 ms** | 87x |
| `/api/sessions` cached p50 | 43.5 ms | **0.74 ms** | 58x |
| `/api/sessions` revalidated (`If-None-Match`) | one page (74 KB identity, 12 KB gzip) | **300 B (304)** | — |
| `/api/sessions` gzip (live daemon, per 50-row page) | 74,256 B | **12,395 B** | 6.0x |
| `/api/history` page 1, 44 MiB session | 36.4 ms | **0.59 ms** | 62x |
| `/api/history` page 1, 11 MiB session | 5.07 ms | **0.49 ms** | 10x |
| `/api/sessions` throughput (C=1) | 32 req/s | **2642 req/s** | 82x |
| `/api/sessions` p95 at C=8 | 49.1 ms | **6.1 ms** | 8x |
| children after 12 simultaneous opens at cap 3 | 12 (3464 MB) | **3 (891 MB)** | cap holds |
| 150 MiB appended, no consumer | +320 MB RSS | **+0 MB** | bounded |
| soak slope (120 s, 265 churn cycles) | +1252 KiB/min | **+47 KiB/min** | 26x |
| daemon RSS, browsing a conversation | 281 MiB (child) | **~14 MiB** | no child |

Gate results on that build (historical, 2026-08; the gate has grown since): 105
unit tests, smoke 32/32, browser E2E 40/40, doctor 10/10.

### The mechanisms

**Conflation with per-chain delta resolution** (`src/server/ws.rs`, `src/server/delta.rs`).
Per-client queues are bounded last-value caches: a newer supersedable frame
replaces a pending one in place. Every frame carries a canonical full `text` plus
an optional `delta` tagged with the `base_seq` it continues; a client receives the
delta only when its position in THAT chain is exactly `base_seq`. So fast clients
get increments, and a client that fell behind, just attached, or had frames
collapsed automatically gets a snapshot: the form it actually needs. Correctness
is structural: full text is always valid, so every fallback is safe.

**Deltas are suffix replacements, not appends.** omp normalises a block's tail
when it finalises, so the text stops prefix-extending near the end; append-only
diffing gave up on 5 of 33 updates (~12 KB per turn). Diffing on the common prefix
turns those into "keep k units, append the rest". `k` counts UTF-16 code units
because the consumer is `String.prototype.slice` in a browser: a byte offset or a
scalar count would split an emoji.

**A delta may only describe a message whose blocks have not changed.** The delta
base is the concatenated visible text, so a delta cannot say that a block
appeared. While a model thought, the phone held the thought from the chain's
first frame (often a few words) and read `g` only as a byte count; text then
landed after that stale thought, and tool calls appeared only at `message_end`,
so the live tail did not match what the agent was doing. The encoder now keeps
each message's block sequence (text and thinking blocks that are still empty are
left out, as the phone leaves them out; a tool call counts by type and id, its
streaming arguments do not). An update with the same sequence ships a delta
that also carries the thinking text as `th` (the same `k`/`a` edit); an update
that changes the sequence ships the full frame, which re-bases the chain
(`delta_skip_structure`). A message has a handful of blocks, so this costs a few
full frames per message against one per token.

**An update chain never crosses a message boundary.** A collapsing frame takes
the older frame's queue slot, ahead of everything queued since. A message with
neither `responseId` nor `id` shares the `live` chain with the next one, so on a
backed-up phone the next message's first update was delivered before the
previous message's `message_end`. The collapse key carries a count of
`message_start`/`message_end` events, so a chain stays inside one message.

**Admission control for children** (`src/omp/child.rs`). In-flight spawns count
against the cap through a `Drop` guard, eviction loops, and a 5 s minimum lifetime
stops a burst from cannibalising boots its siblings just paid for. At a saturated
cap the daemon prefers RETARGETING a warm child (`switch_session`: 59 ms empty,
151 ms at 11 MiB, 444 ms at 44 MiB) over kill-and-respawn (2249 ms + 281 MiB), and
refuses rather than exceeding the cap. Idle children are reaped after 15 min and
recycled past 700 MiB RSS, because `switch_session` accumulates (291 to 582 MiB
over five switches) and never gives it back. The pool's current rules (busy
children are never evicted, a full pool holds sends) are in
[session-state.md](session-state.md#the-child-pool).

**Intent-based pre-warm.** Attaching a socket no longer spawns a child; the phone
calls `POST /api/prewarm` on composer focus, and while Director's newest unsent draft
is on screen, where a 1.3-2.7 s boot hides inside the time it takes to write or read.
Browsing a conversation costs ~14 MiB instead of 281 MiB.

**Session index with stale-while-revalidate + ETag** (`src/sessions/index.rs`). One scan
feeds every query; payloads are cached as `Arc<str>` with a content-addressed
ETag; a poll never blocks on a refresh. With `If-None-Match` an unchanged page is a
304 with no body. A phone that holds a page is sent the rows that change over
`/ws/sessions` ([web client](web-client.md#one-listing-for-the-whole-app)). While the
discovery watch is armed and such a client is attached, every file and child change
already starts a refresh, so the one for what has no event backs off from 3 s to 15 s
(each scan measured 222 ms on the phone, every syscall also trapped by proot). With no
list on screen a file that only grew starts one at most every 2 s.

**First-screen bundle.** A client advertising `bundle` gets history page 1, cached
child state and the listing ETag in ONE frame on the socket, replacing six
sequential requests: six RTTs on cellular.

**Byte-capped queues, back-pressure, and a catch-up cap** (`src/server/ws.rs`,
`src/sessions/watcher.rs`). Three ceilings, because the first two each turned out to be
insufficient on their own:
1. frame count (staleness) and BYTES (memory): a single watcher frame can be
   megabytes, so 64 frames is not a bound;
2. a latch, so an overflowed client stops advertising headroom and the watcher stops
   reading tails nobody can accept until it has answered a ping, which proves that it
   reads again (`Outgoing::Ask`);
3. an unconditional 8 MiB catch-up cap: past that, growth is a repaint (Poll,
   refetch over HTTP) rather than a stream, since a tiny resync frame always fits
   the socket and would otherwise keep reopening the gate.

**Only a visible audience keeps the tail awake** (`src/server/ws.rs`,
`src/sessions/watcher.rs`, `src/sessions/index/discovery.rs`). The web app keeps
its sockets open while the phone is locked or the app is backgrounded, so on
bytes alone a pocketed phone looked like an audience, and the tail plus the
250 ms stat tick (each `stat` a proot-trapped syscall) never let the phone sleep.
`WsHub::has_audience` counts only visible clients with headroom. A hidden client
is sent what was skipped when it reports visible (`send_tail` in
`src/server/http/socket.rs`), up to five batches; past them it is ordered to refetch.
Updates of a growing reply or a running tool are not even encoded while every page is
hidden: one pocketed phone had been sent 4,597 frames, 16 MB, in half an hour.
With no audience on any watched session the tick parks until the hub reports one
(attach, visible, a stalled client draining), then catches up at once. With no
list of chats on screen, discovery coalesces its hints over 1 s instead of 50 ms,
and with no `/ws/sessions` client they only set the `changed` flag; the first one to
attach triggers the refresh.

A skipped EOF or a new attachment may bisect a record: a bounded backward probe
resumes from its delimiter. If the delimiter is beyond the cap, or an initial probe
cannot read it, only the new suffix is scanned in fixed-size chunks and its
completion requests history instead of streaming a fragment. A failed deferred probe
is retried while the client is visible. An explicitly selected polling watch backend
has its own polling cadence.

When the partial tail becomes empty, watcher buffers above 256 KiB are dropped
rather than pinned by an idle watched conversation; smaller buffers are reused.
`bench/mem.py` writes the advertised multi-MiB fixture and reports the measured
RSS change after termination, which can also depend on the allocator.

**`malloc_trim` on the maintenance ticker.** glibc keeps freed arenas mapped, so a
burst left RSS high (334 MiB, unchanged 30 s later) with nothing queued and no
children alive. Nothing was leaking, but a user cannot tell the difference
and a laptop daemon should give the pages back. The ticker runs it on every pass
while children exist and once more when the last one goes; with no children it
parks until one registers instead of waking every 10 s (musl builds, including
the phone's, have no `malloc_trim` at all).

**Delta frames restate the authority only when it moves.** Every streaming frame
used to carry the session's `sessionState` fence (about 600 B) on a delta of
about 45 B: a real turn cost 26.6 KB for roughly 250 characters, 93% of it the
same object repeated. `DeltaEncoder::stamp_changed` remembers the last stamp
per session and the delta omits it while it is unchanged (the authority's
`revision` moves only on a semantic change, so unchanged state serializes
byte-identically). Full frames always carry it, a delta is valid only against a
frame the client holds, and the memo is cleared when a turn ends, so a fence is
never missing where one was needed. Frames are not dropped: the `base_seq`
chain is unchanged.

**Paced reveal on the phone.** Providers deliver text in bursts (Muse Spark
sent a 213-character answer in about 200 ms after 1.7 s of silence), so painting
on arrival reads as lumps, and a pacer that only drains quickly reads as a fast
fade-in. `web/src/domain/stream-pacing.ts` uses Tern's pacer: every
`REVEAL_COMMIT_MS` (33 ms) step reveals an eighth of what waits, at least
`REVEAL_MIN_STEP` (3) characters, so a burst drains within about a second and a
steady stream is shown a few hundred milliseconds behind. A link's destination,
a `$$` formula and a table row are revealed whole. The previous pacer capped
the speed at 240 characters per second, below what current models produce: on
a long reply the backlog climbed to its 1.5 s lag ceiling, and after the turn
ended it typed the last second out and handed its place to the saved row
through a table of drawings. Measured with `scripts/measure-stream.mjs` (6x CPU
slowdown), median lag fell from about 1050 ms to a few hundred and the second
of typing after the end is gone. A reply now shows whole the moment it stops
streaming. Appearance → Streaming → Instant turns it off, and a
hidden page or reduced motion shows everything at once. Settings → Diagnostics
→ Technical details shows the measured lag and paint gap ("Reply streaming").

**Following a long reply after a send.** The send anchor holds the sent message
at the top and the reply grows into the room below. Once the reply outgrows
that room the view follows it (Auto-scroll "Follow"), unless the reader has
touched the transcript since the send. The hold survives the echo's element being
swapped for the saved one, and ends on the reader's touch or scroll alone, so its
being there is the signal. `verify-reading-position.mjs` holds the follow to
showing every new piece of text within a quarter of a second.

**What holding the reader's place costs.** Once in each frame in which something
moved, `settle` reads three rectangles and, when the paragraph at the reading line
has changed, looks for the new one by bisection. Measured in a chat of 400 rows at
4x CPU throttling, median of five runs against the viewport it replaced:

| Main thread per frame | Before | After |
|---|---|---|
| A reply streaming at the end | 5.47 ms | 5.29 ms |
| Reading further up while it streams | 2.01 ms | 1.86 ms |
| Flinging upwards | 1.34 ms | 1.53 ms |
| At rest | 0.71 ms | 0.68 ms |

Neither missed a frame. At rest the viewport runs nothing; the rest is the page's own
frame loop.

**Lifecycle events are trimmed for the phone.** On a four-tool turn `turn_end`
was 55 KB, `agent_end` 69 KB and an assistant `message_end` about 10 KB, against
about 1 KB of content: omp keeps `providerPayload` (the raw provider request,
13 KB, repeated inside `toolResults` and the message), `toolResults` and the
whole turn again in `agent_end.messages`, and none of it is read by the phone.
`trim_for_wire` (in `main.rs`) drops those from the wire copy only; push text,
abort detection and the session authority still read the event as the child sent
it. Measured through a remote-style connection (the daemon compresses only for
clients that arrive with a forwarding header, as through `tailscale serve`), the
same small turn went from 222 KB to 130 KB of decoded socket traffic and from
about 284 KB to 209 KB on the wire (one run each).

**"The bottom" is where the content ends.** The send anchor leaves a viewport of
blank room under the sent message and keeps it after a short reply. Distance
from the bottom, the Jump to latest button and the follow target were all
measured to the end of the scroll area, so with a tall history above, a short
reply showed the button with nothing below, and tapping it scrolled everything
off the screen into blank room. `transcript-viewport.tsx` measures all three to
the content's own end.

**The Down button keeps measuring while the reply grows.** Its "far enough to show"
test (half a viewport plus the composer from the end) ran only on a scroll or a
resize of the scroller. A reader parked just inside the threshold while a long
tool run grew the reply below them sent neither, so the gap reached 900 px and the
button never appeared until they scrolled again. It now also watches the content's
size.

**A follow-up sent while a reply streams goes after that reply.** omp delivers it after
the reply it interrupted and writes it there. The phone drew it at the moment of sending, so
the live view read follow-up first until the chat was reopened. It now waits in the queue
bar until omp takes it, and stands under that reply from then on (see
[web-client.md](web-client.md#one-ordered-record-per-conversation)).

### Corrections found only by running it

Each of these compiled, read correctly, and was wrong:

- **The delta chain key.** A live `message_update` carries no `id` at all, only
  `responseId`; `id` appears on the committed entry. Keying on `id` produced ZERO
  deltas for a whole turn, and the wire measurement could only show their absence,
  never the reason. `/api/status` now names the reason
  (`delta_built`, `delta_first_frame`, `delta_skip_rewrite`, `delta_skip_structure`,
  `delta_skip_no_audience`).
- **Client and daemon disagreeing on that key.** The phone derived the chain from
  `message.id`, so every delta looked unknown and triggered a refetch. The A/B's
  text-equivalence check caught it: 4110 chars vs 4049.
- **A self-deadlock in the index.** The cold-scan arm still held the `INDEX` guard
  when `serve()` re-locked it, so every `/api/sessions` request hung forever.
- **Suppressing `entries` during a turn.** Both "child exists" and "child is
  streaming" variants lost content that ONLY the file carries (the user's own
  prompt entry), which the browser suite caught as a "new content" pill that never
  appeared. Entries are always forwarded; the client dedupes by key.
- **Back-pressure that oscillates.** Clearing an overflowed queue to one resync
  order restores headroom, so the producer resumes instantly: 123 resyncs and the
  full +321 MiB during a 150 MiB append.
- **Charging a client for frames it is never sent.** Live tool output was queued for
  phones on the data saver and dropped on its way out. omp puts its own trace of a
  script in every update, 1.1 KB for each command run, so after a thousand commands
  each update was over the byte budget by itself: 165 orders to refetch in two minutes.
  Such frames never enter the queue now, and the trace is taken out for everyone.
  Pictures over 256 KiB leave the live events too: the saved result brings them.
- **A test harness that hides the case under test.** A `websockets` client that
  never calls `recv()` still drains the TCP transport into a userspace buffer, so
  "slow consumer" measured nothing until the probe was rewritten as a raw socket
  that stops reading at the TCP level (the `bench` probes).

### Still open

- `bench/mem.py`'s slow-consumer metric measures parse-and-forward throughput for
  a client that IS consuming (its library buffers in userspace), not a queue
  bound. The queue bound is unit-tested instead; read the ratio as "cost of
  delivering what a client accepts".
- WS frame compression for small frames was deliberately skipped. Deltas made frames
  ~100-200 B, where per-frame deflate measured only 0.34x and a shared-dictionary
  scheme would need a WASM decoder on the phone. Large frames (at least
  `ws_deflate_min`, 4096 B by default, such as the bundle) are sent as raw-DEFLATE
  binary to clients that advertise `defl`; browsers decode it natively.
- Multiplexing many sessions through ONE child is known-safe at the state level
  (`switch_session` replaces state wholesale; repeated switching is the designed
  lifecycle) and is used for retargeting at the cap, but the daemon still keeps one
  child per active session. The blocker is accumulation, not correctness: RSS never
  comes back, so a multiplexed child needs the RSS recycler as its generational
  bound.

## Findings, ranked by expected win over risk

Ranked as found at the 2026-08 baseline. Each finding's **Status** says whether its
fix shipped, with the evidence; "Mechanism" describes the code as it was measured,
naming the symbols of the time.

### F1 — The child cap does not hold; memory is unbounded in concurrent opens. **CRITICAL**
- **Status: shipped.** In-flight spawns count against the cap and eviction loops
  (the "children after 12 simultaneous opens" row above; `src/omp/child.rs`
  admission, cited as F1/F8 in `src/server/http.rs`).
- **Measured**: with `OMP_PULSE_MAX_CHILDREN=3`, twelve simultaneous `/api/open`
  calls left **12 children alive (3.46 GB)** 8 s later. Watching 128 sessions
  produced **78 children / 18.3 GB** on a 30 GB box.
- **Mechanism**: `ChildManager::open` inserted into the registry only after boot
  succeeded, while `evict_if_needed` decided on `map.len()`. In-flight spawns were
  invisible to each other, so N concurrent opens all passed the check; and eviction
  killed exactly one victim per call, so it could never recover from an overshoot.
  The `opening` map coalesced the *same* path only.
- **Fix**: reserve the slot before spawning (count in-flight spawns against the
  cap) and make eviction loop while `alive + in_flight >= cap`. Cheap, local to
  `child.rs`.
- **Win**: bounds the daemon's whole footprint at `cap × ~281 MiB` as designed
  (1.7 GB at the default 6) instead of unbounded.

### F2 — A stalled phone pins hundreds of MB. **CRITICAL**
- **Status: shipped.** Per-client queues are bounded by frame count and bytes, with
  one resync order on overflow (`src/server/ws.rs`, whose module header cites F2).
- **Measured**: with one client attached but not reading, appending 150 MB to a
  watched session grew daemon RSS by **382.8 MB (2.55× the appended bytes)**; the
  control (a client that reads) grew 0.63×.
- **Mechanism**: per-client queues were `mpsc::unbounded_channel()` in `WsHub`, and
  `broadcast` pushed every frame regardless of drain rate; the pump only advanced
  as fast as the phone's TCP window. Cellular stalls are routine.
- **Fix**: bounded per-client channel (drop-oldest, or disconnect the client on
  overflow and let it resync via `/api/history`; the UI already does that on
  reconnect). Pair with F5 so the queue holds deltas, not full messages.
- **Win**: converts an unbounded memory hazard into a fixed per-client ceiling.

### F3 — No compression on HTTP. **High win, near-zero risk**
- **Status: shipped**, with a loopback exemption. The router carries a compression
  layer (`src/server/http.rs`, citing F3).
- **Measured**: the session listing is 1.87–1.96 MB uncompressed at **0.128×**
  gzip (1.71 MB saved per fetch); a history page on the 44 MiB session is
  **0.0151×** (69.5 KB → ~1 KB); `index.html` 279 KB → 67 KB.
- **Mechanism**: `tower-http` was enabled with the `fs` feature only (`Cargo.toml`),
  and the router in `src/server/http.rs` had no compression layer.
- **Fix**: add `CompressionLayer` for `/api/*` and static assets (level 6 is
  within 1% of level 9 here).
- **Win**: 4–100× on every HTTP byte the phone fetches. This is the single
  cheapest change in the list.
- **Loopback exemption (2026-10-14)**: the on-phone daemon serves its own
  WebView over `127.0.0.1`, where the bytes are free and compression is pure CPU
  on both ends (a 2025 flagship phone's guest: 420 KB main JS 2 ms identity vs 33 ms gzip; 258 KB
  history page 21–64 ms vs 71–114 ms). A request whose `Host` is loopback and
  that carries no `Forwarded`/`X-Forwarded-*` header gets identity bodies and no
  raw-deflate WS frames (`is_local_direct` in `src/server/http.rs`); tailnet, LAN
  and proxied clients are compressed as before.

### F4 — `read_backward` reads the entire session file for every page. **High**
- **Status: shipped.** `read_backward` in `src/sessions/jsonl.rs` seeks and reads
  backward in chunks (its comments cite F4).
- **Measured**: 36.4 ms and a 319 MB daemon RSS peak to return 70 KB from the
  44 MiB session; 5.1 ms for the 11 MiB one.
- **Mechanism**: `read_backward` did `fs::read(path)` (the whole file), and the
  documented "≤256 KiB backward chunks" then operated on that in-memory buffer,
  re-copying the accumulated window on each growth step, which is quadratic for
  newline-sparse files. Its docstring was false.
- **Fix**: seek and read backward from `size` in 256 KiB chunks as documented;
  parse lines from chunk slices instead of a `to_vec()` per line.
- **Win**: 44 MiB → ~1 MiB read per page; removes the RSS spike and the quadratic
  copy. Directly improves opening a long conversation on the phone.

### F5 — Token streaming is quadratic: 39–76× amplification. **Highest network win**
- **Status: shipped.** Delta frames keyed by `base_seq` (`src/server/delta.rs`,
  whose header cites F5; the 9.7x row above).
- **Measured**: 32.4 KB for an 821 B reply (39.5×); **305.7 KB for a 4032 B reply
  (75.8×)**; 97.5–98.7% of those bytes are avoidable. `delta_sum == final_len`
  exactly, so the stream is a monotone prefix: deltas are always derivable.
- **Mechanism**: each `message_update` carried the **full accumulating message**,
  forwarded verbatim from the child by the router in `main.rs`. Per-update envelope
  overhead is ~1.8 KB on top
  (`thinkingSignature`, `usage`, `contextSnapshot`, `provider`, `model`).
- **Fix**: daemon-side delta frames: diff against the last forwarded text and
  send `{type:"message_delta", id, append}`, with the UI appending; fall back to a
  full frame when the new text is not a prefix-extension (rewrites happen). Slim
  the update envelope to `{id, role, content}` since the fat fields only matter on
  the committed entry. Both ends are ours, so this is a compatible change.
- **Win**: ~95% of every turn's bytes; the saving grows with reply length. On the
  measured 600-word turn: 306 KB → ~2.5 KB.

### F6 — The 3 s session-list cache is exactly out of phase with the client's poll. **High**
- **Status: shipped.** Stale-while-revalidate, cached serialized payloads and ETags
  (`src/sessions/index.rs`, whose header cites F6).
- **Measured**: cached 43.5 ms vs cold 134.2 ms; the client polls the list every
  3 s, so nearly every poll pays the cold path *and* downloads 1.87 MB.
- **Mechanism**: the listing cache's TTL was 3 s with a poll cadence of 3 s; on
  expiry the refresh re-scanned 3365 files, re-parsed headers, re-swept `/proc`
  (7.5 ms) and re-statted every row, then the handler cloned all 3365 rows and
  serialized twice (`to_value` per row plus axum's own pass).
- **Fix**: (a) serve stale-while-revalidate so a poll never blocks on a refresh;
  (b) cache the *serialized* payload keyed by query and hand out `Arc<str>`;
  (c) make the index incremental (the watcher already knows which files changed);
  (d) support `?since=<mtime>` / `If-Modified-Since` so an unchanged list returns
  304 rather than 1.87 MB.
- **Win**: 134 ms → sub-ms on the common path, and ~1.87 MB/poll → ~0 for
  unchanged lists (with F3, ~230 KB → ~0).

### F7 — Per-frame deep clones and per-client string copies. **Medium**
- **Status: shipped.** Fan-out is `Arc` clones collected under the hub lock with the
  queue work outside it (`WsHub::broadcast_frame` in `src/server/ws.rs`), citing F7.
- **Mechanism** (read, not measured): the child path deep-cloned the parsed
  `Value` into the broadcast and the router re-serialized it; `WsHub::broadcast`
  then did `msg.to_string()` **per client while holding the hub mutex**.
- **Fix**: broadcast the child's raw line instead of a cloned tree; wrap by
  borrowing (`format!` over a `&Value`); make channel payloads `Arc<str>` /
  `Bytes` so fan-out is a refcount bump; clone outside the lock.
- **Win**: roughly halves peak transient memory per frame and removes N×frame
  memcpy per broadcast from a global critical section. Compounds with F5, which
  shrinks the frames themselves.

### F8 — Children never died from idleness
- **Status: shipped.** The maintenance pass reaps idle and unwatched children
  (`src/omp/child.rs`, citing F8; rules in
  [session-state.md](session-state.md#the-child-pool)).
- **Measured** (historical baseline): `mem.child.idle_survives = 1`; children only
  exited via LRU eviction at spawn time or daemon shutdown.
- **Mechanism as implemented**: maintenance checks the idle TTL; the next prompt
  may pay a cold boot, which composer-focus prewarm can sometimes hide. The child
  lifecycle fences observed registered work against the final maintenance
  decision. The win below is the historical measurement, not a new one.
- **Win**: reclaims 281 MiB per idle conversation.

### F9 — The ~51 KB command list is delivered twice per session open. **Medium**
- **Status: open, partly mitigated.** The first-screen bundle deliberately omits the
  list (`bundle_frame` in `src/server/http.rs`) and catalogues are cached per cwd,
  but the chat still requests the catalogue on every session open
  (`loadCommands`, the `get_available_commands` RPC) while a freshly spawned child
  also broadcasts `available_commands_update`. Not re-measured.
- **Measured**: `GET /api/commands` returned 51,382 B *and* the child broadcast
  `available_commands_update` (51,432 B) on every fresh spawn: ~103 KB of
  identical data per open, re-paid on every LRU respawn.
- **Fix**: drop the request when the broadcast has been seen (or defer the
  broadcast until the palette opens).
- **Win**: ~51 KB per open, more with F3 applied.

### F10 — Watcher `entries` frames duplicate the live event stream. **Low-medium**
- **Status: declined.** Suppressing them lost the user's own prompt row, which only
  the file carries (see "Corrections found only by running it" and the file-tail
  INVARIANT in [architecture.md](architecture.md#the-live-paths-and-why-there-are-three)).
  Entries are always forwarded and the client dedupes by key.
- **Measured**: 3.35 KB per turn of `entries` frames carrying content already
  delivered as `message_update`; the legacy single-file client (since replaced by
  the React client in `web/`) deduped them by key.
- **Proposed fix (not taken)**: suppress watcher `Entries` broadcasts for sessions
  with a live child; keep them for desktop-driven sessions.

### F11 — Full `/proc` sweep on every write request. **Low-medium**
- **Status: shipped.** The verdict is cached per session for `owner_cache_ms`
  (default 3 s; `OWNER_VERDICT` in `src/server/http.rs`, citing F11), and
  `ChildManager::do_open` re-checks at spawn time.
- **Mechanism**: `guard::foreign_session_owner` ran per prompt, bash and mutating
  RPC and walked all of `/proc`, reading `cmdline` per pid (815 pids here) plus fd
  scans: measured at 7.5 ms in the listing path. Its docstring's claim that it
  "runs rarely" was false at that call site.
- **Fix**: cache the per-session verdict for 2–5 s; a TUI appearing mid-window
  just defers a refusal by one prompt.

### F12 — Watcher drains hold one global mutex across file I/O and parsing. **Low**
- **Status: shipped.** Per-path locking in `src/sessions/watcher.rs` (its comments
  cite F12).
- **Mechanism**: the watcher's drain held the state mutex while doing `metadata` +
  `read_forward` + `read_tail` + broadcast, so every watched session serialized
  behind every other, and WS attach/detach blocked on the same lock. No lock was
  held across `.await` (verified), so this was throughput, not deadlock.
- **Fix**: per-path locking, or move the read/parse outside the map lock.

### F13 — Live frames are dropped at the source but buffered without limit at the sink. **Low**
- **Status: shipped.** The sink is bounded (F2), and the router no longer skips
  frames silently: on `RecvError::Lagged` it forces a resync of every client
  (`hub.resync_all("lagged")` in `src/bin/omp-pulse/main.rs`). No code comment cites
  F13; the evidence is that code.
- **Mechanism**: the broadcast channels are capacity-1024 and the router *skipped*
  frames on lag, while per-client queues were unbounded (F2). The design should be
  the other way round.
- **Fix**: bound the sink (F2) and let the watcher's file tail be the durability
  mechanism it already is.

## Disproven — do not spend time here

- **`PathState.partial` is not a memory problem**: an 8 MiB unterminated line held
  **0.0 MiB** extra RSS, freed on newline. The double-read waste is real (F7-adjacent)
  but the buffer is not a hazard.
- **Fan-out is not super-linear**: `linearity 1.0` across 1/4/16 clients; frames are
  serialized exactly once by the router, the per-client cost is a memcpy, not a
  re-serialization.
- **No lock is held across `.await`** on any hot path (`ws.rs`, `watcher.rs`,
  `child.rs`, `desktop.rs` audited).
- **The session listing does not re-parse headers per row per request**: headers are
  parsed once per cache refresh and snippets are mtime-memoized.
- **`/proc` is not swept per row** in the listing: one pass per refresh.
- **The 4 KiB inotify buffer is not a correctness risk**: `IN_Q_OVERFLOW` is covered
  by the watcher's 250 ms stat-compare tick; worst case is 250 ms of latency while
  someone is watching, and with no audience the tick catches up when one returns.
- **The 250 ms watcher tick produces no idle traffic**: measured 0 bytes/h. It did
  cost wakeups with nobody looking, which is why it now parks without an audience.
- **Daemon-side per-client and per-watch overhead is negligible** (~0.15 MiB each);
  optimizing them would be misdirected effort.

## Later measurements

### Bounded architecture microbenchmarks

These are paired local microbenchmarks, not updated whole-application RSS or
endpoint latency measurements. No live daemon was used.

- Actual Chromium IndexedDB, eight cached tails with one 32,768-character text
  part each: keyed loads reduced median time from 0.765 to 0.205 ms;
  transactional saves from 1.815 to 1.285 ms. Five warmups, then fifteen
  alternating paired trials of twenty operations. Saving still scans cursor
  values for retention, but does not clear and rewrite retained bodies (the
  offline history cache in [web-client.md](web-client.md#offline-history-cache)).
- Extracted production socket queue code, fifteen alternating trials, depths
  1/16/64 and 1 KiB/256 KiB canonical frames: at depth 64, headroom checks were
  21.5 to 8.0 ns (1 KiB) and 15.0 to 10.6 ns (256 KiB). Allocation counts were
  unchanged. Depth-one/drain results were essentially unchanged, including
  small regressions; do not extrapolate the best cell to the full daemon (socket
  queue accounting in [io-bounds.md](io-bounds.md#socket-queue-accounting)).
- No endpoint speedup is claimed for cursor seek. Authority projection, project
  summaries and first-page live/pinned selection remain catalogue-wide.
- No statistics-cache speedup ships: the sole caller is a rare command-error
  fallback, so synthetic append-only gains did not justify retaining a cache.

### Motion (frame budgets, 120Hz)

`scripts/measure-motion.mjs` drives five interactions against a running app and
reports three numbers each: the rAF delta distribution (`p50`, `p95`, share of
frames over 1.5x the budget), the `LayoutCount`/`RecalcStyleCount` deltas from
CDP performance metrics, and the main-thread task time in the window.

Why a HEADED window: headless Chromium caps rAF at 60Hz, and the claim being
checked is one about a 120Hz phone. A headed window parked off-screen ticks at
the panel's rate (measured 8.3ms here), so "missed a frame" means a 16.6ms
delta. `--60` runs the headless path, `--throttle` adds 4x CPU. rAF deltas are
a callback cadence, not a paint timestamp: a page that misses a frame shows it
as a doubled delta, and a page that does nothing shows nothing.

The layout counters are the point of separating metrics from frames: an
animation that writes only `transform`/`opacity` must show **zero** layouts
while it runs. The same gesture implemented with `width`, `margin` or `top`
shows one layout per frame.

Measured 2026-11-06 against the live release, this machine, 390x844 @2x:

| interaction | frames | p50 | p95 | over% | layout | style | task |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| drawer swipe open + settle, 120Hz | 719 | 8.3 | 8.4 | 1 | 32 | 775 | 650ms |
| sheet open (Session settings), 120Hz | 126 | 8.3 | 8.4 | 2 | 13 | 148 | 156ms |
| sheet close, 120Hz | 134 | 8.3 | 8.4 | 1 | 3 | 137 | 87ms |
| Settings push (view transition), 120Hz | 85 | 8.3 | 8.4 | 1 | 8 | 91 | 90ms |
| Settings pop, 120Hz | 120 | 8.3 | 8.4 | 0 | 1 | 121 | 53ms |
| drawer swipe, same at 4x CPU | 672 | 8.3 | 8.4 | 2 | 29 | 725 | 1981ms |
| **sheet open, same at 4x CPU** | 117 | 8.3 | **25.1** | **9** | 13 | 149 | 684ms |
| sheet close, same at 4x CPU | 132 | 8.3 | 8.4 | 2 | 4 | 134 | 249ms |
| Settings push, same at 4x CPU | 85 | 8.3 | 8.4 | 4 | 8 | 91 | 280ms |
| Settings pop, same at 4x CPU | 120 | 8.3 | 8.4 | 0 | 1 | 121 | 144ms |

Reading it: the frame cadence holds at 120Hz except the sheet open under 4x
CPU, which misses 9% of frames with a 25ms p95 — the one small interaction that
needs work (it mounts the whole settings body while the slide runs). The
drawer's `style` count is ~1 per frame by construction: its drag writes an
inline transform per frame, which is style (cheap algebra on one property) and
not layout. The non-zero `layout` counts are first-mount work inside the
measured window (the drawer builds its list, the sheet builds its body), not
per-frame layout; a warm measurement would be needed to claim zero.

### Long-running jobs (soak, one browser, one daemon)

Muse Spark through a remote-style connection (forwarding header, so compression
on), a 390x844 phone viewport at 2x, about 17 minutes of continuous agent work:
nine large build jobs of 40 to 130 s each (up to 29 tool calls per job, six
modules and their tests, an SQLite backend, backup and restore), with typing,
scrolling up and jumping back, a 15 s network cut and a reload in the middle of a
job. The page held a conversation of 1,300 DOM nodes and about 11,000 px.

| | Measured |
|---|---|
| Page JS heap | 16 to 32 MB, no trend |
| Frames over 33 ms | 1 in over 10,000 (worst 50 ms); no long tasks |
| Keystroke to painted frame while the agent works | p50 25 ms, p95 32 ms |
| Socket traffic | about 730 KB for a 2 min, 29-tool job (about 6 KB/s) |
| Daemon | 17 to 35 MB RSS, mean CPU 0.2% |
| omp child | 309 to 395 MB RSS, mean CPU 1.6%, peak 33% |
| Follow after a scroll up and Jump to latest | gap 0 to 2 px, one 81 px blip |
| 15 s outage | banner within 1 s, view caught up and following within 2 s of the link returning |
| Reload mid-job | composer in 115 ms, reattached to the running job in 369 ms |

The agent's own work was checked independently (the 78-test suite it left behind
passed). Two renderer aborts of the test browser (the same instruction in the
same Chromium build, memory about 300 MB, no symbols available) happened during
the session and could not be reproduced in four further minutes of the same
stress with and without the page harness; they are recorded here as unexplained,
not as a finding about the app.

### Wire diet, the lean stream and the Performance setting

DeepSeek V4.1 Flash on a 25-step shell chain, one phone-sized client, loopback:
961 KB in 859 frames over 50 s (19 KB/s before compression). Where it went:
live `bash` output updates 21.6%, `message_update` 13%, watcher `entries` 12%, and
the three frames each tool result travels in (`message_start`, `message_end`,
`tool_execution_end`) 28%. Two findings:

- Every bash result carries omp's own execution trace in `details.trace` (about
  3 KB of nanosecond spans), sent three times per call, and read by nothing on the
  phone.
- `get_state` was 54.7 KB (system prompt 27 KB, a tool dump 22 KB, provider
  compatibility flags 3.7 KB) and the client asks for it three times per chat open.
  The client reads none of those fields.

Both are now dropped on the daemon for every client (`src/sessions/jsonl/slim.rs`:
live events through `trim_for_wire`, history and `entries` through `read_forward` /
`read_backward`, `get_state` replies in `src/server/http/rpc.rs`). A `get_state`
reply is now 1.6 KB, and a 60-entry history page carries no trace. Of a trace the
phone gets only how each command of a script ended (`details.commands`).

**The lean stream** (`lean` socket capability, sent by the app in Data saver) skips
what a phone cannot show yet, at the frame level in `src/server/ws.rs`:

| Frame | Lean client gets |
|---|---|
| `tool_execution_update` (running tool output) | nothing; the finished result arrives in `tool_execution_end` |
| text delta that moved only thinking text | nothing |
| text delta that moved text and thinking | the delta without its thinking edit |
| a conflated (collapsed) frame, a full frame, everything else | exactly what a full client gets |

It is structurally safe: a skipped frame is never one the hub conflated, the chain
positions of what is skipped are untouched, and the canonical message text always
arrives in full with `message_end`. Two sockets on one live session, one asking for
`lean`, received 338 KB against 405 KB over the same 10-step turn: 16% fewer, almost
all of it live tool output (that turn listed a large directory). The saving scales
with tool output and thinking; a chat that is mostly prose saves little, and is
said to.

**Settings → Performance** (`web/src/platform/performance.ts`) is one choice,
Auto / Saver / Balanced / Max, that sets a profile other modules read when they act:

| | Saver | Balanced | Max |
|---|---|---|---|
| Lean stream | yes | no | no |
| Idle prefetch of the page above | no | yes | yes |
| Chats kept on the device | 4 (1 MB) | 8 (4 MB) | 24 (16 MB) |
| Sessions-list poll while its socket is down | 2x slower | as before | as before |
| Screens preloaded while idle | no | yes | yes |

Balanced is the app as it was. Auto picks Saver on `saveData` or a 2G link,
Balanced on cellular, 3G or a browser that reports nothing, and Max only on a
reported 4G link that is not cellular; it follows the browser's `change` event. A
change takes hold at once on the open chat (a lean change reconnects the socket and
catches up) and at the next save for the cache. Memory is not part of the profile:
the in-memory hot cache stays at 8 chats.

The page also shows a data meter (`web/src/platform/data-meter.ts`): bytes received
on the live socket plus the `Content-Length` of daemon responses, per day for two
weeks, kept on the device. It undercounts chunked replies and non-ASCII text frames
and does not see the app's own downloads, so the mobile plan's figure is the one to
trust for billing.

Not built, on purpose: an optimistic Stop at the moment of sending. A Stop tapped
before the computer has the message interrupts an idle agent, and the message then
starts a run anyway, so the tap would silently do nothing. The "Sending…" row
already says where the message is. Prefetching other chats' transcripts was also
left out: turning stored entries into rows is entwined with the open chat's state,
and the on-device cache plus the pointer-down prewarm already open a visited chat
from memory.

**Perceived speed, from a phone screenshot of a live turn.** An agent that narrates
each step produced a "Thought" chip, a sentence and a "Worked for 1s" chip per step,
and the transcript visibly jumped as each arrived. Three changes, checked on a
12-step narrated run in a 390x844 page:

- A step's thinking now merges into the work chip after its sentence: one chip per
  step (12 for 12 steps). The old layout showed two per step for a model that thinks
  before each one, as on the phone; the DeepSeek run here thinks rarely and showed
  13 chips before, so it does not demonstrate the saving.
- A live work group opens its preview only after `PREVIEW_AFTER_MS` (2 s) of being
  seen on this device, measured per response. The steps ran 1 to 2 s, and each used
  to spring open (200 ms) and shut (175 ms) with everything below it moving. Sampled
  every 500 ms, the preview changed state 16 times in 24 s with a 1.2 s delay and
  twice with 2 s. No run with no delay was sampled on this build, so there is no
  before figure beyond the code path.
- Text that arrives whole (a reload, a reconnect, a batch) is typed in under 600 ms
  by the same pacer as streamed text, instead of appearing in one frame. Text that
  already streamed on this device is never retyped.

### A recorded run, read frame by frame

The three changes above were judged from counts and screenshots, and the live phone still
flickered. So the next pass recorded a whole run: `tab.recordStart` of a 390x844 page
through an 8-step narrated turn (DeepSeek V4.1 Flash, throwaway daemon), the video cut
into frames and compared by pixels, and an in-page probe logging every row mount and
unmount, the newest row's height and opacity, and `scrollTop`, once per frame. The
tools are in `scripts/ui/recording/` (method in
[ui-review.md](../contributing/ui-review.md#a-recorded-run-frame-by-frame-scriptsuirecording)).
Reading it found what counts had missed, all of it present in the shipped build:

| Found in the recording | Cause | Fix |
|---|---|---|
| Every new reply was a 440 px block for a frame or two, then its real 60 to 150 px. The page jumped 350 to 400 px down and back on each arrival, and the follow scroll chased both | `content-visibility: auto` starts a row skipped, standing in for it at `contain-intrinsic-size` (440 px) until the next frame | Rows among the newest three, and arriving rows, are laid out at once |
| The sent bubble appeared, vanished, faded back in, and did it again when the turn ended | The optimistic echo and its saved copy have different ids, so each swap remounted the row and replayed the entrance; at the end of the turn the user row also changed wrapper type | Rows keep a `slotKey`, the id they had when the swap happened; React keys and the entrance follow it. Every user row has the same owner |
| At the end of a reply the whole paragraph showed for one frame, vanished, and was typed again from where it had been | The saved row mounts before the live row's cleanup runs, so a handoff left at unmount was never found | The live row records what it has drawn as it draws; the saved row reads that |
| "Running Running a command…" in a live group's title | The verb was glued onto a label that already held it, while a command's arguments were still arriving | One phrase |
| (My own) Text that arrives whole was never typed, and the new row's entrance never played | `animate` is worked out in a layout effect, after the row mounted, and the row's memo ignored it | The row compares it; the reveal reads a late arrival before paint |

Same prompt, same model, before and after:

| | Before | After |
|---|---|---|
| Rows removed and re-added | 12 | 1 |
| Placeholder-height frames | 14 | 0 |
| `scrollTop` jumps over 150 px in one frame | 17 | 0 |
| Flicker frames in the video (a change undone within three) | 2 | 0 |
| Frames over 33 ms | 0 | 0 |

A second pass, on a 14-step narrated job, took the rest:

| Found | Change | Measured after |
|---|---|---|
| Sending cut to the new message in one frame (540 px in a step) | The send hold eases: each frame closes a fifth of the remaining distance for 420 ms (now a spring: `hold(..., { glide: true })`), reduced motion keeps the cut | One send scrolled 2490 to 2903 px over 25 frames, no step over 100 px |
| Twelve narrated steps left twelve sentences and twelve "Worked for" lines | Past six narrated steps in a turn the older ones fold behind one "N earlier steps" line; the newest three stay, a tap opens it in place (`planStepFolds`) | A 12-step turn read as one fold line plus the last two steps |
| The "new version is ready" banner faded in and out over the transcript, text showing through | The banner moves and scales but never changes opacity | Not re-recorded: the banner did not appear in the second pass |
| An arriving reply both faded up and typed in | A row whose text types in skips the fade | One motion per arrival |
| New steps moved a reader who had scrolled up | The fold plan is held while the reader is away from the end; the "N new" pill was already there | A watched row stayed at the same y for a whole 14-step turn |

Still true after both passes: the newest step's group previews until the answer starts
(the command it ran stays on screen while the model writes the answer), then closes in about
200 ms. That is the preview doing its job, not a glitch, and it was left alone. A cold open
(page reloaded into a chat, caches and storage cleared) is one black gap of about 100 ms,
then the transcript at its end with no jump: nothing to fix there.

### The worst-phone standard

The UI stays as it is; the bar is that it holds on a phone nobody would buy
today. That is written down as a profile, a set of budgets, and a corpus, so a
change is judged by a number rather than by how it felt on the machine that
built it.

**Reference profile** (`--worst`): headless 60Hz, **6x CPU** (Chrome's
"low-end mobile" factor) and **software compositing**. No real phone rasterises
as slowly as software compositing, so this is a bound rather than a model of a
particular handset: anything that passes here has margin everywhere.

**Budget per interaction** (one display frame at 60Hz = 16.7ms):

| metric | budget | why |
| --- | --- | --- |
| p95 frame delta, **motion** | **17.7ms** (one frame + 6% for rAF quantisation) | continuous motion (a drag, a settle, a pop) must hold every frame |
| frames over 25ms, motion | **at most 1%** | those are the frames a reader sees as a stutter |
| p95 frame delta, **mount** | **33.4ms** (two frames) | a mount is a discrete action that builds nodes; it may hitch once |
| frames over 25ms, mount | **at most 5%** | beyond that the screen arrives in visibly broken pieces |
| main-thread tasks >= 50ms | **zero** | a mount or parse inside a gesture is what turns a composited animation into a freeze. The threshold scales with the CPU handicap (300ms at 6x): Chrome's 50ms is a native-speed heuristic, and an ordinary 10ms commit becomes 60ms under 6x |
| `LayoutCount` while motion runs | **0** (diagnostic) | transform/opacity only; a width/margin animation shows one per frame |

**Corpus**: a seeded 120-turn conversation (long prose, code blocks, tool
output) opened by title. The gate refuses to run against a live daemon: two
identical runs there measured p95 66.6ms and 99.9ms for the same build, because
the launch rule opens whichever chat is newest. Numbers are the **median of
five runs**, so one noisy pass cannot fail a change; a mount interaction still
varies 20-40% between batches (the same sheet opened at 116.6ms and 133.4ms in
consecutive three-run medians), which is why a fix is judged by the gate's
verdict and by a change larger than that spread, not by a single run.

**Ratchet**: `bench/motion-baseline.json` holds the median per profile. A
change fails when p95 grows more than 20% + 2ms, or the over-budget share by
more than 2 points, against it. `--update-baseline` rewrites it deliberately.

```sh
e2e/with-test-daemon.sh node scripts/measure-motion.mjs --worst --gate
e2e/with-test-daemon.sh node scripts/measure-motion.mjs --worst --reduced   # attribute a miss
node scripts/measure-motion.mjs --gate                                      # 120Hz spot check
```

`--profile` reports the top functions by self time for each interaction;
`--only=<text>` runs one of them. Add `--dev` to serve the app through vite, so
the profile names real functions instead of minified ones — dev numbers are
several times slower and are for attribution only, never for the gate.

`--reduced` runs the same interactions with motion switched off. It is a
diagnostic, not a comparison: with reduced motion `navigate` skips the view
transition, so the whole screen swap happens in one task (measured 180ms under
6x CPU). A miss that stays in both modes is mount work, not animation.

**Two rules that make the budgets reachable without shrinking the UI**:
motion writes only `transform`, `opacity` and scroll offsets; and no
main-thread work starts inside a gesture — a sheet mounts its body after its
slide begins, a list reorder glides nodes that already exist.

**Status, 2026-11-06** (the baseline above; median of five runs, worst
profile):

| interaction | kind | p95 | over% | longest task | script | verdict |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| drawer swipe open + settle | motion | 16.8ms | 0 | 261ms | 128ms | pass |
| sheet open (Session settings) | mount | 33.4ms | 10 | 312ms | 293ms | **fail** |
| sheet close | mount | 16.8ms | 2 | 147ms | 294ms | pass |
| chat open (120 turns) | mount | 183.3ms | 15 | 246ms | 1236ms | **fail** |
| composer expand | mount | 16.8ms | 0 | — | 12ms | pass |
| Settings push | mount | 16.8ms | 3 | 156ms | 481ms | pass |
| Settings pop | motion | 16.7ms | 0 | — | 14ms | pass |

Two remain, and they are the two that still build every node synchronously:
opening Session settings (10% of frames over, right on the p95 boundary) and
opening a chat (15%, 183ms p95, 1.2s of script at 6x). Both are the same
problem — React creating elements for rows the reader cannot see — and both
need the same fix: mount the viewport plus a screen and extend on scroll. The
sheet is also **bimodal**: in five passes it lands between 16.8ms and 33.4ms
depending on whether the model catalogue was already in memory, so its first
open (the one a reader feels) is the slower mode and the median flatters it.
Splitting "cold" from "warm" in the gate is the next measurement change.

### Tap to content (2026-12-08)

Frame budgets say a screen moves smoothly; they say nothing about how long it
shows a skeleton. `scripts/measure-ttc.mjs` times a real tap (a CDP touch
held ~90ms) from its click to the first frame in which the screen it opens is
up with real content inside and no loading marker (`[data-loading]` on row
skeletons, `aria-busy` on spinners and screen fallbacks). Each interaction runs
three ways: `first` (cold start, empty browser storage), `again` (second tap
in the same session) and `reopen` (after a reload that keeps storage, i.e. the
app closed and opened again). The default `phone` profile is 4x CPU with 80ms
added per request: a mid phone reaching the computer over Tailscale.

```sh
e2e/with-test-daemon.sh node scripts/measure-ttc.mjs                 # phone profile
e2e/with-test-daemon.sh node scripts/measure-ttc.mjs --profile=local --only=settings
e2e/with-test-daemon.sh node scripts/measure-ttc.mjs --gate --runs=3 # budgets
```

First measurement, one run each, phone profile. Before is `origin/main`
(e28c3954) with only the `data-loading` marker added so its skeletons count as
waiting; after is the admin cache, the client resource cache and the fixes
below.

| interaction | before first | before reopen | after first | after reopen |
| --- | ---: | ---: | ---: | ---: |
| Settings | 718ms | 544ms | 58ms | 50ms |
| Settings > Providers | >20s | >20s | 45ms | 46ms |
| Settings > omp settings | 8861ms | 5857ms | 45ms | 30ms |
| Settings > Agents and roles | 7817ms | >20s | 30ms | 29ms |
| Settings > Skills | 1337ms | 5955ms | 45ms | 44ms |
| Settings > omp plugins | >20s | >20s | 28ms | 28ms |
| Settings > Appearance | 2427ms | 5390ms | 45ms | 30ms |
| New chat > model picker | 109ms | 58ms | 65ms | 62ms |
| Drawer > open chat | 296ms | 198ms | 127ms | 116ms |

Appearance needs no data, yet took seconds before: each Settings page waited
behind the omp CLI reads the pages before it had started, all on one
daemon-side queue. Two client bugs found by the first after-run:

- **Preloaded chunks still waited ~300ms.** `retryableLazy` handed React.lazy
  an already-settled promise, but React cannot read a native promise's state
  synchronously, so a tap (a sync update) showed the Suspense fallback anyway
  and React's fallback throttle held the ready screen back about 300ms. Every
  Settings sub-page measured 308-317ms first and on reopen, 10-16ms again. A
  loaded chunk now renders its component directly (chosen once per mount).
- **A speed-less model list was never cached.** `catalogue_rpc` dropped any
  model answer without the `pulse-model-speed` report so discovery would be
  retried, which made a persistent report failure one fresh omp child per read
  (every 2-3s in the throwaway daemon; four in three minutes for one project
  on a live one). It is now reused for two minutes.

The chat's model picker never loaded in these runs because omp refused the
script's own chat: a `title` line above the header must be omp's fixed-width
slot. The fixture now starts with its header. The
in-app half (tap-to-content samples under Settings > Diagnostics, so a phone
reports its own numbers) is not built yet.

### Session-page authority ingestion

Actual TypeScript controller/store, Node 24.19.0 with a network-blocked synthetic
DOM, against the unbatched baseline. One daemon namespace, unique passive paths, accepted
revisioned authority, 50-row pages; refresh supplies the complete retained set at
a newer revision. Test-only record proxies count own keys copied by object spread;
array instrumentation counts findIndex callbacks, index-building visits and retained
array slice elements. These are deterministic work counts, not device latency.

| workload | baseline copied record keys | batched copied record keys | baseline retained lookup visits | batched lookup + index visits |
| --- | ---: | ---: | ---: | ---: |
| 500 rows, 10 pages | 249,500 | 9,020 | 112,500 | 4,500 |
| 1,000 rows, 20 pages | 999,000 | 38,040 | 475,000 | 19,000 |
| 2,000 rows, 40 pages | 3,998,000 | 156,080 | 1,950,000 | 78,000 |
| 2,000-row newer-revision refresh | 8,000,000 | 8,000 | 2,001,000 | 2,001 |

The last workload also reduces copied retained array elements from 4,000,000 to
4,000. Active paths remain single-row updates; only contiguous passive notifications
collapse. Each passive batch is linear in
retained rows/records plus its input. Accumulating many immutable pages still costs
O(total rows squared / page size); no claim of globally linear paging, browser
paint improvement or end-to-end phone speedup is made. Dedup/cache/UI are unchanged.

The checked-in `web/test/session-page-batching.test.mjs` preserves a smaller
300-row deterministic budget plus ordered state/snapshot, tracker, stream and
advancing-clock regressions. Independent differential checks against the unbatched baseline cover
161 scenarios / 35,081 rows separately under fixed and advancing clocks.

### Very large sessions (2026-12-22)

A Raspberry Pi 5 with 108 real chats (2,590 session files with their subagents,
3.4 GB; the largest chat 327 MB), file cache warm, old and new release builds:

| | before | after |
| --- | ---: | ---: |
| `/api/history`, 327 MB chat | 133-154 ms | 5 ms |
| `/api/history`, 67 MB chat | 118-135 ms | 6 ms |
| `/api/tree` first read, 327 MB | 4.4 s, +351 MB | 1.8 s, +26 MB |
| the same after a message arrives | the whole read again | the appended bytes |
| rewind and fork, 327 MB, daemon peak RSS | 3,620 MB | 35 MB |

- A history page, the first-screen bundle and a passive `get_state` each folded up
  to 16 MiB of the usage tally before answering, for the model settings they
  carry. They fold at most 512 KiB now and leave the rest to one background
  thread per file; `sessionModelPending` already tells the phone to ask again.
- The tree and the subagent list keep their pass and resume it
  (`src/sessions/jsonl/resume.rs`), as the usage tally did. Tool-result bodies are
  skipped by the deserializer rather than built.
- `src/sessions/branch.rs` keeps each entry's links and file range, not its body.
- The embedded-image check reads newest first in growing windows. A reference that
  is nowhere in the file still costs the whole read.

Checked by running both builds over a private copy of those files: the tree and
subagent answers of all 2,590, 280 reads of files grown in arbitrary byte steps,
17 rewinds and 5 forks were identical.

A CPU profile of the client under the `phone` profile put no app function above a
few percent in opening a chat or the model picker; the rest was layout and raster.
Windowing either list was not justified by it.

### Starting a new chat (2026-12-24)

From the tap on Send until the chat is on screen with its message, and until omp has the
message. "In use" is the owner's phone over four chats, from the recording; the rest is
`verify-new-chat.mjs` on the development laptop beside other work, median.

| | before | after |
| --- | ---: | ---: |
| on screen | 2,000 ms | 45 ms |
| on screen, without a connection | never | 45 ms |
| omp has the message, written in more than a second | 2,300 ms | 130 ms |
| omp has the message, sent at once | 2,300 ms | 440 ms |
| on screen, in use | 944 to 10,631 ms | not measured yet |

- Nearly all of it was one omp boot: 0.5 s on a quiet computer, up to 10 s on a busy one. It
  now happens while the person writes, or behind the chat ([how](session-state.md#new-chats)).
- What is left on screen is one frame for the browser to picture the old screen, one render
  and one paint. The message is on disk 5 ms after the tap.
- The price is an agent (about 350 MB) for a minute after somebody began to write and did
  not send.

### Looking at a chat (2026-12-25)

`verify-looking.mjs`: eight chats of four projects opened from the chat list, twice, with an
agent having run in one of them in between. Same laptop, beside other work, same web client.

| second look at eight chats | before | after |
| --- | ---: | ---: |
| agents started for the chats | 8 | 0 |
| agents started only to ask something | 4 | 0 |
| `get_prompt_config`, median | 1,315 ms | 2.5 ms |
| `get_prompt_config`, slowest | 9,192 ms | 96 ms |
| memory of the agents left running | 1,611 MB | 0 MB |

- In use, over 53 hours: 116 of 157 agents were started while nothing but `get_prompt_config`
  waited for one. A message waited for 7 of them. 48 were never sent anything.
- The first look at a project that Pulse knows nothing of still takes one agent, once.
- The price is for whoever sends within the time an agent takes to start, who used to find one
  started by the look. It now starts at the tap on the message box: 3 s before the message at
  the 5th percentile, 14.5 s at the median. Over the recorded boot times that is 0.1 s a message.

### Child lifecycle retirement (no new measurement)

The child lifecycle fences described in
[session-state.md](session-state.md#the-child-pool) are a correctness change checked
by source-bound compilation and inert tests. They do not measure RSS, phone latency
or battery life; earlier measurements on this page keep their original scope.
