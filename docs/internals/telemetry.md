# The recording

Pulse can record how it behaves so that a problem can be read afterwards
instead of remembered. It is off until someone turns on **Settings →
Diagnostics → Record problems**. The choice belongs to the computer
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

## Measuring the working set

`node scripts/telemetry/working-set.mjs --from <ISO> --to <ISO>` replays historical
Android choices on one computer. It uses sequence numbers within each launch,
not gaps between uploads. A quick check means returning to Chats within five
seconds without another tap, send or observed finger scroll. That does not
mean the check was pointless. The scenarios are upper bounds for those matched
choices, not observed time saved. Keep the byte count and pass `--bytes` to
repeat a comparison before the oldest segment expires.

The control room section of `report.mjs` uses tagged clients only. It excludes
browser automation. The surface distinguishes the Android app, mobile web and
desktop web, not use of a terminal on the computer. `release` and `apkId` describe
the page and installed app. `daemonId` identifies the receiving build, which can
change while an upload waits. Old rows stay untagged.

- `drawer` records the gesture or button, intent and resulting state. Count a
  swipe that springs back separately. Short scrolls now count too. `attention`
  sums focused time and time within 30 seconds of input. Neither measures gaze.
- `nav.select` records the route and, for the working set, the slot. `nav.ready`
  measures local selection to a foreground paint, not time spent choosing.
  `nav.scroll` counts moves along the strip, not snap frames. `loop` joins local
  choices to the right open within two seconds. It counts quick returns to
  Chats by tap as well as swipe (older rows cannot reliably separate them).
  `drawerChoiceMs` excludes the bar: deciding before a tap has no start event.
  Compare quick checks per matched selection and drawer opens, picks and strip
  moves per active hour. Never treat missing think time as a saving.
  A reversal is a local selection back to the source within five seconds. It
  might be intentional. `nav.summary` counts rows at least three quarters in
  view, once per change category per drawer visit. `nav.preview` records an
  expanded update. Neither is proof of reading. Only expanding or viewing the
  latest messages advances the comparison point. The device keeps up to 128
  such fingerprints and 12 recent chat keys, not their text.
- `open.elsewhere` and `transition.ready` share a random trip ID. Run
  `node scripts/telemetry/report.mjs --peer <directory>` with a local copy of
  each destination's telemetry directory (repeat the flag). Only matching
  arrivals count. The elapsed time uses the same device clock. A source
  disappearing, a refusal, an arrival over a minute later or a destination with
  recording off is not a success. Unmatched trips remain in the denominator.
- `draft.action` identifies a numbered draft, route, action, edit flag and known
  outcome. Acceptance means the send path accepted it, not that the worker
  finished. A later draft list can settle the outcome even if the card has
  closed. An app restart or no further list update can leave it unknown.
- `send.timing` follows a command across Android's initial `waiting`, switches
  and returns. An eligible press is an ordinary foreground send to an idle chat.
  `ack` requires a bound receipt. `progress` includes tools or thinking, `text`
  requires attributable prose, `commit` is a React commit and `visible` requires
  prose in the foreground viewport. A return has its own flag. A completed
  receipt alone never identifies a reply. `via: saved` means a single matching
  user row and its reply fell inside that successful receipt’s time window on
  the daemon. It measures when the client observed the saved text, not when the
  agent first produced it. The client tracks at most 64 samples
  for 15 minutes. Unattributed, aborted, refused and incomplete samples still
  count. `prompt.via` distinguishes reconciliation from ordinary ledger updates.
  Latency tables exclude negative clock differences.

## What is never in it

What anyone wrote, what an agent replied, tool input or output, chat titles,
tokens and push endpoints. Chats are named by id, controls by their test id.
Three things are kept that someone may not expect: what was typed into the
**model** search, the text of warnings and errors (cut to 300 characters), and
the daemon's own log lines at debug level. An error or a log line can quote a
file's path; the folders chats are kept in, which are named after projects, are
cut out. `e2e/browser/verify-recording.mjs` puts a marker in a chat's title,
folder and messages and fails if it reaches a row. Script locations accept only
JavaScript filenames with numeric positions. The recorder checks stored retries,
the daemon checks incoming rows and the report hides old unsafe locations. Old
segments on disk are not rewritten.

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
| `preview` | a page that was opened in a live preview: `what` (a dev server's `port` or a `file`) and the `ms` from the tap until something of it was on the screen, or the `code` of why not. Never its address (`app/review/LivePage.tsx`) |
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
