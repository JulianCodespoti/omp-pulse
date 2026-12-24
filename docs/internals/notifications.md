# Notifications

This page covers how a turn ending, a question or a failure becomes a notification:
one payload built by the daemon, two transports (Web Push for browsers, a native
event stream for the Android app), and the rules that keep the shade readable. The
overview is in [architecture.md](architecture.md); turning notifications on is in the
user docs ([configuration](../user/configuration.md)).

## One payload, two transports

`push_payload` in `src/server/push/webpush.rs` builds the title, body, session path,
kind, replacement tag and optional question ID. Each new notification has its own ID
within its daemon's inbox. Both transports refer to that same notification:

- **Web Push** (browser): `PushManager` and the service worker. The RFC 8291
  `aes128gcm` encryption and RFC 8292 VAPID signing are implemented in
  `push/webpush.rs`, not through a crate, so no dependency pulls OpenSSL. The
  subscription list is device-scoped (`DEVICE_SCOPE`), and the `tag`
  `omp-<kind>-<hash>` makes a new notification replace the previous one of the same
  kind for the same session. The VAPID contact (`sub`) is Cargo's `homepage`: Apple
  answers a localhost address with `403 BadJwtToken`, so while it was
  `mailto:omp@localhost` no iPhone was alerted. A refused push logs the status and
  the provider's own one-word `reason`, never the endpoint or the signed token.
- **Native stream** (Android app): `NotifyService` holds `/api/notify/stream` open
  (Server-Sent Events, with `Last-Event-ID` replay). Android 14+ uses the
  `remoteMessaging` foreground service type for cross-device conversation
  continuity; older versions use `dataSync`. It posts through `NotificationHelper`
  channels. No Firebase.

A push service holds what it cannot deliver yet, and how is decided by three headers:

- **`Urgency`** is `high` for a question, because the agent waits for it and a
  sleeping Android phone holds anything less until it next wakes, `normal` for the
  rest and `very-low` for state.
- **`TTL`** is 24 hours for an alert. It was one minute, so a phone that was off when a
  turn finished never heard about it. A `notification_state` push lives one minute,
  or an hour when it takes back a question that has been answered or read elsewhere: a
  phone sleeps in a pocket while its owner answers at the computer.
- **`Topic`** is a hash of the tag, so a phone that comes back is told the latest per
  chat and kind instead of everything it missed. A `notification_state` push takes the
  topic of its alert, which also takes back an alert still waiting there, unless a later
  one has the slot by then. An iPhone is sent that for a question and for nothing else
  (below). Whichever message arrives last is the one kept, so
  `Push::send_in_turn` sends to one subscription under one topic one at a time, and
  skips an alert that was read, dismissed or replaced before its turn came. Firebase
  documents four collapse keys per device and counts `Topic` as one, so a browser on
  Android that was off while more than four chats called may buzz for only four of
  them. The inbox still lists them all.

A push that fails on the network, or is answered with 429 or a server error, is tried
again after 5 seconds, 30 seconds, 2 minutes and 10 minutes, or later when `Retry-After`
asks for up to an hour (`Push::send_until_through`). Every try starts by asking whether
the alert is still unread and the latest of its slot, so nothing is told late that is
no longer true. Until every browser has it or never will, its inbox record is marked
`unsent`. Should the daemon end before that, the next one sends it again under the same
ID, for which a browser that did get it stays silent. A push service that is out holds
up nobody else: devices and notifications are all sent at once.

A push that has nothing to tell is a risk to the ones that do. Browsers allow push on
the promise that each message shows a notification, and enforce it in three ways:

- **WebKit** counts the pushes whose handler never calls `showNotification`. The third
  ends every subscription of the site for good (`maxSilentPushCount` in
  `WebPushDaemonConstants.h`), and an open app is no excuse. So `takes` in
  `src/server/push.rs` sends an Apple endpoint alerts, and one thing more: that a
  question is settled, once its worker says `inboxVersion: 2`, which promises to show
  something for every push. A reply that was read elsewhere is not taken back. An
  iPhone that was off when it was read still rings for it, and the app takes the
  notification down when it opens (`closeSettledNotifications`).
- **Chrome** looks at the screen when the push event is over, unless a tab of the site
  is visible. Finding nothing costs it a budget of at most six a day, and after that it
  posts "This site has been updated in the background".
- **Firefox** looks three seconds after the push, and ends the subscription after 16.

A notification that has to go is therefore first replaced by a silent "Handled
elsewhere" (or "Read elsewhere") under its own tag, which the worker closes five seconds
later (`showNote` in `web/public/sw.js`). In Chrome and Firefox it goes without that
while the app is in front or shows another notification. If the browser stops the worker
before the five seconds are over, the app closes the note the next time it is in front. A
phone that was away is sent only the last message of a tag, so a clear takes down
whatever is up under that tag and no newer.

Browser Web Push and native notifications are separate opt-ins, and the daemon does
not merge separately enrolled devices: a phone with both enabled alerts twice.

The Android app loads the same React interface and chat runtime in a Capacitor
WebView. `OmpNotify` connects pairing and settings to the native service,
notification channels, event switches and quiet hours.

## What earns an alert

`src/server/push/policy.rs` answers every turn end and every question with one alert
or one named reason for silence. It is a pure state machine: `push/alerts.rs` reads
omp's events for it, passes the time in and carries out what it decides. What it knows
about a chat sits in one entry, dropped when the chat's owner goes. The daemon's log
has a line for each outcome (`alert`, `alert withdrawn`, or `no alert` with its
`reason`) and `/api/status` counts them (`alert_sent`, `alert_withdrawn`,
`alert_silent_*`), because "it never told me" could not be answered from a log that
knew only what had been sent.

- **The end of a turn** is always told, whether or not the app is open, unless the
  user stopped the turn, it failed, or its owner is sitting in front of it (below).
- **A stop with background work still running** is told once it has lasted two
  minutes, as one `agent_end` that begins "Background work is still running." omp
  marks it with `awaitingAsyncWork` on an `agent_end` that is not terminal. A dev
  server never ends, so neither did the turn that started it, and the phone was told
  nothing at all. The end of the turn is still told, whenever it comes. A desktop omp
  repeats the pause when it reconnects: that keeps a timer that is running and starts
  none, so a restarted daemon does not buzz once per dev server. omp leaves the pause
  out when it had announced that the agent goes on, for a retry or after a compaction,
  and then drops that plan. Both extensions find it out by looking at the run after
  such a loop (`extensions/pulse-quiet-run.ts`).
- **An end that got lost** is told when the owner of a running or waiting turn says it
  has nothing left to do (`session_settled`, or an idle reconnect). Should its own
  events turn up after all, they are not told again. A desktop omp that could not say
  it, because the daemon was away, brings the end with its next hello
  ([The desktop link](desktop-integration.md#the-desktop-link)). An event that the authority
  record drops, because a page has just been shown a newer state, still counts here.
- **Every question** is told. An agent can ask several at once and they are one
  interruption, so a question asked within 30 seconds of an alert about one that is
  still open is covered by it. An answer, wherever it was given, dismisses the
  question's notification in the inbox and with that on every phone, and a second
  later the next open question is alerted: as long as a chat has one, the phone shows
  one. A question that somebody has read in the app is not alerted again, and covers no
  other. omp reports an answer as a `cancel` that names the question (`targetId`), or as
  `extension_ui_response_ack` with phase `handoff` when it came from a phone. A run or
  a process that ends takes its questions with it and says nothing about them, so the
  open ones are read again at the end of each run.
- **At the computer.** Only a desktop omp shows its chat there. One that Pulse hosts is
  on the phone and nowhere else, and never waits for anyone's keyboard. When a turn
  ends or a question comes up in a terminal within a minute of the last key press or
  pointer move, someone may be looking at it, so the policy waits 30 seconds. A
  question that is still open by then is told. A turn is told unless the computer has
  been used since it ended: having used it a moment before was once enough, and whoever
  got up as the agent finished was never told. Meanwhile the turn is a quiet record in
  the inbox: the app lists it unread and no phone alerts for it. The idle time comes
  from `xprintidle` (X11) or `ioreg` (macOS). Where there is no telling (Wayland,
  Windows, a headless server, `OMP_PULSE_DESKTOP_PRESENCE=0`) nothing is held back.
- **A daemon that stops** tells at once what it was holding back, and gives its pushes
  two seconds to go out. It is gone two seconds after that, whatever still blocks one of
  its threads. Work in the background of a chat that Pulse hosts dies with it, so that is
  told even to someone who knows that it was running. A turn that it aborts was not
  stopped by the user, and is told by the next daemon
  ([Interrupted turns](session-state.md#interrupted-turns)).
- **A daemon that starts** dismisses the last one's questions. Its agents are gone, and
  a desktop omp asks its open ones again once it links up. Those alert again: the
  one-tap answers of the old notification name an ID that no longer exists. What the
  last one had not told when it was killed, or not sent to every browser, is told if it
  is less than ten minutes old (`STILL_NEWS`, and `UNHEARD_END_MS` for the turns that a
  desktop omp ended meanwhile): a computer that loses power on a Friday must not ring on
  Monday. The turns and the background work that a crash cut off are told however long
  ago that was, and once: those chats wait for their user. A service on Windows always
  ends that way, as it is never asked to stop.
- **A router that falls behind** misses events. What rested on them is dropped and the
  open questions are read again. Ten seconds later, when what was left of the events
  has been dealt with, the owners are asked how their runs stand, because the end of a
  turn may have been among the lost.

## Catch-up is not a new alert

Each daemon owns its bounded notification inbox. The laptop and Pi do not exchange
credentials or histories. Paired devices see the same read and dismissed state
for a given daemon; receiving an alert on one device does not mark it read on any
device. Dismissing a question's notification is not an answer to the question.

`GET /api/notifications` returns a snapshot and a change cursor. A new client or a
client whose cursor is no longer retained reconciles that snapshot silently.
The inbox-aware native stream (`/api/notify/stream?inbox=1`) separates snapshots
and state updates from new notifications. The phone remembers its position for
each computer rather than applying one computer's cursor to another.
`POST /api/notifications/ack` names exact notification IDs, not a session tag:
reading the earlier of two replies must not clear the later one. A read-only
pairing can inspect the inbox but cannot change its shared state.

## The inbox on the daemon

`src/server/push/inbox.rs` owns the inbox. Each notification is recorded there,
durably, before Web Push or any stream announces it, so no transport names a
notification a restart would forget. A change is made on a copy,
written to disk off the async workers (one at a time) and only then becomes live and
is announced, so a failed write issues no id and sends no event, and memory never
runs ahead of the file. The completion alert is not lost, though: it goes out as a
Web Push in its pre-inbox shape, without a `notificationId` (counted as
`notify_unrecorded`), because a missed buzz is worse than an alert that cannot be
marked read. Native streams only carry recorded notifications.

- **Identity and storage.** `notifications.json` in the state directory holds a
  random `daemonId`, the latest 100 notifications and one revision counter. The
  counter never decreases across restarts; a new file seeds it from the clock, so
  numeric `Last-Event-ID`s held by older phones stay below it. An unreadable file is
  moved aside and replaced by a new identity. The file is owner-only (`0600`), and
  each record is bounded: titles and bodies are clipped (256 and 1024 bytes) and a
  payload over 8 KB is refused. One-shot CLI commands (`push-test`,
  `setup`) use a volatile inbox so they cannot write over the daemon's file.
- **Cursors.** `v1.<daemonId>.<revision>`, opaque to clients. Every new
  notification, read and dismissal takes a revision. A cursor from another daemon,
  an unknown version, the future, or older than what eviction forgot gets a silent
  `snapshot` rather than a guess.
- **Stream (`?inbox=1`).** Resuming sends `notify` only for what is new to the
  client and still unread, and `state` for changes to what it already had. Whether
  an item is still unread is checked when its event is sent, so an acknowledgement
  that lands mid-backlog wins. A quiet record is sent as `state` and never as
  `notify`; telling it after all moves it to the end under a new ID, because clients
  alert for an ID once. A subscriber that falls behind the live fan-out
  recomputes what it is owed instead of skipping the gap. Without `inbox=1` the
  stream keeps the older contract: numeric ids and only unread `notify` events.
- **Acknowledgement.** `POST /api/notifications/ack` needs the control role.
  `read` sets read; `dismissed` sets both flags; `checked` sets read and clears
  `toCheck` (below). Unknown ids and repeats are
  no-ops that create no revision, and a change that cannot be saved is rolled back
  and reported.
- **To check.** A finished turn (`agent_end`) is recorded with `toCheck: true`, which
  is what the app's **To check** list shows. Reading the reply does not clear it: the
  reply says what was done, and the work may still be wrong. It clears when the user
  approves it (`checked`), when the agent is sent on (the next `Started`), when the
  user was at the computer the turn ran on, and when a turn that saved no file and
  changed nothing is read, since its reply was all of it
  (`jsonl::newest_turn_made_something`). Only the latest turn of a chat is marked, and
  notifications that are only history are forgotten before one that is. Clients hear
  of a settled turn with the next change, not by itself: each change makes every phone
  that is on ask, and a chat at work settles one a turn. The app hides a working chat.
- **Other channels.** Every change sends `{"type":"notification_inbox_changed",
  daemonId, cursor}` on `/ws/sessions`, and a new connection starts with one; the web
  client refetches when it does not hold that cursor. A Web Push
  subscription that sent an `inboxVersion` with its subscribe request, which is what its
  active worker says it speaks, also gets a silent, very-low-urgency
  `{"type":"notification_state", ...}` push when a notification changes state, unless a
  later alert has its slot. Subscriptions without it are never sent one, because they
  would show it as an alert, and Apple's only for a question (above).

## Running-turn progress (native only)

While a turn runs, the phone shows one silent ongoing notification (channel
`omp_progress`, importance LOW) with the session title, the live line (the running
tool call's intent, else its argument or name, else "Thinking") and a chronometer,
plus a Stop action that posts `/api/abort`. `authority::activity::emit` (the one place
every turn start, tool change and end passes, for daemon children and bridged
desktop sessions alike) feeds `server/push/progress.rs`, which throttles to one
update per session per 2.5 s and sends them as `event: progress` on the same stream.
They are not notifications in the table above: no SSE `id` (so `Last-Event-ID` stays an
inbox cursor), never in the notification inbox (status ticks would evict the `agent_end` a
dozing phone needs), never Web Push. The end of a turn (kind `progress_end`) carries
the tag of the running notification, `omp-progress-<hash>`, because that is what it
clears; `NotificationHelper` ignores any other tag. A connecting stream is sent the
running turns, and `NotifyService` first drops every progress notification still up, so
a turn whose end the phone missed cannot tick forever (a 15-minute timeout is the last
resort). Both payloads are pinned by
`mobile/android/host-tests/notify-progress/payloads.json`, which a Rust test and the
host-JDK test of the phone's code both read. The "Agent finished" switches also gate
it, and the completion notification is unchanged.

## Showing a chat on request (native only)

Another screen of the same person can point the phone at a chat: a dashboard on a
tablet, a script. `POST /api/phone/show` `{sessionPath, title?, computer?}` sends
`event: show` on every open native stream (`server/push/show.rs`). The phone answers with
`POST /api/phone/shown`, and that is what the request returns as `how`: `opened`,
`locked` (open, behind the phone's lock) or `offered` (in a notification). Without an
answer in four seconds `ok` is false; that a stream is open proves nothing, as one whose
phone lost the network looks open for a while. It is a wish for now, not a notification:
it has no SSE `id`, is never recorded and never replayed, so a phone that comes back
does not jump to a chat somebody pointed at an hour ago. `computer`, the address of
another computer the phone is paired with, points at a chat there: one daemon that the
other screen can reach is enough.

`NotifyService.onShowEvent` opens the chat with the intent a notification tap has,
which also switches to the computer that has the chat. Android lets a service do that only
while the app is on screen or is allowed to **appear on top** (`SYSTEM_ALERT_WINDOW`,
off until the user turns it on in Android's settings), and drops any other start
without an error. So the service asks first, and otherwise posts one notification that
opens the chat with a tap. A locked phone stays locked and dark; the chat is there once
it is unlocked.

## Native reconnect backoff

Native reconnect backoff is 1, 2, 4, 8, 16 and then at most 30 seconds, plus
0–699 ms of jitter. HTTP 200 does not reset the failure streak: short EOFs and body
failures remain unhealthy. The loop-local `NotifyReconnectBackoff` resets only after
a recognized JSON-object ping or notification/default event, or a comment line, is
received at least 25 seconds after that connection's HTTP 200 headers. This matches
the server heartbeat interval but is measured on the client, so the first server
ping may arrive slightly before the threshold and a later ping will qualify.
Immediate replay, empty envelopes, unknown events, invalid JSON and incomplete data
frames do not reset retries. Comment-line parsing, explicit reconnect interrupts,
cursor updates and notification eligibility are unchanged. The policy is covered by
`python3 mobile/android/host-tests/notify-backoff/run.py`; that host-JDK harness does
not replace Android build or device acceptance.

## Stream liveness and the unpaired service

A stream that stops delivering bytes is dead: the connection's socket read timeout
is 60 seconds against the server's 25-second pings, and it bounds both the wait for
response headers and every gap in the body. A timeout throws
`SocketTimeoutException` into the same failure path as any transport error, so it
records the error, waits the current backoff delay and advances the failure streak.
This replaced a `Handler` watchdog that checked the stream every 15 seconds for the
service's whole life; a read timeout costs nothing while bytes flow and, measured on
the monotonic clock, does not wake a suspended phone. The last-event time still
decides whether screen-on reconnects (`isStreamFresh`).

Without a pairing token the loop exits and the service stops itself instead of
polling for a token every 5 seconds. Every path that stores a token starts the
service with it (`OmpNotify.setToken` through `startWithToken`, and `startIfPaired`
at boot, app launch and when background delivery is switched on). The stop runs on
the main thread, ordered against `onStartCommand`, so a token that arrives while the
loop is exiting restarts it, and `stopSelfResult` keeps a service whose newer start
request is still pending.

## The foreground notice

The native stream runs in a foreground service, which Android requires to show an
ongoing notification. Its channel `omp_foreground_v2` is `IMPORTANCE_LOW`, and the
notice itself is `PRIORITY_MIN`, silent and without a timestamp.

The first version asked for `IMPORTANCE_MIN` on a channel named `omp_foreground` and
never got it: Android raises foreground-service channels to at least LOW, and it
restores a deleted channel's old settings when the same id is recreated (so apps
cannot reset user preferences), so the delete-and-recreate meant to migrate it ran
on every call and stayed LOW. A channel's importance therefore cannot be changed in
place: a change needs a new channel id, with the old id deleted once, as
`NotificationHelper.ensureChannels` does for `omp_foreground`.

## Small icon

Every notification used `android.R.drawable.ic_dialog_info`, the stock info circle,
so omp-pulse looked like a system message. `NotificationHelper.smallIconRes()` now
returns `R.drawable.ic_stat_omp`, a white single-colour vector of the pulse line and
end dot from `web/public/icon.svg` (the launcher icon's plate and gradients would
render as a solid blob, since Android reads only the alpha channel). Conversation
notifications are tinted with the app accent `0xFF48AAFF`.

## Grouping

Conversation notifications (turn finished, needs input, alerts) used to pile up as
separate rows. They share the group `omp-pulse.conversations`; the foreground notice
and the progress notification are outside it. While two or more are active
`updateConversationSummary` posts a group summary (tag `omp-conversations-summary`,
`GROUP_ALERT_CHILDREN`, so the summary never alerts itself); below two it cancels it,
including after `clearConversationNotifications`. Per-conversation tag replacement and
bubbles are unchanged. A notification that times out (below) does not re-run the
count, so a summary can outlive its last-but-one child until the next post or clear.

## The conversation on screen

A finished turn in the chat you are reading left a notification in the shade that
you had already seen. The web layer reports the open conversation through
`OmpNotify.setForegroundConversation({ sessionPath })` (absent or empty means none);
the plugin clears it on activity pause and destroy. When an `agent_end` notification
is for that conversation, `post` sets `setTimeoutAfter(4000)` (API 26+): it still
sounds and vibrates per its channel, then removes itself. `needs_input` never gets a
timeout, since a question that disappears goes unanswered.

The always-notify invariant is unchanged: the daemon still notifies on every turn end
even with the app open, and nothing here suppresses a notification.

## INVARIANT: the shade is plain text

`BigTextStyle` and `MessagingStyle` render plain text, so markdown (`**bold**`,
`` `code` ``, `# heading`, `> quote`, links) must never reach a payload.
`strip_notify_markup` in `src/server/push/turns.rs` is the one scrub function;
assistant replies reach it through `summarise_assistant`. Session titles
(`session_title`) and dialog prompts (`question` in `push/alerts.rs`) are passed
through as they are. A new notification kind or body source that can carry
markdown must call it; a notification showing `**` or a backtick is a bug.
