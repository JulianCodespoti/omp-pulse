# Web client internals

This page covers behaviour of the React client in `web/` (and the daemon endpoints
that exist for it): which module owns what, read state and session status, the session
listing, usage meters, workspace tabs, images, file saves, drafts handed between
views, the offline history cache and why HTTPS matters. Command delivery and outboxes
are in [delivery.md](delivery.md). The overview is in
[architecture.md](architecture.md).

## The session controller and its units

`OmpSessionController` (`web/src/runtime/omp-session-controller.ts`) is the one object
the screens call. It opens and closes a chat and runs the commands a person gives. The
rest is kept by one unit per module in `web/src/runtime/`, each with its own state. The
constructor builds them and hands each unit the others it needs.

| Module | What it owns |
| --- | --- |
| `open-chat.ts` | which chat is open, and which opening of it; the check every late answer has to pass |
| `daemon-requests.ts` | HTTP with this pairing's credential, and what a refusal of it means |
| `server-version.ts` | the computer's release and protocol, and the update banner |
| `state-ingress.ts` | owner, turn and activity of every chat in the order they happened, and the computer's clock |
| `owner-state.ts` | model, plan mode, queue, goal, loop and to-do list of the open chat |
| `durable-sends.ts` | messages sent from here: the outbox, receipts, and text that omp gives back |
| `live-reply.ts` | the reply being written, and its tools |
| `history-window.ts` | the stretch of the session file held here: pages, jumps, and what is let go |
| `history-opening.ts` | the first page of a chat: saved copy, socket or HTTP, whichever is first |
| `history-recovery.ts` | reading what the socket missed, and moves to another branch |
| `session-markers.ts` | the lines between messages, such as a change of model |
| `extension-surfaces.ts` | questions, notices and prepared text from omp's extensions |
| `chat-socket.ts` | `/ws`: dialling, backoff, noticing a dead socket, the order of frames |
| `chat-frames.ts`, `chat-events.ts` | what each frame, and each omp event inside one, does |
| `session-listing.ts` | the list of chats: pages, scope, cache, the drawer's searches |
| `listing-socket.ts` | `/ws/sessions`, and the poll that stands in for it |
| `connection-upkeep.ts` | hidden and shown, offline and online, and the one-second ticker |

**INVARIANT: an answer about the open chat changes nothing until `OpenChat.isCurrent`
has passed for the generation and path it was asked for in.** A chat can be left, or
left and opened again, while a request is on its way. A unit that awaits checks again
after the await.

## The chat screen and its parts

`web/src/app/ChatScreen.tsx` puts the chat together: it calls the parts in order, gives each what
it needs from the others, and lays out the screen. What a part does is in its own file under
`web/src/app/chat/`. A part that has a sheet returns it, so a sheet's state stays with the job that
opens it.

| To change | Read |
| --- | --- |
| what every part knows of the open chat, and which store changes redraw the screen | `open-chat.ts` |
| rows, headings, folds, footers, the live end of the transcript | `transcript-rows.tsx`, `LiveRows.tsx`, `chat-timeline.ts` |
| unsent and unconfirmed messages | `pending-sends.ts` |
| the rows above the composer that ask for attention | `attention-dock.tsx` |
| the error at the top, a spending cap, a dead agent process | `chat-errors.tsx` |
| Stop, and what a screen reader hears when a turn ends | `turn-stop.ts` |
| Continue, omp's queue, an interrupted turn | `run-controls.tsx` |
| Retry of a failed turn; Try again, with this or another model | `turn-retry.ts`; `turn-redo.tsx` |
| questions, and the sheet they are answered in | `questions.tsx` |
| where a message goes when it is sent | `composer-send.ts` |
| commands: the list, running one, the text it needs, its result | `command-catalogue.ts`, `agent-commands.ts`, `command-input.tsx`, `command-results.tsx` |
| plan mode; goal, loop and side questions; compaction; forking | `plan-mode.tsx`; `side-sheets.tsx`; `compact-action.tsx`; `stop-and-fork.tsx` |
| moving the chat to the computer and back | `laptop-handoff.tsx` |
| what is different in Director's chat | `director-room.tsx` |
| which end the reader is at, as the controller hears it | `viewport-report.ts` |

- **The order of the calls is the order of their effects**, and so of the requests a chat makes as
  it opens. Moving a call moves its request.
- **The object of `useOpenChat` is new on every render.** A part takes fields out of it and never
  names the object in a dependency list.
- **`useTranscriptRows` is a hook so that an unchanged list of rows is the same array to React**,
  which then passes over it. A component would look at every row whenever the screen changes.

## Prompt keywords and model mentions

The composer and sent user messages share the owning session's effective magic
keyword configuration. Matching follows OMP's case-sensitive boundaries and
code/XML exclusions; unavailable or disabled configuration never guesses a
highlight. The textarea's paint layer changes no submitted text, selection or
native editing behaviour. omp has no event for the keywords, so
`runtime/prompt-config.ts` reads them once and again when something they depend on
has changed: omp's settings (`omp:config` on `/ws/sessions`), the model, the command
or tool set, plan mode, the owner, the end of a turn, or a return to the app.
A chat without an agent is answered with what the project's last agent said
([session-state.md](session-state.md#the-child-pool)); asking starts none.

Typing `^` offers the owner's scoped model selectors. Arrow keys, Enter, Tab and
touch insert only the selector at the caret, preserving surrounding text. This
does not send the prompt or change the conversation model. File, slash-command
and model completion menus are mutually exclusive.

The slash catalogue includes the project's loaded prompt templates with editable
arguments. Native names and aliases win collisions; an incomplete catalogue does
not forbid unknown extension commands. Insert skill places its namespaced token
at the remembered UTF-16 caret and preserves surrounding text, photos and agent
references. History resolves the selected original by file offset and entry ID,
preserves multiline text, and merges it with the current draft rather than inserting
a search preview. Editing, navigation or credential changes invalidate pending reads.

Explicit `!`/`!!` input shows Run and its context policy before execution. Both use
OMP's configured user shell with piped output, not a terminal PTY; attachments or
agent references keep the complete message on the normal Send path.

Bare `@` browses the project root; a typed file query searches nested project
files and inserts their full relative paths. Search honours ignore rules,
does not follow symlinks, and requires the conversation's recorded working
directory. Results and traversal are bounded; incomplete results are indicated.
Closing the picker or changing credentials, session or query cancels stale work.
The composer exposes the active listbox option without moving input focus.
Options announce their full relative path, including a directory's trailing
slash; keyboard selection scrolls the active option into view.

## Search tool results

Native search counts, failures and coverage limits survive live updates, history,
message merging and cache round trips. Legacy empty-result notices are recognised
only as complete output, never as a substring of a matching source line. Inline
and expanded readers retain the same incomplete-coverage indication; Copy returns
the original output. Native web-search source and citation links open only safe
HTTP(S) URLs. Provider failures remain errors even without a top-level `isError`.


## Extension feedback and prepared text

A chat shows one extension notice above the input. Errors take priority over
warnings, then information. Within each group the newest notice comes first.
Tap the line or choose **+ > Extensions** for the full text, keyed status rows,
widgets and plugin status controls. The reader keeps both widget placements
together so a widget cannot move the input. Timed notices stay while the
reader is open. A live narration brief has its own row. Reconnect snapshots
replace current feedback rather than accumulating stale values. None of these
updates counts as a request for input. Internal Pulse command replies stay hidden.

Catch-up requests `/api/history?feedback=true` to recover the same bounded
`extension_ui_snapshot` in `extensionFeedback`; ordinary scrollback omits it.
The snapshot is captured with `sessionState` before reading the journal. The
client checks conversation, credential, daemon, binding and authority revision.
Newer live feedback prevents replacement of mutable status/widget/editor state;
missing stable notices still merge without undoing newer updates or dismissals.
Hard resets fence both paths. Local draft preparation or consumption during the
read survives.

Native `extension_error` events become bounded notices with their extension and
hook context, not terminal connection errors. Native `command_output` can arrive
after the initial acknowledgement and remains visible as session feedback. The
native event has no command ID or completion flag: an acknowledgement means
started, and late feedback is session-scoped rather than a correlated completion.
The existing immediate-output collector also cannot distinguish concurrent
same-session `command_output` events: a background command can print while
another command is being collected, and that sheet can include unrelated text.
The native protocol does not expose the correlation needed to separate them.

Prepared editor text belongs to its credential and conversation. An empty,
hydrated composer adopts it without sending; existing text, photos and agent
references require explicit review. Add preserves the existing draft, replace
changes only text, and dismissal is remembered across reloads and replay.

Custom and legacy hook messages render only when OMP explicitly sets
`display: true`, except the activity-only `irc:incoming`, `async-result` and
`launch-completion` types. Those internal deliveries retain their compact
activity markers and agent-completion accounting, never their instruction
bodies. Older offline-cache entries follow the same rule. Ordinary messages
and deliberate extension messages may still quote XML literally. Live extension
messages refresh canonical history instead of inventing identities that
duplicate on reload.

A `reset_boundary` entry displays `Context cleared` without deleting older
messages. Its detail distinguishes saved history from the context sent to the
model. Metadata-only entries advance the timeline revision even when no message
array changes, so boundaries and fallback explanations paint immediately.

## Background and foreground recovery

Visibility-aware UI intervals stop while the page is hidden and resume on show;
they do not replace the delivery worker. A hidden open chat records recovery debt.
On return, the controller fetches current history and state before relying on the
socket again. A failed fetch retains that debt and its visible error, with one
bounded automatic retry per recovery burst; a healthy heartbeat alone cannot clear
it. New visibility or online events permit a later recovery attempt.

## Laptop visibility and read state

The session switcher drawer puts each matching session in exactly one place, in the
order a person acts on: Needs you, Pinned, then Recent by activity time
(`web/src/app/nav/SessionSwitcher.tsx`). Read state is separate: an unread or
blocked laptop session must still appear exactly once, and an unread reply alone
does not mean an agent is waiting for an answer. Valid metadata-only sessions
remain discoverable under an untitled label.

**INVARIANT: the open, visible chat owns read state** (`web/src/app/read-state.ts`).
Every way into a chat (list row, notification or deep link, Recent, new chat,
branch) ends at the store's `sessionPath`; App marks it seen whenever its listing
revision or its newest shown entries change. The listing row trails an open chat by
seconds, so the marker also keeps the newest shown entry ids
(`r:<revision>;e:<id>,…`): a later listing whose `latestEntryId` is among them was
read in the chat. A hidden app marks nothing. On the daemon, `trigger_refresh`
records every change even with no listing socket attached, and the next listing poll
waits (at most 2 s) for the refresh instead of answering with the old payload, so
Back from a chat shows the new preview at once.

## One listing for the whole app

App holds one `/ws/sessions` while it is on screen, whatever screen that is, and
closes it when it is hidden. The controller reads the first page over HTTP once, names
it to the daemon (its scope and ETag), and is then sent the rows that differ from it
(`src/sessions/index/feed.rs`, `web/src/runtime/listing-change.ts`). Rows a change
leaves out stay the same objects, so an open chat does not redraw for another one.

- **What is held is what the daemon thinks is held.** A change names the page it starts
  from. One that does not fit, or arrives during a read, is not applied: the page is
  read, and the end of every read names the page again, which the daemon answers when
  it is no longer the current one.
- **There is nothing to poll for while the socket is well.** The daemon looks for what
  has no event (a desktop omp that opened a file) with each 20 s heartbeat. The page
  polls only while the socket is down or a read has failed: every 3 s under a list,
  every 9 s beside a chat. Its one other wake-up is the moment a socket that has gone
  silent would show it (45 s).
- **A list says so.** `browseSessions` tells the daemon that a list, or a question asked
  on the computer, is on screen; previews then follow each message. Otherwise a file
  that only grew is listed at most every two seconds. A turn, a question or an owner
  that changes never waits for that.
- **An old chat on screen** (opened from search, or watched) is asked for by name in the
  same page, so it stays in the listing while it is shown (`keepRow`).

`verify-quiet-phone-idle.mjs` and `-busy` count what a phone asks for with a chat open.

"Reply ready" compares two states of the listing. The end of a turn arrives as an
activity frame before the row that says how it ended, so a row older than the state it
shows (`listedState`) counts as undecided until the next one.

## Independent conversation switcher

`SessionSwitcher` queries the controller directly rather than filtering the main
list's loaded page. Its unfiltered recents contain at most 12 sessions plus the
current session; server-backed search returns at most 30. It leaves the main
list's query, project, cursor and rows unchanged. The controller shares listing
validation and authority reconciliation but keeps an independent eight-page cache,
so switcher searches cannot evict the main list's page evidence.

Queries are aborted and fenced when superseded, hidden, closed, covered or bound to
another controller. Obsolete replies cannot replace results, populate the cache or
ingest authority. Loading and request errors remain distinct from an empty search.
When no chats are visible, the drawer shows "No chats yet", keeps its single
bottom New chat action and omits See all. Loading and errors keep the full-list
route available.

## One list for all computers

In the Android app the drawer also holds the chats of the other computers the phone is
paired with, in the same sections and by the same times. A tap brings that computer's page
to the front with the chat open (`openChatOn`,
[a page for each computer](phone-mode.md#a-page-for-each-computer)). A page can ask only the
computer that served it, so the app asks the
others (`bridge/OtherChats.java`, [phone-mode.md](phone-mode.md#other-computers-chats));
`web/src/app/nav/other-chats.ts` reads what it brought and merges it.

- **A computer is where a chat runs, not a place to be in.** The switcher over the list says
  whose chats it holds: **All computers**, or one (`nav/list-scope.ts`). One computer's list is
  the one on its own page, so choosing another computer goes there. Opening a chat never
  narrows the list, and a list narrowed to another computer opens up again for a chat of this
  one. A new chat has its own choice of computer, beside the project; what was typed goes along.
- **The list looks the same on every page.** The computer the phone has known longest goes
  without a name and the others' chats say theirs, whichever page it is. Pins and looks are
  shared (`platform/shared.ts`).
- **A path is a chat of this computer.** Two computers can have a chat at the same path, so
  a row of another one is known by its object (`elsewhere`), never by its path: it is not
  the open chat, it is pinned if its own page says so (`pinnedOn`), and has no actions menu.
- **Unread needs the other page's markers.** They are in that origin's storage. Each page
  hands the app those of its newest 50 chats (`keepSeen`), and the app passes them on
  with the chats.
- **A list that goes on ends somewhere.** While this computer has more chats to load,
  another one's chats older than the last loaded row wait: the next page would go above
  them. One that works or waits for an answer shows at any age.
- **What it does not hold:** more than the newest 50 chats of another computer, their
  messages (search looks at their titles), and their projects.
- **It costs one small question as the app starts or comes back,** and one about every five
  seconds while the drawer is open. A computer that is off, or refuses the phone, takes its rows with it,
  and the computer row says so.
- **A phone app from before this** has no `otherChats`: the list is this computer's alone, as in
  a browser. One without `openListOn` starts again to go to another computer, and its switcher
  has no **All computers** (`keepsPages`).

`verify-one-list.mjs` runs two daemons and goes from one to the other and back.


## Session status: live and running are orthogonal

`live` and running are two independent axes of a listing row (`OmpSessionSummary`;
daemon `src/sessions/index.rs`, web `web/src/app/session-format.ts`):

- **`live`: a desktop holds the session file** (`ownerPid`, a file handle or the
  sidecar), whether or not it is generating. The daemon also sets it for its own
  child mid-turn, so `isOnLaptop` decides "on the laptop" from the owner kind first
  and only then from `live`.
- **Running: a turn is in progress**, by canonical turn evidence (`sessionTurn`),
  which wins over a stale listing `status`.

**INVARIANT: `sessionStatus()` in `session-format.ts` derives from turn evidence and
MUST NOT incorporate `session.live`.** A prior bug aliased `live` to streaming, so
every session open on the laptop read as busy and wore the running treatment.

`web/src/app/session-status.ts` maps a row to the one status vocabulary that rows,
headers, counts and aria labels share, by precedence: Needs you (an open question:
`inboxState` `asking` or `needs`), Working (turn evidence says running), Unread, On
computer (`live`), Idle. A session whose authority is reconnecting and that is not
open on the computer reads Idle rather than gaining a sixth label. If this mapping
changes, check the rows with the UI state capture (`scripts/ui/states/capture.mjs`,
see [ui-review](../contributing/ui-review.md)).

Known `backgroundWork:true` is separate from streaming. An idle chat says that
background work is pending and may resume the conversation, without disabling
the composer. Disconnected or stale authority makes that status unconfirmed;
missing evidence never claims that the work finished.

## One ordered record per conversation

What a chat shows comes from one record per session
(`web/src/runtime/transcript-record.ts`). Everything the phone hears is one change to it:
a page of the session file, the lines the file grew by, the reply being written, a call's
progress, a message sent from here, omp taking a message, a message that came back. The
store's `apply` is the only way in; `messages` and `streamingMessage` are worked out from
the record and never set by anything else.

The record holds an unbroken run of the file's lines, abandoned branches included. Rows
follow the file. After them come the messages omp took and the replies that are not in the
file yet, then the reply being written, then the messages omp has not taken.

- **A page speaks only for its own range.** It is laid over the lines it shares with the
  run, or joined to the end it touches. Rows outside it stay.
- **A page that touches nothing is not shown.** The record notes how far the file goes, and
  a catch-up reads what lies between. When that is too far (more than one page of 200 lines
  if the newest page is there already, otherwise five), a reader at the end gets the newest
  page alone. One who is elsewhere, or starts to scroll while it is on its way, keeps his
  rows, and the jump button leads to the end. The view says which he is (`awaitsNewest`), not
  the last scroll event: a chat that fits on the screen has none, and counts as its end until
  he pulls it down by hand.
- **A byte offset is a hint.** omp can rewrite the file, for example to drop a failed turn.
  The phone names the line its offset belongs to (`/api/history?before=…&id=…`, or
  `after`). The daemon answers from where that line is now (`from`), or says that it is gone
  (`lost`), and the phone reads the tail again. After a `resync` or `poll` no offset is
  trusted until a page joins the run.
- **The branch is worked out over the whole run each time** (`branch-view.ts`), so a tree
  move takes effect wherever the moved turns were read.
- **A reply is one row from its first word to its saved line** (`reply-identity.ts`). Two
  copies are the same reply when the provider's response ids agree, or, until both have one,
  when API, provider, model and start time all do. No two replies of one file share all four
  in 227,000 saved ones. A copy missing any of them is never matched, and a start time on
  its own proves nothing.
- **The saved line is omp's last word.** It replaces the live copy and keeps what only this
  phone saw, such as a call's progress. Later news of the same reply changes nothing.
- **A reply omp did not save goes.** omp keeps a failed attempt out of the file when it
  retries. Its row leaves when the retry starts or the file goes on past it, and stays as the
  turn's outcome when the turn ends there.
- **The window sheds whole pages and never what is on the screen.** Scrolling back reads
  them again.
- **A saved copy is shown as it is.** The chat opens on the rows this phone kept
  (`awaitsComputer`), and nothing further back is asked for until the computer has answered.
  `OpenReveal` would otherwise keep a copy shorter than the screen hidden while older pages
  fill it. A copy from a release that did not note where its rows stand in the file ends at
  offset 0: it is shown, never saved again, and the first page read takes its place. A copy
  brings the lines between its messages along (`TailPlace.markers`), such as a change of
  model: that stretch of the file is not read again.
- **A call's result outlives a cut.** The run is cut at the start of a page, which can fall
  between a call and its result. The first line held then keeps the results of the calls
  above it (`results`), for when their page is read again.

A message omp has not taken yet is in exactly one place
(`projectPendingIntents` in `browser-pending-presentation.ts`): omp's own queue shows it when
it holds it; the queue bar while a turn that answers something else runs; otherwise the
transcript, as what the next reply answers. omp can take a command in other words than it was
sent in. A skill's row notes how it was asked for (`typedText`). For any other words the time
says it: omp makes a message as it gets the prompt, whatever the message waits for then, so a
row made just after the computer had the command is that command's (`madeBetween`). Both times
are the computer's. They also tell two messages with the same words apart. After a restart the
outbox is all there is until
the file has the message, and the bar shows it. A delivered message leaves the bar when its
row arrives, or when its row cannot be among those held: it was sent before everything the
chat still shows and omp's queue no longer holds it, or omp is idle; omp is at work on it
while the reader is too far up for the newest rows to be held; or omp went on with it in a
copy of the chat.

omp's queue lives in its process. A message still in it when the agent dies, or when the daemon
that runs the agent is started again, is nowhere on the computer. The bar then shows it as
Interrupted, with Edit and Discard, once the rows held go past the moment without it. What was
sent in turns that a tree move left behind, or in rows let go while the reader is far up, is
remembered for that (`left`). It stays until it is edited or discarded, where other settled
messages leave the outbox after a day; the outbox keeps the newest 50. A command is not shown so
while a message nobody else sent was written before the agent died, as that can be the command
in other words. Nobody reports the same of an omp in a terminal that exits.

Nor does anybody report that a command handed to such an omp has run when it leaves no message
(`/note`). It waits in the bar as Queued until omp's queue is heard to be without it, for which
the phone asks as the turn ends.

One state is known to be wrong for a moment. When frames are lost in the middle of a turn,
the news that omp took a message can be among them. The message then stands below the reply
that answers it until the phone has read the file again, which it starts to do at once. A
message that is still on its way while omp answers something else looks the same and is more
common, so the phone does not guess.

`web/test/transcript-replay.test.mjs` checks these rules over whole conversations and bad
links; see [testing.md](../contributing/testing.md#web-unit-tests). What it is known to find
still is listed at the top of `web/test/support/replay/replay.mjs`, by what a reader sees.

## The session listing

### The line under a title

`sessionLine` (`web/src/app/session-line.ts`) decides what a row says under its title, and
that most rows say nothing. A chat that waits says its question. A working one says the task
it is on, if its agent noted down a list in this turn, else what the agent last said that it
does (`now.todo` and `now.step`, see [session-state.md](session-state.md)), and never a
command. A finished one that nobody has opened says the first sentence of its reply: the
daemon sends that as `snippet.gist` (`src/sessions/jsonl/gist.rs`), without Markdown, and with
the headline of a reply that is JSON. A turn that was cut short says so instead, because its
last words come from the middle of the work and would read as a result. Opening the chat
takes the line away. `sessionLine: false` in the appearance settings leaves the states and
takes out everything that was said. The watch card says the same of a working chat.

Raw steps would change every few seconds: over four days of real chats, 39% of the current
tool calls lasted under 3 s. In this order the line changed less than half as often.
`e2e/browser/verify-chat-list-lines.mjs` proves it with real agents, and
`scripts/telemetry/report.mjs` counts the quick looks that it is there to save.

### Weekly project filters

`GET /api/sessions` returns global `projects` metadata: the top three exact working
directories by conversation count active in the rolling past seven days, with latest
activity and cwd breaking ties. Ranking uses the full index, not a loaded page or
search result; it refreshes at rolling-window boundaries even without file changes.
The optional `project` parameter filters by exact cwd before pagination and pinned or
live inclusions. Cache keys, cursors and ETags include project scope. Selecting a
chip does not impose a seven-day cutoff on the results: older conversations remain
pageable and searchable.

Cursor pages binary-search the same total order used to sort the catalogue (activity
descending, path ascending), then filter only the remaining suffix. First-page
live/pinned inclusion and global project summaries still inspect the whole
catalogue; this is not an indexed replacement for those operations.

### Response validation

The browser accepts a listing only from an object with an array-valued `sessions`
field and no explicit `ok:false`. A present `nextCursor` must be a string or null;
missing legacy cursors still mean no next page. Every row must be a JSON object with
a string path, and the complete array is preflighted before the first authority
reconciliation. A bad later row therefore cannot leave earlier authority changes
partially installed. These envelope and row-identity checks precede page/ETag cache
writes. They add no path-content restrictions or required optional fields. Authority
and legacy-turn lookups only use own map entries, so string identities such as
`constructor` never fabricate authority from an inherited object member. Existing
authority/activity enum parsers require documented string values without coercing
JSON objects; malformed optional evidence is still ignored rather than rejecting the
listing. Valid empty pages and cached 304 responses retain their existing behaviour.

### Controller lifetime

Session-list reads belong to a controller lifetime. Disposal advances a monotonic
lifetime and the listing generation, preventing old first/older-page promises from
being reused after a controller resumes. Delayed offline hydration, successful
responses and 304s cannot mutate shared state or page caches after retirement;
pagination cleanup cannot release a replacement request's loading flag. Because
store subscribers run synchronously, the lifetime is checked between ingestion and
page/project/error writes, and across the notification boundaries of listing-driven
active idle stream finalization. Other stream callers retain their existing
behaviour. Active-controller reads remain useful across polling changes and session
navigation; credential namespaces, response validation and direct/background error
ownership are unchanged. See the synthetic
`web/test/session-listing-lifetime.test.mjs` and
`web/test/session-listing-reentrancy.test.mjs`.

### Authority ingestion batching

Session-page authority ingestion batches only contiguous passive rows. Both
controller/store active paths keep their single-row notification boundaries. This
preserves active idle stream commits and what store subscribers see of its owner
while collapsing passive notifications. Single and batch routes share the same
ordered revision/binding/retired-daemon/legacy reducer. Batch records and retained
rows use copy-on-write; the temporary path index keeps the first duplicate
occurrence. Evidence normalization is yielded immediately before each reducer step
so receipt and authority clock reads retain their order. Page order, deduplication,
cache, validators and structural guards remain unchanged. See
`web/test/session-page-batching.test.mjs`; the work counts are in
[performance.md](performance.md#session-page-authority-ingestion).

## Model selection and fallback

The configured thinking selector and effective effort are distinct. Verified
reasoning models offer Auto; unverified model capabilities do not invent it.
`thinking_level_change.configured` and owner snapshots preserve the selector,
while native `get_state.thinkingLevel` describes effective effort. A refresh or
model switch cannot silently pin a known Auto selection to High or Low.

Both owner extensions append `omp-pulse-model-fallback` custom journal entries
with the native from/to/role/reason. The daemon never becomes a second writer.
Durable markers use the actual journal entry ID; an unkeyed child event shows
its reason until that receipt arrives. Reasons remain readable after reopening,
and do not promise that the original model will be restored automatically.

Cold metadata reuses the resumable usage fold and its byte budget. A shared,
copy-on-write index retains at most 4096 recent entry IDs and follows parent
ancestry, including native `model_usage.activeLeafId`, rather than abandoned
physical tail entries. An expired ancestor means unknown; live owner snapshots
recover authoritative branch state. Pending folds continue through the existing
visible-chat catch-up cadence and cannot promote ambiguous bounded-tail receipts.
`sessionModelProvenance` tracks file/live ownership independently for configured
thinking, effective effort and fallback. Completed metadata replaces unknown or
file-owned values; passive writers must pass their actual source to the store.
Live controls remain protected while their canonical `sessionModelAuthority`
binding is current. Confirmed replacement/release, including the registry's
advanced-binding owner-scan retirement, releases that protection; disconnect or
same-binding inferred absence does not. An explicit `modelFallback:null` clears
the current fallback without erasing its historical explanation.

Fast modes are service tiers, not reasoning quality: standard, priority and
ultrafast. `/fast status` uses the native printed result because the boolean
`fastModeEnabled` cannot distinguish priority from ultrafast.

Available models are resolved within the requested project. A saturated child pool
may use a fresh cache for that same project, never another project's live owner or
an expired model list. Failure is explicit rather than offering unrelated choices.

## Session usage meters

Listing rows carry three optional, never-null fields for the context and cost meters
(the ring in the chat header, session-row meta line): `costTotal` (USD, the sum of
every `usage.cost.total` in the file across assistant messages, `model_usage` records
and `task` results, omp's own session-cost rule; present once the whole file is
folded, `0` allowed), `ctxTokens` (the latest completed assistant measurement or
newer compaction's `tokensAfter`) and `usageThrough` (entry id of the newest
assistant message the total includes). Compaction without a valid token count
makes context unknown. History loads in pages, so only the daemon can total a
long session.

`src/sessions/jsonl/usage.rs` folds a file forward and stops at a line boundary
sealed by a hash of the 64 bytes before it; the index memoizes the tally in a
`FileMemo` by (mtime, length) and, when the stamp moves, resumes from the sealed
offset (an appended turn costs its own bytes; a shrink or seal mismatch restarts).
Listing rows, history and passive state reuse this fold under a 16 MiB budget per
read. An unfinished fold omits totals/configuration until a later refresh finishes it.

The chat adds held assistant turns after `usageThrough` to `costTotal` (all of them
when absent, none when that entry is not held), so a turn that finished after the
row was computed counts once. Row context % is a live child's `ctxPercent`, else
`ctxTokens` over the window cached from the model catalogue, else omitted.

Compaction boundaries invalidate earlier assistant measurements and live
percentages. An owner percentage survives only when its measurement began after
the boundary, in the owner's clock; an older settings response cannot restore it.
Metadata-only appends advance the timeline revision, repainting the compaction
summary without fabricating a message or changing session spend.

Whole-session cost includes discarded contexts and other branches. Native
`get_session_stats` separately supplies current-context cost. Without owner access
the loaded-message counts are partial, and unavailable totals are not zero.
When omp reports Copilot AI credits, the Usage sheet displays them separately
from dollar costs. Missing billing reports make a known charge a lower bound.

## Workspace tabs

Changes, Files, Agents, Tasks (todo and timeline) and Terminal are tab contents of
the workspace panel (`web/src/app/tools/index.ts`), each
`({ sessionPath, active })`. The panel lazy-mounts a tab on first visit and keeps it
mounted; `active` replaces the old sheets' `open`, so every
read/page/branch/action generation that was fenced on close is now fenced on hide
(`active` false), session change and unmount. Tabs draw no header and scroll inside
their own `ScrollArea`.

Project file routes require the recorded working directory to exist. Missing or
absent directories return `project_folder_unavailable`; listing, mentions, reads,
raw downloads, saves and catalogues never substitute HOME. Files offers Browse
home explicitly, labels its absolute location as outside the conversation's
project, and clears that opt-in when the conversation changes.

Blocked todo entries keep their native status and blocker reason in the chat
checklist, expanded board and current Tasks view. Rewind resolves current labels
across the journal, carries only retained targets and repairs parent links around
discarded label receipts; the source file remains untouched.

Agents and Tasks act on the open chat (jump to an entry, open a branch, draft an
agent reference). The chat publishes those (`web/src/app/chat/workspace-actions.ts`) through
`useProvideWorkspaceHost` (`web/src/app/tools/workspace-host.ts`); with no chat the tabs degrade instead of
failing. Jumps call `closePanels()` then `host.jumpTo`, which owns the scroll and
its late-jump fencing. The tabs replaced per-feature sheets, and with them their
lazy-chunk boundaries and opener/focus-return latches: a panel tab has no opener to
return focus to.

Timeline navigation asks whether to summarise the branch being left. The owner
performs the native tree operation; cancelling or stopping its question or
summary leaves the selected branch unchanged. Successful moves reload canonical
history and offer returned editor text through the prepared-draft inbox.
Historical question rows retain their original answers and raw result IDs.
Re-answering creates a sibling answer and resumes from it; the earlier answer
remains available on its original branch, including after an owner restart.

Planning uses the owner's configured planning role and explicit reasoning level
without rewriting model-role settings. Exiting restores the original model,
reasoning and tools. Approval offers configured execution roles and stops the
planning loop before implementation: the native abort-cleanup promise must settle
before applying the selected executor and dispatching one synthetic prompt.
An idle flag alone is insufficient because native cleanup can still restore an
earlier reasoning setting.

An unset/inherited reasoning setting is a real restoration target, not a missing
override. Same-model planning must clear its temporary explicit level on exit;
execution without an explicit override inherits the restored setting. Deferred
model switches retain this distinction through approval and cancellation.

Fresh-context approval creates a native session in the same journal directory,
copies its local plan artefacts and starts exactly one implementation prompt
containing the approved plan, not the rejected planning discussion. A private
handshake fences ordinary commands while the daemon moves the existing writer
and owner declaration to the actual destination. The source-scoped follow event
only moves a client still viewing that source; pending text, file and photo
draft writes finish first. Source drafts remain separate and are never sent
automatically. Keep-context and compact-context approval retain their native
behaviour; compaction chooses its own model before the selected executor starts.

Retained workers use neutral `Parked` status. They contribute neither working nor
attention counts, even when older transcript progress still says pending.
Explicit `awaiting_input`/`needs_input` reports show `Needs you`; ambiguous
`waiting`/`blocked` words alone do not establish a question.

`SessionSettingsSheet` and `FileViewer` remain one-step sheets. Session settings
bound their first read at 12 s and then offer Retry, so a session whose agent is
still starting never leaves "Loading settings…" spinning.

Changes shares chat's diff renderer and `Wrap lines` control. Its toggle applies
to every expanded file without altering copied diff content.

Unresolved conflicts come from Git's unmerged index states (`DD`, `AU`, `UD`,
`UA`, `DU`, `AA`, `UU`), not from conflict-marker text. Full and summary endpoints
include index-only conflicts; refreshing after staging clears only resolved rows.
Recorded edit results retain every per-file diff, including additions, removals
and moves. Ordinary `read` output remains literal even when it contains `+`, `-`
or a complete Git patch header.

Changes also offers file notes and notes on added, removed or context lines.
Notes retain the exact patch, old/new coordinates and original code under the
device credential and conversation. Refresh never moves them: changed or missing
snapshots become stale and must be removed and recreated before preparation.
`review-notes.ts` bounds storage to 100 notes and 2 MiB per credential; storage
failures preserve the existing saved bytes and keep editor text recoverable.
Clearing offline data clears these notes, not repository files.

Prepare review rechecks current changes and durably prepares the native `/review`
command through the existing prepared-text inbox. Notes and captured code use JSON
strings so native review whitespace normalisation cannot change their contents.
Existing composer text and photos remain untouched; only Send submits the review.
Saved notes remain available afterwards. Session, credential and view changes
invalidate late preparation; a failed inbox write leaves the prior draft intact.

File editor drafts retain exact text and their original conflict baseline across
Close, Escape and remount. They are scoped by origin, device credential, session
and file; explicit Cancel/Reload discards only the current draft. Confirmed saves
clear only the submitted edit lifetime, preserving newer typing. Storage failures
retain text in memory with a warning and prevent update reload until durable.
Clearing offline data clears those drafts, not files on the computer.

`POST /api/file` requires `expectedContent`: the exact original text for an
existing file, or `null` for create-only. Missing preconditions return HTTP 428;
invalid preconditions return 400. A changed or missing original, or an existing
create-only destination, returns 409 with `code: "file_conflict"`. The editor
keeps both its text and original baseline on conflict, including after reopening;
loading the latest version requires explicitly discarding that draft.

Pulse serialises saves from path resolution through comparison and commit.
Existing files use same-directory staged replacement, preserving mode bits;
create-only publication never replaces an existing destination. Staging and
replacement change the inode; open descriptors, hard-link aliases and extended
metadata are not preserved. The request cap accommodates both 1 MiB texts and
their JSON escaping. This is version checking, **not** filesystem compare-and-swap:
an external editor or agent that does not share Pulse's lock can still write
between the server's final comparison and replacement.

Reply links using `local://` and `artifact://` open a read-only file sheet with
the originating conversation captured when tapped. Navigation cannot retarget
that open reader. Local files resolve within that journal's `local` artifact
directory; numeric saved-output IDs resolve only within the same journal's
artifact directory, never another session. Line/range/raw selectors are retained.
Traversal, foreign symlinks, missing files and unknown agent origins fail visibly
instead of opening external applications or guessing the active conversation.
Previews and downloads are bounded to 1 MiB; oversized downloads are refused.

## Rich blocks and charts in replies

omp offers its `:::` blocks only to its own terminal, so
`extensions/omp-pulse-child.ts` appends the vocabulary to the main agent's system
prompt (constant text, to keep the prompt cache). `web/src/domain/rich-blocks.ts`
splits an assistant reply at its outermost blocks with omp's own closer rules and
`components/rich-blocks.tsx` draws them; every Markdown run between them still goes
through Streamdown. A reply without a block takes the single-document path it
always did. While a reply arrives, a half-typed marker is withheld. Notifications
and chat-list snippets drop the markers (`jsonl::without_block_markers`), and so does
read-aloud.

`web/src/domain/table-chart.ts` decides which tables also draw as bars: figures of
one unit per column, or per row for a `Metric | Before | After` table. It parses
numbers only to size the bars; every figure is shown as written. The chart opens
first only when it holds every cell. The table stays mounted beneath it, because Copy
reads its cells.

## Attached files

omp's prompt channel carries text and images only. A PDF therefore goes to
`POST /api/attachment?session=&name=` (raw body, 32 MB, `src/server/http/attachment.rs`),
which saves it in the conversation's own `local/` folder without ever replacing a
file. The draft then holds `Attached file: [name](local://name)`, shown as a
removable row, and the agent reads that address. A retry of the same bytes reuses
the saved copy. A new conversation has no folder yet: its PDFs wait in memory and are
saved between creating the conversation and sending the first message. Text files
join the draft as fenced blocks.

## Run screenshots and daemon images

A run shows only its newest tool screenshot in the chat flow, plus any the reply that
continued it names by file (`summarizeRun` with the timeline run item's `reply`) and
any image the agent posted itself. Every other screenshot renders with its step when
the run is expanded, so each photo appears exactly once. Inline and step screenshots
are capped at `min(66%, 16rem)` wide.

SVG diagrams are images, not part of the app document. A complete `svg` code
fence or SVG file can be previewed without interpreting raw HTML in a reply.
Streaming fences and partial file reads stay source-only. A Markdown image or
a simple `<img src="…" alt="…">` in prose uses the same image viewer. A path like
`ui-audit-captures/screen-dark.png` is relative to the session's project folder
on its computer, not the phone's browser URL. Local images must be embedded in
the session transcript. Other HTML and code examples remain text.

For a picture hosted on a different computer, **Save image to conversation**
asks the session's daemon to keep a private copy. The host must be explicitly
approved on that daemon. Reading a saved copy does not contact the source
host; the original URL can expire or the phone can leave its tailnet.
The copy lives on the daemon, so the phone still needs access to Pulse.

Generated-image results are not deduplicated as screenshots: every call retains
its own ordered image slots, even when two calls return identical bytes. Unavailable
slots stay visible. Inline retention is bounded to 8 MiB per image and 16 MiB per
call. Shell rows and expanded output distinguish reported exit codes, timeout,
cancellation and unknown status; stdout that resembles JSON is not exit metadata.

`ImagePart` reads a `blob:sha256:` image only once an IntersectionObserver (rooted at
`.chat-scroll`, 150% margin) reports it near; without IntersectionObserver it reads
at once. A 400/404/410 shows "Image is no longer available"; anything else shows
"Waiting for the connection…" and retries after 2, 5, 15, 30 then every 60 s, on
`online`, and whenever the session socket opens
(`web/src/runtime/daemon-reachability.ts`), which also retries missing images in case
a restarted daemon has them. Manual Retry stays. `/api/blob` answers a full 64-hex
hash with `Cache-Control: private, max-age=31536000, immutable`; a shorter prefix is
not cached. No size travels with a picture, so the first time it holds a 4:3 tile and
glides to its own height once it has loaded, usually before it is on the screen.
`image-sizes.ts` remembers the size of the last 500: from then on tile and picture have
the final box from the first frame, and nothing under them moves.

**The pictures of a run** stand under its head in a grid of three, each in a box of 144 px
whatever its shape: a phone's screen fills it from its top, a wide one shows whole. Six fit,
and past that five and a "+N" box. A strip's height is known before any picture loads.

**One viewer per chat.** `PictureSet` holds the viewer for every `ImagePart` inside it, and a
sideways swipe (or an arrow key) goes to the next picture of the same turn, also to those
behind "+N": they stand in the page as `hidden` rows, and load as the reader comes near. A
picture goes by its `src`, not by its row, so one that the reply shows again counts once, and
the viewer stays open when its row gets a new key. A picture from a live event is a `data:`
URI and the saved one a `blob:sha256:`: those are two, and the viewer closes between them. An
`ImagePart` outside a set (a file, a plugin) is a set of one. The viewer takes `touchmove` for
itself: with `touch-action: none` alone, Chromium took a flick that closed it for a scroll
still running, and spent the next tap on stopping that.

## Files an agent made

An agent's results are files: a report, a spreadsheet, a chart, a model. The
phone reads them itself instead of sending the reader back to the computer.

**What opens.** `web/src/domain/file-kind.ts` maps a name to how it is read.
`FileViewer` draws a picture, PDF, Word document, workbook, STL model or video
from its bytes (`RichFileView`, `GET /api/raw`), and Markdown, SVG and CSV from
their text with a **Preview | Source** switch. Anything else is text, or a
binary file with Share/Download as the way out. Each reader under
`web/src/app/tools/viewers/` is its own chunk, loaded by the first file that
needs it: pdf.js alone is larger than the chat screen.

**A document is untrusted.** It is drawn on the page that holds the pairing
token, so no reader turns a document's text into HTML. The Word and Excel
parsers return data that React draws, a link survives only when it is http(s)
or mailto, a picture is an `<img>` over a blob URL, and pdf.js runs in its own
worker without scripting. Declared sizes are checked before a zip is unpacked.

**What is left out, on purpose.** A Word document is reflowed to the phone's
width: page layout, headers and footers are dropped. A sheet is its first 2,000
rows and 100 columns, and a formula saved without a result (which is how
openpyxl writes them) shows as the formula. PowerPoint and the old `.doc`/`.xls`
formats are not drawn. Every reader keeps Share, so the original is one tap away.

**Paths that open.** A path in prose or in backticks, a Markdown link to a
local file and a tool's path all open the same viewer. Inline code has to be one
file path and nothing else (`isFileCode` in `markdown.tsx`); links are told
from web addresses by `filePathFromHref`. Inside a Markdown document, links and
pictures resolve from the document's own folder (`DocumentFolder`).

**Files outside the project folder** open read-only when the conversation names
them: the exact path in a user or assistant message, or the target of the
agent's own `write` call (`src/server/http/files/readable.rs`). Tool output,
thinking and a longer path that contains this one grant nothing, and a link
inside the project that leads out of it is refused even when named. Saving is
always confined to the project folder.

**The list under a reply** (`web/src/app/chat/MadeFiles.tsx`) offers what that
turn produced. The reply's named result files are candidates, and
`POST /api/file-info` says which exist and when they changed: only a file
changed since the turn began is offered, so a mention is not mistaken for a
result. Files the agent created with `write` count without being named. Source
code stays in "Edited N files".

A file that a script made is found by its time. `POST /api/changed-files` names
the result files in the chat's folder that changed while one of the turn's own
commands ran, by the transcript's times and not the phone's. That is a guess
unless a command names the file, so its row says "Changed by a command",
and when another chat of the same folder was at work in those minutes only named
files are reported. The phone asks once for each reply, when it has been near the
screen for a moment, and only when a command could have made something
(`mayMakeFiles` in `web/src/domain/checks.ts`). The answer is kept, so later
visits only ask whether those files are still there.

## What a turn checked

The line above a finished reply's footer (`web/src/app/chat/TurnProof.tsx`) says
which checks the turn ran and how they ended. `web/src/domain/checks.ts` reads
them from the turn's tool calls and never from the reply: an agent's "all tests
pass" is the claim, not the proof. It takes each command apart as a shell does
(`web/src/domain/shell.ts`), so a check is found behind `cd web &&`, variables
and pipes.

- **How it ended** is omp's own record: the exit status of the call, and for a
  script the status of each command in it, which the daemon keeps from omp's
  trace as `details.commands`. Without that, `cargo test | tail` ends like
  `tail`, and its result is unknown rather than passed.
- **The last run counts.** The same command in the same folder is the same
  check, so a failure that a later run put right is gone.
- **Out of date** is a check from before the turn's last change to a source file.
  It is not counted as passed. After a command that changes files in ways it does
  not show (`cargo fmt`, `git checkout`), files "may have changed".
- **In the background** a check runs until omp's `job_result` entry, whose status
  and output replace the "now in the background" the call returned with.
- **Agents it started** keep their own transcripts, and their checks are not
  counted. A turn that edited code and only started agents says "No checks ran in
  this chat".
- **A turn cut by a page** proves nothing by the part on the phone. The rest
  comes from `GET /api/turn-work`: the turn's calls and results without what they
  printed. A turn too long for that shows no line.

**Nothing moves when these arrive.** `UnderReply.tsx` keeps room for an answer
from the moment it is awaited, and an answer never changes the height of what is
on screen (`useHeld` in `under-reply.ts`). Too many files for the room become
"Show 5 files", too few leave it blank. The list takes its own height once it is
out of sight, where the transcript viewport holds what is read, or when the reader
opens it. The files stand below the footer so that a room left blank reads as the
space before the next message.

## Commenting on a result

A viewer can point at one place in what it shows and put a line about it in the
message being written: a spot or a box on a picture or a PDF page, a cell, or a
paragraph or table row of a Word or Markdown document. There is no second way to send. The
composer publishes its draft to the viewers (`web/src/app/comments/comment-host.ts`)
while a message can be sent from that chat by that device, and a viewer asks for
the draft of the conversation its file was opened from. A chat that is held by a
terminal, a read-only device or an agent's own transcript therefore shows no
Comment action. Neither does a picture shown straight from another website, whose
pixels cannot be read back.

**In the draft** a comment is a reference like a quote: ordinary text, held as a row
while the page lives (`use-result-comments.ts`, `CommentRows.tsx`). `commentText` in
`web/src/domain/result-comment.ts` writes it: a number, the path as the agent knows
it, the page, cell or paragraph, and where the spot is. The number is unique in the
draft and is also what the mark on the picture says, so the text never depends on
the order of the attachments. It is read from the draft's own text, which still
counts after a reload has turned the rows into paragraphs. The rows themselves
survive opening another chat and coming back.

**The marked picture** goes through the ordinary photo intake: the same size limit,
eight-photo limit, tray and outbox. Comments on one picture share one copy, drawn
again from the unmarked original whenever one is added, moved or removed
(`AttachmentDraft.redrawImage`); Send waits for that, or the message would carry a
mark whose comment is gone. A spot is kept as fractions of the picture, so a mark is
in the same place whatever the zoom, and whatever size a PDF page is drawn at.

**Gestures.** `ImageViewer` keeps tap, double-tap, pan and swipe for looking. While
commenting, one finger only ever means a place (a tap is a spot, a drag is a box) and
two fingers zoom and move. A tap is taken from the click, not from the finger's
release: the words open where the finger was, and the click that follows a release
pressed whatever of theirs was then under it. Back closes the words, then
commenting, then the picture. A viewer opened from a file's own Comment button
closes with Done, since it was never opened to look.

## Watching a chat

**Watch** (the menu of a held row) keeps one chat on screen in a corner
of the others: its current step and time, its last words, and Done, Stopped
early or the question it is waiting on. `WatchCard` opens no connection of its
own; everything on it arrives with [the listing](#one-listing-for-the-whole-app). A
drag moves it to another corner, a tap opens the chat, and it survives a reload
(`watched-chat.ts`). While it is up, that chat's "Reply ready" toast stays quiet:
the card already changed.

## Page links: localhost and HTML files

An agent's links often mean its own computer: `http://localhost:5173`, or a
report it wrote to `/tmp/report.html`. Opened as an anchor on the phone, the
first loaded the phone's own localhost and the second nothing.
`web/src/domain/page-link.ts` classifies them, and a transcript (anything under
`SessionResources`) opens them in `PagePreviewSheet` instead:

- a Markdown link or autolink to a loopback host with a port of 1024 or more
  (`localhost`, `127.x.x.x`, `0.0.0.0`, `[::1]`), keeping its path;
- a link, `file://` URL or path chip naming an `.html`/`.htm` file;
- inline code that is wholly one of those (bare text needs a folder, so
  `index.html` alone stays code).

A path to any other file opens the file viewer ([above](#files-an-agent-made)),
and outside a transcript the links stay ordinary anchors. Chat settings' **Preview localhost** opens
the same sheet with no target, as a port picker: one route for both.

The sheet asks the daemon for a capability path (`src/server/http/preview.rs`):
`POST /api/preview/session {port}` for a dev server, `POST /api/preview/file
{session, path}` for a file. A file inside the project folder is granted with
the project folder as its root, so `../assets/app.css` still loads; a file
outside it opens only when the conversation names it, by the same rule as any
other file, and its own folder becomes the root. A folder grant serves web file types only,
never a hidden name or a symlink out of the root, and refuses data files
(JSON, CSV, text) when the root is the filesystem root or the home folder.
Every `/p/` response carries `Content-Security-Policy: sandbox`, so a page is
opaque-origin in the sheet's sandboxed iframe and in its own tab alike, and
can never read the pairing token. A dev server's live reload does not work
through the proxy: it forwards plain HTTP, not WebSockets.

## Unconfirmed file-save outcomes

`FileViewer` preserves its local destructive-alert treatment when a dispatched file
POST rejects: "Couldn't confirm the save. The file may have been saved; check it
before trying again." Successful-status unreadable JSON already uses that wording.
Preflight failures stay distinct because no write was dispatched. Neither outcome
advances the submitted baseline or shows Saved; typing during the request retains the
latest draft. Existing owner/generation checks reject obsolete outcomes after
cancel/reedit, path or session change, reopen and unmount.

No automatic retry is added. Pending POST/body reads can remain pending
indefinitely. An explicit retry retains the same original baseline: if the first
write committed different text, the retry conflicts rather than overwriting it.
Transport failure still proves neither write failure nor old-file integrity.
`web/test/file-edit-owner.test.mjs` covers draft/baseline retention and obsolete
outcomes; the disposable-daemon file-write checks exercise real stale and
concurrent HTTP saves. Admission bounds are in [io-bounds.md](io-bounds.md).

## Workspace operation ownership

A composer shell command keeps its draft until the Terminal admits execution.
Busy or unavailable terminals reject it rather than consuming or queueing it;
leaving the originating chat before admission cancels the hand-off.

Side-question asks and history are fenced to their session, credential and view
visit. Late replies cannot retarget the shared side-question store or unlock a
newer question.

Bare and focused `/compact`, the compact pill and Session settings share one
credential/session-owned operation. A lost acknowledgement leaves an uncertain
status and blocks another compaction while read-only observations reconcile it.
Acknowledged completion, a context/token drop or an observed compaction end can
settle it; merely reopening a sheet does not retry the mutation.

Notification links are retained during pairing and native credential hand-off.
The newest notification replaces the boot destination; readiness opens it once.
Back cancels a pending destination.

New-session and fork results refresh session discovery even if their originating
visit has ended. Navigation and prepared editor text additionally require the
same visit, navigation request and credentials; returning to the same session
does not revive an old operation.

Task mutations recheck the current row and its exact text before optimistic
changes or dispatch. Native `/todo` targets text rather than row identity, so
blank, padded, stale or case-insensitively duplicate names are refused instead of
risking a different task or an entire board.


## First-message draft ownership

The new-session composer keeps its text and image previews until the durable
outbox accepts the complete first message. `StartSessionError` says that it did not:
the draft stays on the new-session screen, and Retry reuses the chat that already has a
name, and its project. After enqueue, the outbox owns recovery and the chat opens
without manufacturing another sendable copy of the message.

**Send waits for nothing but this phone.** `NewChatName` (`runtime/new-chat-name.ts`) has
the name of the next chat before Send is tapped, asked for when somebody starts to write.
The message goes into the outbox and the chat opens with it as its first row
(`openSession` with `isNew`): there is no history to wait for, so no opening curtain. The
same holds without a connection. Without a name in hand, Send asks for one first. A name is
given out once, also when a late answer brings it back, or two chats would share a file. A
computer that lacks `named-chats-v1` would start an agent for every request, so it is not
asked. Until an agent has the message its words are on this device only: the drawer lists the
chat under them (`sessions/waiting-chats.ts`), as the daemon has no title for it yet or has
not heard of it.

While selected images are decoding, pointer, keyboard and empty-session
send actions are blocked. The toolbar shows Preparing images; sending becomes
available after the prepared images have joined the draft.

## Complete-message resend ownership

**Edit** in the transcript, a refusal or the Tasks timeline opens one editor
separate from the chat draft. Only Send creates a branch. The daemon copies the
ancestors of the selected user entry, excluding the entry itself. The editor
sends the revision to that branch as a prompt, even when it starts with `!`.
**Send again** appends the original message to the current conversation instead.

The timeline shows a preview, not the full prompt. For an unloaded turn the
client requests one history entry ending at the row's `endOffset` and checks
its raw entry ID. A stale offset or missing ID stops the edit. Reading the
entry does not move the active branch. Try again is available only when the
client has the live end of the transcript.

Edit and Send again resolve all original photos through
`web/src/runtime/message-images.ts` before enqueueing. Inline data and authenticated
blob references are supported, including photo-only messages; unavailable bytes
prevent both a partial prompt and branch creation. The failed-turn retry uses the
same loader.

The editor retains its text and photos until `sendPromptDurably.onSaved` transfers
ownership to the outbox. It then closes, even if delivery or accepted-receipt
persistence fails: recovery must use the saved command ID, not another editable
copy. If Edit creates a branch but enqueue fails, an explicit retry retains that
branch. Session, credential and editor-generation checks fence obsolete actions.

Taking a queued message back merges its text and photos with the destination
draft, including unsynchronised editor input. Recovery captures the originating
credential/session and never sends automatically; offscreen recovery joins the
same serialised attachment owner used by hydration, intake and send cleanup.
Over-capacity photos remain recoverable, but Send refuses the oversized message.

The withdrawal response keeps each message's text and photos together in
`messages`, in steering-then-follow-up order. After hydration and earlier intake
finish, recovery maps each message's `[Image #N]`/`[Video #N]` labels and matching
`attachment://N` links to its photos' destination positions. Existing draft
references and references outside that message's photo range remain unchanged.
Persisted recovery IDs locate already-restored photos on retry or reload, so
numbering does not drift and photos are not duplicated.
This grouped withdrawal contract requires protocol 4 on both sides; deploy the
daemon, web client and native outbox's protocol metadata together.

Saved-outbox Edit first reserves the exact intent against dispatch. The native
and browser stores remove it only after draft text and photo persistence succeeds.
An unconfirmed transfer stays reserved for retry or explicit discard. While that
reservation exists, new sends and local commands in the same
conversation refuse before clearing the recovered draft; other conversations
remain usable. Edit again finishes removal, and explicit discard releases the
source. Dispatch claims and edit reservations are checked atomically, including
when Web Locks are unavailable.

Recovery identities use the reservation token, not a browser-only row identity.
Browser-to-native import retains that token and its non-postable state, so an
upgrade cannot send a message being edited. Native schema version 4 adds an
`edit_token` without replacing existing queues.


## Agent conversation to main-session draft

The child retains at most 256 bounded agent metadata records for its current
binding, not their transcripts. Newer lifecycle events outrank stale roster
responses, including empty responses. Completed rows remain readable without
running counts or live controls. Reading does not create a new owner, and the
registered transcript path must still exist and match the reader's identity.
Back and reopen retain access while that owner and registration remain available.

Eligible desktop agents also offer a direct follow-up, separate from the local
draft action below. This uses the authenticated, identity-fenced desktop link
route; it never sends through the main chat or starts a fallback child. Refused
or unconfirmed text remains available; see
[desktop integration](desktop-integration.md#subagent-roster-transcripts-and-direct-follow-ups)
for the native host limit.

The selected agent conversation offers "Discuss in main chat". This is a local draft
action: the Agents tab passes a typed stable agent reference through the workspace
host to ChatScreen's current Composer handle. Composer appends through its
revision-aware setter, retaining text bytes, attachments and selection. Newly
generated reference suffixes appear as compact named rows while the exact
ordinary-text draft remains authoritative. Empty drafts show a reference row and an
empty editable field at caret zero. Details exposes the exact block; Edit full draft
and restored or remounted drafts reveal full text; comments on a result keep their
rows until the page is reloaded. No prompt or agent command is emitted. Send remains
the deliberate delivery boundary.

The tap rechecks current session, roster identity and ownership/source facts before
changing any draft. Desktop references require the roster connection binding,
avoiding preparation with an incomplete identity while its read is pending. Stable
identity includes source, ID, creation time when present and desktop connection ID;
display-name changes do not defeat deduplication. Deduplication checks the current
draft, so deleting a reference permits adding it again. A leading slash-command draft
is refused visibly without modification to avoid changing command arguments. Normal
Back and sheet close keep their focus and navigation behaviour.

`web/test/agent-response-journey.test.mjs` composes the actual session listing,
ChatScreen, sheet, transcript and Composer with synthetic services. It proves the
local prepare/send boundary and interruption handling, not daemon delivery, browser
layout or handset acceptance.

## Offline history cache

`web/src/runtime/offline-cache.ts` reads and deletes tails by their credential-scoped
key. Saving and pruning share one IndexedDB readwrite transaction: retained tails
stay in place, evicted keys are deleted, and only the saved tail is put. This
prevents two views from committing stale whole-store snapshots over each other. An
expired read conditionally deletes the `savedAt` version it observed, not a fresh
replacement. Tails expire after seven days. Saver keeps four chats and 1 MiB,
Balanced 24 and 24 MiB, Max 48 and 48 MiB. The chat count applies to one
credential and the byte budget to the origin. The transaction-owned metadata
index supplies pruning metadata; a missing index falls back to a cursor scan.
Idle-writer cleanup does not alter this storage path.

Android saves the newest page of the 20 most recent chats per paired computer,
putting pins on the first page first. Saver does not fetch unread chats. Each
page reads with its own credential, one chat at a time. It uses the same branch
and message rules as opening a chat but does not mark the chat seen. A delayed
read can replace only the copy it started from. The app shares a small index of
the saved titles across pages, not the messages or pairing credentials. Each
page writes this under the empty key alongside the existing read markers in
`keepSeen`. Android removes the directory on Forget. A refusal from the
computer hides its chats even before the copies expire. The
**Available offline** filter uses what reached storage, not what the phone
asked to read. Clearing history also clears this index and stops these reads
until the next start. The directory can also say a message is still on this
phone or needs review. A send that stopped because the conversation changed
puts the chat under **Needs you**. Neither the message nor its receipt goes
to the other computer's page.

Cached tails also retain the latest context boundary, including an unknown
post-compaction token count. Generated-image slots survive without inline image
bytes, and blocked tasks retain their reasons. Old tails without a boundary remain
readable; there is no cache-version cutover or wholesale deletion.

The tail coalescer's module-global writer state expires after its current two-second
idle window. A pending trailing write cancels idle cleanup; flushing it starts a new
window. Cleanup is timer-token and writer-identity fenced, and clearing cancels both
timers. Storage completion cannot retire a successor. This changes only scheduling
lifetime. The measured effect is in
[performance.md](performance.md#bounded-architecture-microbenchmarks).

## Hidden pages arm no timers

Every periodic loop in the web client starts through
`web/src/runtime/visible-interval.ts` (`startVisibleInterval`), which clears the
interval when the page is hidden and starts a fresh one when it is shown. The loops
used to keep ticking while hidden and early-return, so a backgrounded phone WebView
woke once per period for work nobody could see. Clocks pass `tickOnShow` so a label
is right as soon as the page shows; polls that already refresh on
`visibilitychange` do not, so a show costs one fetch, not two.

- The conversation controller's offline ticker (1 s; how rarely it goes to the network:
  [delivery](delivery.md#when-the-phone-asks-how-a-message-stands)), stale-socket watchdog
  (15 s) and liveness probe (30 s) run only while visible. The probe used to reopen a stale
  socket from the background; a hidden page now reconnects nothing, and the visible
  resume revalidates and reconnects.
- `/ws/sessions` is closed on hide, and nothing polls for the list. Showing the page
  reads the list once and dials again.
- The visibility frame goes out on every hide and show, and on every socket (re)open
  while hidden (the daemon counts a new socket as visible). A page that returns decides
  first whether it keeps its socket: said on one that it is about to replace, the daemon
  would bring that one up to date for nobody.
  The daemon stops tailing a session file when only hidden viewers remain, and stops
  sending the reply as it grows. When the page reports visible again it sends the lines
  that were saved meanwhile as `entries` and the reply as `live`; where some of that was
  lost, one resync. A resync that meets a hidden page is owed to the visible resume,
  which runs it through the resync path (coalesced with the cooldown, never dropped).
- The Android native outbox pushes `{"event":"outbox-changed"}` instead of being
  listed every second ([delivery](delivery.md#the-android-native-outbox)); the page
  lists again only while visible. Until a bridge reply carries `changeEvents` (an
  older APK never pushes) it keeps the old visible-only 1 s / 5 s poll.
- `html[data-hidden]` (set from `visibilitychange` in `main.tsx`) pauses every CSS
  animation; reduced motion already ends them after one pass.

Not converted: dictation's elapsed clock and the QR camera scan, both
user-started activities.

## HTTPS is a feature, not a detail

A plain-HTTP origin is not a secure context, so dictation, the service worker and Web
Push are ALL unavailable on it. The daemon therefore detects its tailscale serve front
door once at startup (`tailscale serve status --json`) and publishes it as
`httpsOrigin` in `/api/status`; the phone uses that to name the real address and
offer it as a single tap that carries both the token (the new origin has its own
localStorage) and the open session. The microphone button previously carried a
hardcoded tailnet URL, which was wrong on every other install, and pinned a red
error line above the composer for the whole session. Availability is a standing
property of the environment, so it lives on the control; the status line is for
things that HAPPEN. Setting up HTTPS is covered in
[networking](../user/networking.md).
## The transcript viewport has one owner

`web/src/components/ai-elements/transcript-viewport.tsx` owns every write to the
transcript's scroll position, and one method in it, `settle`, does the writing.
Consumers use `useTranscriptViewport()`; nothing else may set `scrollTop` or call
`scrollIntoView` on the transcript.

The view either follows the newest message or the reader is reading. Both are
expressed as an anchor: one block of the transcript, and where on the screen its
top edge was last painted. The anchor is the paragraph (not the message) at the
reading line, two fifths of the way down, or the thing the reader asked for last:
a fold they tapped, a message they sent or jumped to, the place they left the chat
at. `scroll-anchor.ts` finds that block, finds it again after its row was drawn
afresh, and turns it into an address that survives a visit to another chat.

`settle` runs once in each frame in which something moved, inside a
ResizeObserver callback: after layout, before paint. Whatever changed the scroll
position since the last frame was the reader. Whatever moved the anchor besides
that was layout, and that much is written back in the frame it happened in. Then
a following view goes on to the end.

`LoadEarlier` and `LoadLater` only decide when to fetch, 1,200 px and 2,400 px ahead.
What a page does to the position is nobody's business but `settle`'s.

- **Nothing moves under a finger.** Not the follow, not the keyboard, not a jump
  the app was asked for a moment earlier. What arrived meanwhile is caught up with
  when the last finger that came down on the transcript lifts. One on the composer
  holds nothing, nor does one in a chat that is still behind its opening curtain:
  there was nothing under it to see, and the chat came up 7,000 px from its newest
  message when the computer's page had landed meanwhile. Its tap is for nothing
  either (`CURTAINED`).
- **Following** ends with an upward scroll, wheel, drag or key, a mouse
  selection, a tapped fold, a jump or a send. It returns when the reader's own
  scroll ends within 24 px of the end, or through `follow()`. The separate 70 px
  `nearBottom` controls UI, never following.
- **The scroll area has a floor.** The browser clamps the scroll position by
  itself when content gets shorter, in the middle of a layout, and the event for
  it looks like the reader's hand. A one-pixel element after the content (`reach`)
  stands at the old end until `settle` has decided where the view belongs. The area
  only grows when the view is being moved there. A phone's scroll position is a
  fraction of a pixel, and an area rounded up from it had room for a fling to carry
  the view along, a little further every frame.
- **Keyboard and composer.** They keep the bottom edge of what is on screen, after
  covering whatever blank room there is. A sent message or a jumped-to row keeps
  its distance from the top instead. A turned phone keeps the reader the same share
  of the way down their paragraph, or down whatever stood nearer to the reading line:
  five folded turns are as far apart on a screen half as tall, and with the message
  above them brought nearer the one being looked at was gone.
- **`hold(target, offset)`** rests an element at an offset until the reader
  scrolls. `SendAnchor` uses it with `room` (blank space below a message whose
  reply is still short). A reply that outgrows the room is not followed: the reader
  scrolls, and from the end on they are.
- **`resume(place, onFound)`** is a standing request to return to a saved place.
  It is fulfilled when the row is on the page and there is enough above it, and
  dropped as soon as the reader moves. A row found at the very top of the page waits
  behind the opening curtain for the older one that brings it down to where it was.
  That is measured with every layout until the chat is shown: the computer's page
  replaces the saved copy meanwhile, and rows that were only guessed at get their height.
- **`content-visibility`.** A row that was never drawn has a guessed height, and
  asking where something inside it is lays it out. The anchor is therefore always
  a drawn row, and a row the view is about to jump to is drawn before the jump.
  Where nothing on the screen is drawn yet, it is the topmost row.
  The browser picks the rows to draw by where they were before `settle` ran, and looks
  again a frame later. A page that let go of the rows above left the screen blank for
  that frame. So the rows that will be around the anchor are drawn first (`drawAround`),
  and only then is anything measured: a row that is left out squeezes what is in it into
  the height it had. A view that has gone somewhere else, as with a fling that lands far
  off, has the rows there drawn and settles again.
  Rows that arrived as the newest stay laid out: giving them
  `content-visibility: auto` later blanked the one being read for a frame.
- **Dates and footers are never the anchor.** They come and go with the rows
  around them: an older page moves a date to an earlier message, and a view held by
  it went along.
- **What is in view is not folded away.** A turn of more than six narrated steps
  keeps its newest three and puts the others behind one line (`step-folds.ts`). A
  step stays as it was drawn until the agent goes on, and for a reader further up
  or with a finger on the screen even then. An older page only folds steps that were
  never on the page. The
  viewport cannot make up for rows that are gone: planned afresh for every page,
  the line took a screen of steps from under the reader each time one landed. Which
  steps were in view is saved with the reading place.
- **A tap is for what the finger came down on** (`redirectTap`, `web/src/lib/press.ts`).
  The browser clicks what is there when the finger lifts, and a step that opened by itself
  in between had put another one under it. As long as nothing has moved, the click stays
  the browser's: a finger that comes down up to 9 px beside a button gets the button, and
  what is exactly under it is only the text beside that. The sheet with the agent's
  questions uses the same `Press` to refuse an answer whose tap began anywhere else.

With recording on ([telemetry.md](telemetry.md)), a `scroll.seen` row says that the
text being read was painted somewhere other than where the reader had scrolled it to
since the last frame, or that everything on the screen had gone (`gone`). It does not
go by where `settle` put the text, because that can be the mistake. There should be
none. `scroll.fix` counts corrections, which nobody sees, and the browser's
own layout-shift entries count those as well. To measure it from outside, look in the
frame, after the app's own observers. A message or a timer posted from an animation
frame can find a page that React has changed since and nobody has seen: suites that
looked there said a chat had opened 9,274 px from its end. `e2e/lib/painted.mjs`
records what was painted.

Known cases, all of which leave the line being read in its place unless it says so:

- **A picture that has never been drawn before and loads while it is on the screen.** It
  holds a 4:3 tile until then, so what is on one side of it moves, once: 251 px for a
  phone's screenshot, and 86 px when a strip of a run's pictures took another line (its
  boxes have one size since). Those were 2 of the 3 frames that moved backwards in 13,519 of flinging through chats nobody
  had opened on that phone; the third, by 28 px, has no known cause. The cure is a size
  that comes from the computer with the picture.
- **A picture above that grows in the frame in which a fling covers more than a screen.**
  The text ends up as much as the picture grew (414 px) from where the fling would have
  put it. In 2 of 14 replays of seed 15441, on a phone four times slower.
- **A place far up a long chat takes time.** All pages between it and the end are read
  and drawn behind the opening curtain first: about a second, up to 2.5 s for one
  30,000 px up. Drawing them once, at the end, would take most of that away.

- **A reply that starts in the third of a second after tapping Down**, in a chat with more
  rows than are held. Its first rows can be outside the held window when the view arrives,
  and `reachLatest` calls that a failure: it says "Couldn't reach the latest messages" and
  does not follow the reply. A second tap does. Once in 800 schedules, seed 16493.

The rules a reader would state, and what each one tolerates, are written down in
`e2e/lib/scroll-replay/invariants.mjs`. `e2e/browser/verify-reading-position.mjs`
replays generated chats against them in Chromium, with real touches, pictures that
load late, folds, paging, streaming, the keyboard and rotation, and judges every
painted frame. Three phones take turns, one of them with 3.5 pixels to a pixel at
120 Hz. Run its longer search after changing anything here:

```bash
OMP_PULSE_SCROLL_SEEDS=1500 node e2e/browser/verify-reading-position.mjs   # 40 minutes, no daemon
```

### Opening reveal

`web/src/app/chat/OpenReveal.tsx` controls visibility. The viewport owns
scrolling. When each row contains a settled paragraph and the transcript
fills the screen, the viewport can pin the last message before the first
paint. For rich content, the app waits for Markdown to load and the layout
to stay stable across two frames. A following reader must be within 16 px
of the end. Someone returning to an earlier message keeps their place.
Until the chat is shown, the viewport goes to the end at once and never travels there.

The skeleton appears after 120 ms. The usual wait ends at 800 ms even if the
computer is unreachable. When restoring a reading position, `ReadingPosition`
allows time to fetch the saved entry before showing the transcript.

`LoadEarlier` fetches one older page while idle on Balanced and Max. It keeps
the page offscreen until the reader scrolls up. While a reader at the end has
120 px or less to scroll, it adds rows immediately so folded tool calls do
not leave them with nowhere to swipe. It asks after every layout that changes
the height of the transcript, never in an effect or an animation frame: rows
that were not drawn yet have a guessed height there. A page of folded steps
that fitted on the screen measured 1,488 px before its first layout, and
nothing asked again until the first touch.

### Returning to a running reply

A bundled chat socket registers its queue and takes an immutable reference to
the last accepted update under the same hub lock. The router records the update
before checking the audience. A new viewer can therefore see the same full
snapshot twice, but cannot miss it in the gap between copying and subscribing.
The bundle sends that snapshot before the queue drains. Its source sequence is
not a delta base. Each receiver still needs a full frame before its first delta.

`src/server/ws/checkpoint.rs` limits the set to 16 active sessions, one
assistant update per session (512 KiB accounting budget), and the latest
progress for up to eight active calls (32 KiB each). An oversized replacement
retires its predecessor. This is an in-memory aid, not a journal. Data saver
omits interim tool output and thinking text. A missing checkpoint, a changed
owner, a new daemon, an ended turn or a file-only session falls back to history.
An unwatched desktop keeps a reference to its current assistant update. It
sends one full update when watching resumes, even if the model has paused.

On the phone, a saved reply and its live revision occupy the same keyed text
row. A live thought already above the text stays there. Static history can
still group work. In a chat a layout shrink does not grant permission to follow
again. While reading, **Catch up** jumps to the first new held message when
there is more than one. The down arrow still jumps to the latest message.

A phone that reads too slowly has its queue emptied and gets a `resync` (or `poll`)
instead. What the file has, it reads from the file. The reply being written is not there, so
once the queue has drained the daemon sends the same snapshot again in a `live` frame
(`WsHub::live_frame`).

## One connection verdict

`web/src/runtime/link-state.ts` owns the reachability evidence and
`socketDownSince`; the socket connection state remains controller plumbing.
`web/src/runtime/link-indicator.ts` derives `ok`, `connecting`, `unreachable`,
`daemon-down` or `offline`, and `useLinkIndicator()` takes no store argument.
With a live link, a socket outage gets 2 s of grace before `connecting`; retries
never reset its down time. Proven unreachability or a stopped server has no
grace. Platform-reported offline status refines `unreachable` to `offline`.

The audit saw no idle-chat indicator in 75 s, a sent message still labelled
Sending after 45 s, and nine pill re-entries in 40 s of retries. The controller
probes after 25 s without a frame in a visible chat, closes a connecting socket
after 8 s, and reconnects immediately when reachability returns. Reads and
writes both arm the 3 s slow-request probe; composer focus calls
`controller.noteUserActivity()` to probe a suspect link before sending.

`ConnectionPill` uses `NoticePill` and changes text in place across retries.
Connecting shows a spinner; unreachable, offline and stopped-server states
offer Retry, and tapping their text opens Settings > Computer. A stopped
server says that the named computer is on but omp-pulse is not running.
Retry probes before retrying the chat and ignores repeated taps while
retrying. A saved transcript appends "saved copy"; with a healthy link it
reads "Showing a saved copy" with Retry.
An outage visible for at least 3 s ends with "Back online" for 1.5 s; a
connecting blip does not produce that success notice.

Unsent bubbles read "Waiting" with a clock while the computer
cannot be reached. The composer uses the steady placeholder "Message omp
(sent when online)" for unreachable, offline and stopped-server states.
`LinkBanner` appears in drawers, above the Chats search field even with cached
rows, and on the new-chat screen. Its advice comes from `linkAdvice`, and
`computerName` uses inline capitalisation and phone-mode wording. Only a
tailnet host gets Tailscale-specific advice.

## Notice stack

`web/src/app/ui/NoticePill.tsx` supplies the shared floating surface for toasts,
banners and the connection pill. `web/src/app/toast-stack.ts` owns the pure
admission policy. A single toast slot used to erase Undo while its deletion
still fired, and two replies finishing together lost one notice. Three-line
clamping hid the rest of long errors from touch users.

- At most two toasts are visible, oldest above newest. Matching groups, or
  matching message and tone, update in place and restart the timer. Undo toasts
  coalesce only through an explicit matching group, so separate deletes retain
  separate Undo actions.
- With a full stack, replace the oldest toast without an action, then the
  oldest non-Undo toast, then the older Undo only for an actionable newcomer.
  Passive toasts never evict Undo, and routine info/success never evicts a plain
  error.
- Passive toasts last 2.2 s (errors 4 s), plus 40 ms per character beyond 60,
  capped at 8 s. Actions without an explicit duration stay until dismissed.
  Hover, focus, touch and a hidden page pause ordinary timers. Undo never
  pauses: its deadline is real, shown by the draining progress line, and its
  toast is removed when the page hides.
- Notices float at one place, under the chat's 56px bar, over whatever is open.
  Only the chat has scrolling text there, so `Notices` publishes where they end
  as `--notice-bottom` and every other surface keeps its controls clear of it:
  `NoticeRoom` stands under the workspace's header and at the top of the lists
  of the pushed screens and the chats drawer, and a full-height `BottomSheet`
  gives up what they take. A list scrolled away from its top does not move.
- Tapping a recovery or Open notice runs its action; only the Undo button
  undoes. Clamped text expands on tap. A passive, unclamped notice dismisses
  on tap. Timed notices have no dismiss button.
- The toast follows an upward or sideways drag and dismisses beyond 48 px or
  on a fast flick; shorter drags spring back. Downward movement is resisted.
  Swiping an Undo away does not undo. Reduced motion removes positional
  entrance and exit movement; status and alert roles preserve announcements.

`showToast(message, tone?, action?, { durationMs?, kind?, group?, title? })`
retains one call shape for every surface. Undo callers provide
`kind: "undo"` and their real deadline; `title` separates the conversation
name from a reply preview.

Reply-ready batches share the `reply-ready` group and a 10 s duration. One
reply shows its conversation title and preview; several say "N replies ready".
Open goes to the newest reply. Android and Web Push still alert for the visible
chat, then clear its completed-reply notification after 4 s; questions remain.
The always-notify invariant in `src/server/push/policy.rs` is unchanged.

## Director conversation

Director is a persistent, always-on conversation inside the app rather than a
one-shot modal. Its sessions live under `<sessions_root>/.pulse-director/`,
hidden from the regular `/api/sessions` listing while using the same streaming
WebSocket and transcript pipeline as any other conversation.

`MainTabBar` switches between Chats and Director. The header in `ChatScreen`
opens `DirectorProfileSheet` for jobs, rules, model and reset controls.
`DirectorStanding` is the last thing in the conversation when it opens: which chats
need the reader, are at work or have finished, on every paired computer. It is read
from the listing and `nav/other-chats.ts`, without a model, and goes when somebody
starts to talk.

The daemon spawns Director children with `--no-lsp --no-context-files
--no-rules --no-extensions`, loads the bundled `extensions/omp-pulse-director.ts`
extension, and injects a per-run loopback bearer token with Control (never
Admin) permissions. The extension replaces omp's own prompt, which is for writing
code, with one for Director that ends with its rules and jobs.
Only approved rules for Director and all agents belong there. Draft outcomes
belong to the current brief, not to policy. [Memory](../user/knowledge.md)
is separate: learned pages and their sources are fetched on demand. Previous
lookups and edits are not replayed with earlier actions. The two optional
reviews run with neither that brief nor ordinary chat tools.
Its `pulse_*` tools list, read, search, draft for, message, start, stop, answer
and inspect git changes across chats, rendering inline as `DotActionCard`s with
one-tap navigation to each target chat. All cross-chat sends route through
`/api/prompt` and the existing single-writer authority guard; sending to a
Director session itself is refused.

`GET /api/director/session` requires read access; `POST /api/director/session` and
`POST /api/director/reset` require control access. Selecting **Discuss with Director** from any regular chat's reply menu
captures that reply's plain text and local image previews (matched by reply ID,
never fetching URLs) and attaches a removable quoted context pill to Director's
composer. `e2e/browser/verify-director.mjs` exercises the real endpoints,
persistent room UI and extension tools against a loopback provider.

### How Director knows the chats

Checking on the chats used to take a list, a read of each chat and four or five
model requests, each with everything read since the conversation began: 590,000
tokens and 25 seconds. It also went wrong, because it answered from what an agent
said last. Now one request with a note answers it: some 30,000 tokens and 13 seconds,
nearly all of which is the model thinking and writing.

- **The note** (`src/server/director_brief.rs`, `GET /api/director/brief`) goes
  with each message, hidden, and says how every chat stands: at work, waiting for
  an answer, ended, failed, cut off; since when; what the person last wrote and
  what the agent stopped with; and what is new since Director last answered. The
  look before a run of a job uses the same text.
- **It is counted and quoted, never summarised.** States come from the authority
  record (`src/authority/session_state.rs`), the rest from the chat's file. A
  summary by a model costs tokens all day, is old when it is read and can be
  wrong. Keep it so.
- **It is cheap.** `story.rs` folds each chat's file once and then only the lines
  added since, so the note takes a few milliseconds. The first one after a start
  reads every recent chat whole; opening Director does that ahead of the question.
- **A report outlives what is said after it.** A reminder or a finished job wakes
  an agent that has reported already, and "Nothing has changed, stopping here" is
  then the end of its turn. The fold keeps the longest thing that a turn stopped
  with beside the last one.
- **What an agent does not say is told as well.** The merges, releases and deploys
  that it ran without an error (`src/sessions/jsonl/deeds.rs`), the jobs that it
  waits for, and what a person answered on a form. A command that runs on in the
  background has done nothing until its job is over (`Story::settle`), and neither
  has one that the script's output calls failed (`deeds::went_wrong`). Director used
  to say that a change was not live an hour after it was, as its agent had only gone
  on with the next thing. An agent's own to-do list is left out, except what it has
  just ticked off: the rest is out of date.
- **Last words age.** An agent goes on for minutes without a word, so the note adds
  how many calls it has made since, and the newest of them (`Since` in `story.rs`).
  Director used to tell a step as under way that was long over. The newest words
  stand first: in a list, the most striking one was told as the state of the work.
- **A question can be settled in another chat.** One that stopped with "say merge
  it" goes on asking after the person has had another chat do it. The note adds what
  others on the project have written about it since, what was answered there, and
  what they merged or deployed (`Elsewhere` in `src/server/director_talk.rs`). It
  matches by rare words, and weighs the name of the chat double. Only chats in one
  repository are compared: a folder that holds all sorts of things is no project.
- **A question outlives the next message.** "Her name is Kim, by the way" gets a
  short answer, a new job of a page gets hours of work, and what the chat had asked
  before still stands. The note tells what the last few turns asked, each with what
  the person wrote then.
- **A chat that goes on in a copy is told once.** To branch off, omp copies the file,
  and the one left behind keeps asking what has been answered in the other. One that
  has a message of its own stays, and says where they went on.
- **A cut leaves whole sentences**, and keeps the ones that ask something of the
  person. The note says what `[…]` means. The last words of one remark behind the
  first of another read as one thing that nobody said.
- **How a long turn went** is in what the agent said on the way. The fold keeps the
  newest remarks, and of the older ones the longest, where the results are;
  `pulse_read_chat` shows them (`way=true`). Without them Director searched raw steps
  for it, one request after the other.
- **Silence is measured without the time the computer slept**
  (`activity::asleep`). An agent that slept with it has not hung.
- **What Director looked at is not kept for its next question** (`lean` in the
  extension, on omp's `context` event). A request holds the turn under way, and of
  earlier ones what was said and what Director did, up to 10,000 characters. After
  a day without a word it starts afresh, or Director brings up what was open a week
  before. The file keeps everything, and Director can read it like any other chat.
- **Its search finds words, not a phrase** (`GET /api/director/find`): the recent
  chats whole, with who wrote it, when, and what was answered. `/api/search` adds the
  ends of older ones. It used to look for the exact phrase in a project's exact
  directory, and "no chats matched" was told as "nobody has done that".

### What Director does by itself

Its tools are in `extensions/omp-pulse-director.ts`. What a model forgets when it is
only told so is checked by the daemon or by the tool, never left to the prompt:

- **What a chat runs on** is read from its file (`RunsOn` in `story.rs`): the last
  model, thinking level and service tier. After it has started or changed one,
  Director tells what the agent answers, not what it asked for. It used to start a
  chat on the default model and a second one to put that right.
- **What speaks against it** (`POST /api/director/before`, `http/director/ahead.rs`):
  the same request in another chat (`director_twins.rs`), no agent or memory left
  (`director_room.rs`), a plan that is nearly used up. The tool then sends nothing,
  unless it is called with `anyway`. The other computers send their room along with
  their chats. The plans come from `omp usage`, asked in the background and at most
  four minutes old: it takes omp two seconds.
- **The same job twice** is told by the words of the requests, three at a time.
  Short ones and routines do not count, and a copy of a chat has its requests with
  the times that they were made.
- **Sent is not arrived.** `deliver` follows the receipt until the agent has the
  message, and says so where nobody knows. `CommandLedger::undelivered` puts what is
  still stuck into the note.
- **Settings** (`POST /api/director/settings`, `http/director/settings.rs`) need the
  person's words, as jobs do. What protects them is refused even so: a yes to one
  thing can be quoted for another. What the app looks like is kept on each phone, so
  the daemon asks the app on screen over the socket of its chat list, and
  `web/src/platform/app-settings.ts` answers.

`e2e/browser/verify-director-acts.mjs` has Director do each of these.

### One Director for several computers

Director lives on one computer and is a paired device, with Control, of the others
(`src/server/computers.rs`, `src/server/http/computers.rs`). A chat on one of those
goes by `pulse://<computer>/<its path there>` wherever Director names it: in the note,
in a tool's answer, in a job and in a draft.

- **What Director knows of a chat is kept here.** `POST /api/director/stand` on the
  other computer answers how its chats stand, with the story of each that has changed
  since the last time. So the note, the search, a job and what became of a draft read
  one kind of thing, wherever a chat is. A computer that is off is told as it was, with
  the time, and is waited for 1.5 seconds once, not with every question.
- **What is done to a chat is done there.** `/api/computers/{id}/…` passes on a short
  list of requests about chats, with the credential for that computer. The guard, the
  receipts and the agent are its own. Settings, devices and sign-ins are not on the list.
- **It ends on either side.** That the other computer has its Director elsewhere is tied
  to the paired device (`director/home.json`). With the device revoked it has its own
  again, and here its chats are gone and Director is told why.
- **The app goes there.** Director's conversation is a chat of its computer, so its tab,
  **Discuss with Director** and **Call omp** on another computer's page go to that one's
  page (`#s=director`). What goes along (a quoted reply, a draft to edit, the way back)
  is kept by the Android app on the way (`platform/handover.ts`), as the pages have no
  other storage in common.

`e2e/browser/verify-one-director.mjs` does all of it with two daemons.

### What Director learns

`GET /api/director/story` tells a chat as its requests, whole, and how each
turn ended (`src/sessions/jsonl/story.rs`). `pulse_read_chat` shows that by
default. It used to show the last 40 transcript lines, which in a long run were
one turn's tool calls: Director advised on chats without having seen their goal.

Rules are lines in `<state_dir>/director/memory.jsonl`
(`src/server/director_memory.rs`). Every change adds a line with the whole rule,
so history and undo need nothing else. `/api/director/memory` treats the two
callers differently:

- A paired controller can write, edit, confirm or forget, naming the version
  it saw. The Rules list shows suggestions separately. Only approving or
  writing a rule puts it into force. Undo appends the earlier version.
- Director gets current instructions only. `pulse_remember` needs a quotation
  the daemon finds in the person's own words in the named chat, excluding
  generated messages and quoted replies. Even an explicit request to remember
  is a suggestion. Older Director-inferred approvals are treated as suggestions;
  existing personal rules default to Director only.

`src/server/director_memory/publish.rs` reconciles approved shared rules into
omp's native rules directory on changes, startup and a one-minute expiry sweep.
A marker binds each managed file to its contents and state directory. A collision
or manual edit is left alone and reported in Rules. See [Rules](../user/rules.md)
for scopes, budgets, expiry, removal and model costs.

The opt-in review (`src/server/http/director/review.rs`) runs as a dedicated job.
Only `pulse_review` is available. Message references are bound to their source
path, timestamp and text digest during the run. Proposals pass the same quote
checks as Director's. Conflicts are tied to the exact rule version. Only counts
generated by the daemon reach a job notification, never the model's prose.

Drafts are lines in `<state_dir>/director/drafts.jsonl`
(`src/server/director_drafts.rs`). What came of one is read from the target
chat's own file when somebody asks: the next request there is the draft, the
draft with changes, or something else. So a draft pasted on the computer counts
the same as one sent with the button, and nothing runs in between.

On the phone, `SessionPager` gives Director's drawer its own pages (`JobsPage`,
and `DirectorPages`: Rules, History, Drafts), and `DraftCard`, `MemoryCard` and
`JobCard` stand in for the plain action card. All three show the current state
from the daemon, not what the tool said when it ran.

### What Director repeats

A job is a schedule, something to watch and a task (`src/server/director_jobs.rs`).
All of them are one file, `<state_dir>/director/jobs.json`, rewritten whole. The
runner (`src/server/http/director/jobs.rs`) is one task that asks every 30 seconds
or less whether something is due, so a computer that slept is caught up with at
once, and sleeps for an hour at a time when there is no job. The rule expiry sweep runs separately.

1. **The look** (`director_jobs/look.rs`) asks no model. Every chat, file or page
   that the job watches gets a mark, and only a mark that differs from the last
   look starts a run. For chats, those at work, waiting, or active since then
   count. A chat that works on without a sign of life for 30 minutes gets a new
   mark once.
2. **The run** is a new session under `<sessions_root>/.pulse-jobs/`, not a turn in
   Director's conversation, which grows for weeks and would have to be read again
   each time. The extension sees from the path that it is in a run: it uses a short
   prompt of its own in place of omp's. Ordinary jobs can read and report. Jobs
   with supervision settings use the review packet instead of global read tools.
   Only Supervise and Manage get `pulse_intervene`. The daemon reserves an
   approved action against the current request in `jobs.json` before delivery.
   It checks again after preflight. An unknown receipt never triggers a retry.
   The first message has what is new, so "nothing to tell" takes one
   answer. Nobody is told that a run began or ended. Its file is deleted after a
   week.
3. **The report** (`pulse_report`) waits in `jobs.json` until Director is between
   turns, and is then written into its conversation by its own omp, the only one
   allowed to (`/pulse-job-report`). The phone is told as for a finished turn of
   Director, so **Reply** on the notification answers it. A message in it is a
   draft like any other.

The phone sets supervision in Jobs. `director_jobs/supervision.rs` keeps the
permission list, estimated spend and the 12 latest local checkpoints. A live
worker event wakes the scheduler, not a model. The scheduler compares the
milestone with the last one and keeps the usual interval for its next look.
A manual comparison runs two isolated sessions with no tools. Both use only the
saved evidence, never the later answer, feedback or the other draft. Their cost
appears in the job total but not against the shift budget.

What a failed run was to look at counts as unseen, so the next one gets it again.
A run that the daemon finds under way when it starts is waited for, or counted as
failed if its agent is gone. Like a rule, a job needs a quotation from one of the
last two messages when Director makes, changes or stops it.

## Composer controls and intake

`App` runs `useKeyboardInset` once for new chats, existing chats and Director.
Focusing a `data-composer-input` textarea hides the tabs. On Android,
`OmpShellActivity` applies the system bar, cutout and keyboard insets to the
WebView's parent and consumes them there. Without this, an edge-to-edge
WebView can report full height even with the keyboard covering the input.
The resized `100dvh` already excludes the keyboard. In browsers where only
the visual viewport shrinks, `--kb` accounts for the covered area below it.
Dismissing the keyboard with Android Back restores the tabs even if the
textarea keeps focus.

Stop remains available throughout a running turn when permitted. With an empty
draft it takes Send's place; with a draft, a dictation or a call it is a compact
control above the card. Previously typing one character hid Stop. After a send,
Send keeps its place for 1.5 seconds, so that a second tap does not stop the turn
it started. `web/src/app/chat/turn-stop.ts` owns the
`stopping` state: Stop becomes a disabled, busy spinner until the turn ends or
the request fails. Failure offers a "Try again" toast. The action owner emits
one haptic, including for the retained long-press "Stop and send" action.

Send and Stop prevent pointer-down focus transfer, preserving the soft keyboard.
After sending, the editor regains focus only if it had focus when Send was
pressed. A sending restriction keeps the draft editable but changes the
placeholder to "Can't send from here" and explains above the field when the chat
is open on the computer without the desktop link.

The "When to send" control says "Send now" and "After this reply". While a turn
runs and queueing is possible, it appears when the field is focused or contains
content, avoiding the layout jump on the first keystroke. These are the existing
steering-at-the-next-step and follow-up delivery modes, not new outbox semantics.

Photo intake creates one spinner tile per selected file immediately, each
independently cancellable. Each becomes its thumbnail when ready; failed tiles
leave and one summary reports the failures, preserving the specific reason for
a single failure. Removing an attached photo offers a 5 s Undo that restores
its position. The transcript and composer share a centred 48rem column and
safe-area-aware side padding. Composer height measurement includes these extra
controls because transcript bottom padding depends on it.

## Notification permission in context

`web/src/app/chat/NotificationNudge.tsx` sits first above the composer. It asks
"Notify you when this is done?" only after the open turn has run for 20 s,
when notifications are available but not enabled and permission is not blocked
or denied. `web/src/platform/notification-nudge.ts` owns the decline record:
one decline suppresses the ask for 14 days, two suppress it permanently.

"Turn on" uses the same enable action as Settings > Notifications (native
permission and preferences, or browser push subscription), then confirms
"Notifications on". "Not now", refusal or failure records a decline and hides
the row. Blocked permissions remain a Settings task; opening a chat never
automatically invokes the system prompt.

## Client updates

`web/src/app/update-client.ts` exposes `updateClientNow(controller, options)`;
Settings > About and the banner call the same function. The banner's Update
action dispatches `app:update-now`, whose App handler invokes it directly,
instead of sending the user through Settings for a second Update tap.

Pending work blocks activation with "A message hasn't been sent yet. Update
once it's delivered." and a "View pending work" action when a destination is
provided, otherwise a route to Settings. A safe update calls
`controller.prepareForUpdate()`, then `applyClientUpdate()`, then reloads.
Failures become humanised error toasts; the update never bypasses delivery and
draft-persistence safety.

Version banners distinguish an older computer (or missing protocol fields),
which needs the computer's update guide, from a client below the computer's
minimum, which offers Update for this app. In Android phone mode the client
ships in the APK, so that case instead points to the Android app update guide.
