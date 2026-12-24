# The recording

Pulse can record how it behaves so that a problem can be read afterwards
instead of remembered. It is off until someone turns on **Settings →
Diagnostics → Record how Pulse behaves**. The choice belongs to the computer
(`telemetry.json` in the state directory) and covers every device connected to
it. Nothing leaves that computer.

## Reading it

```sh
node scripts/telemetry/report.mjs                   # the last 24 hours, problems ranked
node scripts/telemetry/report.mjs --since 7d
node scripts/telemetry/report.mjs --around "2026-12-22T09:30" --minutes 2
                                                    # every row in order, phone and computer together
node scripts/telemetry/report.mjs --chat <id>
node scripts/telemetry/report.mjs --json
```

Start from the ranking, then read around an example's time with `--around`. The
score is how often a problem came up times how much one occurrence disrupts; the
weights and the thresholds are in the `PROBLEMS` table of
`scripts/telemetry/report.mjs`. A new kind of problem is one entry there. After a
fix ships, compare the same problem by its `releases`.

**Looks into a chat** counts how often somebody opened a chat whose agent was at work, and
left within ten seconds: 166 of 492 looks in the 42 hours before the list had a status line.

An empty ranking with zero hours on screen means that nothing was recorded, not
that nothing went wrong: check `coverage` first.

## What is never in it

What anyone wrote, what an agent replied, tool input or output, chat titles,
tokens and push endpoints. Chats are named by id, controls by their test id.
Three things are kept that someone may not expect: what was typed into the
**model** search, the text of warnings and errors (cut to 300 characters), and
the daemon's own log lines at debug level. An error or a log line can quote a
file's path; the folders chats are kept in, which are named after projects, are
cut out. `e2e/browser/verify-recording.mjs` puts a marker in a chat's title,
folder and messages and fails if it reaches a row.

## Where it is and how much

One JSON object per line in `<state directory>/telemetry/events-<ms>.jsonl`,
readable by the owner only. Segments are 8 MiB; the oldest go once there are
200 MiB or once they are 30 days old. **Delete recording** in Diagnostics removes
all of them.

Recording never waits and never fails the work it describes: daemon rows go
through a bounded queue to one writer thread, and a full queue drops rows and
says how many (`record.dropped`). The phone holds at most 5,000 rows, uploads
every 15 seconds while visible and once as it is hidden, and keeps what it could
not send for its next launch (`lost` counts what did not fit).

While it is off, the daemon does one atomic load per row and the phone tests one
boolean. The phone's observers are a separate module, fetched only while it is on.

## Rows

Every row has `t` (ms, the computer's clock), `src` (`phone` or `daemon`) and `k`
(its kind). Phone rows add `run` (one launch), `n` (position in that launch),
`dev` (the paired device) and `chat` while a chat is open. The daemon shifts a
phone's times onto its own clock as they arrive.

From the phone (`web/src/platform/telemetry-recorder.ts` unless noted):

| Kind | Says |
| --- | --- |
| `app.start` | release, device, time to first paint, and how the last launch ended: `before: "shown"` means it vanished while someone was looking |
| `shown`, `net`, `keyboard`, `view`, `sample` | page visibility, connection, soft keyboard, screen changes (`nav/panels.ts`); once a minute memory, DOM size, battery and counts of socket frames, including frames refused as belonging to another owner, and of layout that a resize callback changed again (`resizeLoops`) |
| `tap`, `tap.dead`, `tap.repeated`, `tap.disabled` | what was tapped; that nothing on screen answered within a second; three taps on one thing in 1.5 s; a disabled control |
| `scroll.seen` | the text being read was drawn somewhere other than where the finger left it. Measured after the paint, so it is what someone saw, and there should be none (`transcript-viewport.tsx`) |
| `scroll`, `scroll.jump`, `scroll.fix`, `scroll.lock`, `follow` | frame times while scrolling; a move nobody's finger made; a row put back after layout moved it, usually before the frame is drawn; following the newest message or not (`transcript-viewport.tsx`) |
| `shift`, `freeze`, `slow.input` | the browser's own layout-shift, long-frame and slow-event reports, with the elements or scripts responsible. A `shift` counts moves that were put right before the frame was drawn too, so it is no proof that anyone saw one |
| `open`, `open.copy`, `open.ready`, `open.failed`, `close` | opening a chat: when a saved copy was on screen, when it was up to date and by which route (controller) |
| `others`, `open.elsewhere` | the other computers in the chat list, when one of them comes or goes: their states and how many chats they gave; a tap on one of those chats |
| `sync`, `told`, `gap`, `history` | every decision to catch up, or not, and its result (`why: "manual"` is somebody's tap, `"changed"` a reload that Pulse makes after its own change); the daemon's order to; live entries that start past what the phone holds (controller) |
| `socket`, `api` | the live connection's life; every request with its duration. `req` matches the daemon's `http` row (`runtime/request.ts`) |
| `send`, `send.timing` | a message by command id: kept, what the phone had heard when it let go of it (Android's own sender may still be working then: the daemon's `prompt` row says when an agent had it), first words received, first words on screen |
| `chat`, `reply` | changes in what the open chat shows (connection, working, error, queue…); how a reply arrived: updates and the longest silence |
| `picker`, `toast`, `banner`, `error` | a visit to the model picker; notices; errors with their stack |
| `bug.duplicate`, `bug.repeat`, `bug.echo`, `bug.vanished`, `bug.blank` | something the transcript must never do, checked as it changes |

From the daemon:

| Kind | Says |
| --- | --- |
| `http` | route, operation, status, duration, and the refusal behind an HTTP 200 |
| `socket.open`, `socket.close`, `resync` | one viewer's connection, frames sent and why it ended; every order to refetch and why |
| `omp` | agent events without their content: turns, messages with model, tokens and time to first token, tools with name and outcome |
| `tail` | entries read from a chat's file, by byte range, and how many were watching |
| `prompt` | a sent message's receipt as it changes, by command id |
| `link.hello`, `link.rpc` | a laptop omp connecting: its version and whether it runs this daemon's extension; each question asked of it |
| `count`, `timing`, `sample` | the counters and timers of `src/metrics.rs`; once a minute memory, omp processes and connected phones |
| `log`, `panic` | the daemon's own log, debug lines included |
| `bug.behind` | a phone that shows less of a chat than its file held, once the file had been still for ten seconds. The phone cannot know what it is missing, so the daemon compares |
| `record.on`, `record.off`, `record.dropped`, `upload` | the recording itself |

## Adding a row

`track("kind", { … })` on the phone, `telemetry::record("kind", || json!({ … }))`
in the daemon. Pass a closure when gathering the fields costs something: it does
not run while recording is off. Use `tally` for anything that happens many times a
second. Name chats with `chatId` / `chat_id`, and add the kind to the tables above.
