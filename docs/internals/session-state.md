# Session state, turns and the daemon's children

This page covers the per-session authority record, how turns stop, get cut off and
take prompts mid-turn, and the pool of omp children the daemon spawns. The overview
is in [architecture.md](architecture.md).

## The authority record and source fencing

`src/authority/session_state.rs` holds the accepted owner, binding epoch, turn,
connection, activity and supported controls for each session. HTTP history
(including empty pages), socket bundles, listing rows and activity frames project
that record. Daemon-instance IDs and monotonic revisions fence delayed client
deliveries; transport generations fence retired child and desktop-link
producers before lifecycle, receipt or notification effects. Snapshot reads do not
consume the event watermark, so reading a terminal snapshot cannot swallow its event.

A record is about one chat. In the browser, what the last daemon said of a chat stands
until the new one speaks of that chat (`reduceSessionStates` in
`web/src/runtime/omp-store.ts`). It does so of the open chat with each socket's bundle and of
the others with the listing, so a turn that ended with the old daemon does not linger.
Its first word used to clear every chat, and after an update with two at work the open one
showed as stopped until its own word came.

While a turn runs, its activity keeps two things past the tool call that they came with:
`step`, the newest of the agent's own sentence and the description it gave a call, and `todo`,
the task in progress with its place in the list (`{text, at, total}`). Both begin empty with
each turn. A list from an earlier turn is never shown, since many are left unticked.

The optional `activeAgents` count comes from the bound child's lifecycle and
roster or the desktop link's live roster. An idle parent with running
subagents still appears as running; Send and Stop continue to follow the
parent's turn. The count is revisioned and disappears when the roster empties
or the owner goes away for good, not during a brief desktop reconnect.

Transport loss preserves last-known activity as reconnecting, not completed.
Nonterminal agent boundaries likewise do not settle a turn or command receipt.
Conflicting verified owners are explicit ambiguity, not a route precedence rule.
Existing legacy fields remain projections for supported older clients and adapters;
inferred ownership does not invent capabilities or disable existing guarded routes.
The browser reconciles every state ingress through shared authority selectors.
Command delivery receipts remain distinct from turn state: forwarded is not
completed (see [delivery.md](delivery.md)).

An accepted terminal event publishes idle even if an earlier bridge observation
already evicted the activity cache. Otherwise the list can retain the pre-terminal
projection while the open conversation has already finished.

### Background waits, approvals and owner todos

A daemon child reports work that outlives a turn through `prompt_result` with
`sessionSettled: false`, cleared by `session_settled` (a run it wakes keeps the mark).
A desktop omp reports the same wait as omp 18.21's `agent_pause`, which the extension
forwards as a nonterminal `agent_end` with `awaitingAsyncWork: true`. The link keeps
that state (`RunState::AwaitingWork` in `src/omp/desktop.rs`) and replays it on
reconnect without announcing a new run; the record marks background work, not
streaming, until the owner wakes (`agent_start`) or ends.

omp 19.1 records tool approval requests and outcomes in the session file
(`custom` `tool_approval_requested`/`tool_approval_resolved`). They are not RPC
events, so the record learns of one from a memo-backed file read when a snapshot is
seeded (`pending_tool_approval_at_path`) and projects it as `pendingApproval`. A
matching tool result, a resolution or the end of the run clears it, and a read that
raced the clearing cannot reopen it. The list shows an Approval badge; Pulse does not
answer approvals from the file.

Todos follow the live owner when there is one: a child's `get_state.todoPhases`, or
the phases the desktop extension forwards. Saved `todo` tool results are the fallback
only when no writer is live; legacy `blocked` entries render as pending.

## Stopping, and unexpected exits

The reconnecting state is for unexpected exits only (crash, failed boot, a kill that
cut a turn), which also send the
`agent process …` error frame. A child the daemon stops on purpose while idle
(idle or unwatched reap, idle eviction, RSS recycle, shutdown) emits
`ChildEvent::Stopped` instead: the record goes unowned, idle and connected at once,
and the activity frame pushes that to the list and any open chat with no error.
Stop on a turn whose child already exited settles it the same way (`/api/abort`
answers `stopped:false, reason:"no agent running"`), and a child killed while still
streaming after its abort first gets a synthetic `session_settled`.

The phone's Stop sends `restoreQueue: true`: `/api/abort` asks the accepted child
or desktop bridge owner to `abort_and_restore_queue` and answers
`withdrawn: {messages: [{text, images}], imagesDropped, truncated}`. Protocol 4
preserves message boundaries so the client can restore photos and remap each
message's numbered references when merging into the draft. A foreign owner
without a queue-recovery-capable desktop link refuses recovery rather than
losing queued content. The Android notification's Stop ignores the reply and
keeps plain `abort`, which can let queued steers run afterwards.

## The child settings overlay and side questions

Every child gets `--config <state_dir>/omp-child-settings.yml`, a per-process
settings overlay that adds `rpc` to `goal.continuationModes`. Without it a goal
created from the phone (`goal` RPC) ran one turn and stopped; the user's own omp
config is never written. `/btw` side questions use omp's `btw` RPC beside the turn
(`btw_delta`/`btw_record` frames go only to the side sheet), and a running side
question keeps the child from being reaped.

`/loop` (omp 19.8.7) lives only in the worker's memory. `loop_updated` marks a running
loop as work, so its worker is not reaped or replaced between turns. A loop that waits
for its message or is paused is not work, but the idle and unwatched clocks spare it
for up to two hours. Another chat never takes that worker over, and at the cap it is
evicted last; memory pressure may still end it. The phone shows the loop from
`get_state.loop` and `loop_updated` (`web/src/runtime/loop-state.ts`). omp has no
resume: a pause forgets the message and the next one takes its place. A terminal's
own loop is not reported over the desktop link.

Every child also loads the helper extension `extensions/omp-pulse-child.ts`; see
[dialogs-and-controls.md](dialogs-and-controls.md#phone-controls-in-the-child).

## Interrupted turns

`src/authority/interrupted.rs` keeps `turns-in-flight.json` in the state dir. The
router records a session when the daemon's own child starts a turn and drops it when
the authority record goes idle, or the daemon gives the child up on purpose. At startup
every turn still recorded, whose
transcript tail does not show a closing reply for it, becomes interrupted (cause
`restart`); a child that exits mid-turn does the same at once (cause `exited`). A
daemon that stops aborts the turns of its agents, and leaves them recorded: an aborted
reply counts as cut off at startup, as a turn that the user stopped has long been
dropped. Each gets one `agent_end` notification. Listing rows, history pages and the socket bundle
carry `interrupted: {startedAt, detectedAt, cause}` (hidden while a live owner runs a
turn) until a new turn starts or `POST /api/interrupted/dismiss` clears it. The chat
offers Continue; nothing is resent automatically.

The file also names the sessions whose agent has stopped and waits for background work.
That work ends with the agent, which then never goes on, so it gets one `agent_end`
notification of its own: from the daemon itself when it stops in good order, from the
next one when it was killed, and at once when only the agent died. Nothing was cut off
in the chat, which therefore shows no banner.

## Mid-turn prompt delivery

`POST /api/prompt` takes an optional `delivery`: `steer` (default, as the omp TUI
does on Enter), `queue` or `interrupt`; anything else is a 400 before a receipt
exists. Only a streaming owner applies it. A daemon-hosted child always gets
`prompt{streamingBehavior:"steer"|"followUp"}` (our streaming flag lags omp's, and an
idle omp ignores the field), or `abort_and_prompt` for an interrupt while we know a
turn runs (same `pulse-prompt:<commandId>` id, so receipts correlate unchanged). A
send held for a free agent keeps its mode until it dispatches. The desktop link gets `deliverAs` (`steer`, `followUp`, or `interrupt` when the
extension advertises `interrupt_prompt`, falling back to `followUp` on older
extensions). Session capabilities report `queue`, `bash`, and `interrupt` for
both daemon children and linked desktop owners. Both outboxes persist the mode
with the durable intent so a replay keeps it.

## The child pool

`src/omp/child.rs` spawns `omp --mode rpc-ui` for a session the desktop is not
holding (`rpc-ui` rather than `rpc` because only it gives the agent a UI; see
[dialogs-and-controls.md](dialogs-and-controls.md)). Each child costs about
280 MiB (281 MiB p50, 305 MiB p95, 493 MiB peak at boot, measured in
[performance.md](performance.md#memory)), so the pool is bounded and children are
reaped aggressively.

**RPC envelope.** Generic RPC frames reserve top-level `id` and `type`:
`rpc_with_id` uses the caller-selected command and correlation ID after merging
ordinary params, so params cannot replace the command classified by HTTP routing or
the pending response ID. Nested id/type fields and all other params remain
unchanged. This envelope invariant does not change Control-role requirements or
ownership decisions.

**Capacity.** The pool is capped (`max_children`: 3 on a phone, elsewhere what fits in
a sixth of the memory, from 6 to 16). Director's own agent is beside it
(`ChildManager::room`): it is asked when all the others are at work. The pool
never stops a busy child to make room: busy is a live turn, background work omp
reported after the turn (`prompt_result.sessionSettled:false` until
`session_settled`), an open dialog or an RPC in flight. With every slot busy,
`/api/prewarm` does nothing, and slash commands and session RPCs answer 503 `agents_busy` with a
sentence. A prompt is held instead (receipt
`accepted`/`agents_busy`) and sent, in order per chat, when a slot frees; after an
hour, or across a daemon restart, it fails as never sent. Holding beats a 503
because the installed Android outbox re-posts a 5xx every 8 s as "uncertain" and
fails a 4xx outright.

**Looking starts nothing.** A child starts when somebody sends, taps the message box,
or runs something, never because a chat is opened. What a chat shows of its project
(the commands, and the words that have a colour) comes from a live child there or from
what the last one said, kept per cwd in memory and under the state dir. It holds, at any
age, until something it was made from changes: omp, its settings, extensions, skills or
plugins. Every child says it again as it starts (`relearn_commands`), so only a project
that Pulse knows nothing of is asked, once, with a child that lives for that question.
Director's own child speaks for no project. `e2e/browser/verify-looking.mjs` counts.

**Reaping.** Idle children are reaped by a 10 s maintenance pass (parked while no
child exists): 15 min after the
last activity (`child_idle_secs`), 60 s after the last visible viewer left
(`child_unwatched_secs`; the web app sends `{type:"visibility", visible}` on `/ws` at
every visibilitychange and on reopen while hidden, so a hidden page is told what happens
and keeps its notifications but stops pinning a child), and at once, oldest first,
when host `MemAvailable` or Linux cgroup v2 headroom falls below 800 MiB.
The smaller of `memory.high` and `memory.max` applies at each level, discounting
inactive file cache. With at least 1,312 MiB available and a spare slot, one
recent coding chat can use `child_recent_secs` instead (180 s by default off
Android unless an explicit unwatched timeout was set). Director is exempt from
the unwatched timeout, not pressure or the idle limit. A child past `child_rss_mb` (700 MiB)
is recycled, because `switch_session` accumulates memory and never gives it back.

**Managed switching only.** `switch_session` is not a public `/api/rpc` command.
The child manager also refuses it before opening a child, and the per-child gate
admits it only for boot or exclusive retargeting. Otherwise a valid source path
could smuggle in an unchecked destination and leave the registry bound to the wrong
session. New/open and branch/fork navigation use their existing managed routes;
branch/fork return the destination path for the client to open normally.

**Lifecycle ownership.** Never-registered catalogue-spawn
children own cancellation cleanup in the monitor and retain admission until
successful observed reap. Reused registered catalogue children instead use bound RPC
ownership. A shared per-child gate covers registered admission, raw UI writes,
background observations, exclusive retargeting and final
capacity/idle/unwatched/memory retirement. Uncertain registered work stays owned
until its exact response or teardown, without automatic replay. The two-hour
background bound, persisted or stale catalogue routing, busy refusal,
resident-plus-swap accounting, unconditional followUp, direct libc TERM and
`Result<bool>` abort remain intact. Planned stop intent is latched under the gate
before signal submission; failed submission rolls back both intent and phase. These
are observed-work fences, not proof of every post-ACK continuation. Idle maintenance
never invokes the forced graceful-abort path. Registered physical-reap capacity
retention and unobserved post-ACK continuations are outside these fences.

**A call omp never answered.** A dropped phone request leaves its call alone: the
call belongs to the daemon until omp answers or its own deadline passes. After the
deadline only omp knows how it ended, so the child's settler (`settle.rs`) asks with
one `get_state`. omp runs the calls it reads in order and answers each before the
next (checked in 18.10.4 to 19.8.9), so the `sessionFile` in that answer is final.
`ChildGate::judge` decides:

| omp says | nothing running | a turn or other work running |
|---|---|---|
| the expected file | reopen | reopen |
| another file | register the child there, reopen | register the child there, reopen |
| a file another agent or a desktop has | replace the child | wait for the work, then replace |
| nothing for 30 s | replace the child | reopen if the file was never in doubt, else wait |

Registering the child under the file it is on frees the chat it left at once. Whether
the conversation went there too is a separate question (`ChildGate::conversation_went`):
it did when omp moved the file or made a copy of it, and only then do phones and later
messages follow. A fork is the case to beware of. It names its source in `parentSession`,
as a copy by omp before 18.13.2 does, so the gate remembers that the call that got lost
was a fork, and takes an unmarked file for a copy only when omp said that it made one.

Until then an unanswered write refuses new calls at the gate, and sends wait for the
verdict instead of failing. An unanswered read refuses nothing. While the file is
unknown only Stop and the settler's own read are admitted. Stop is admitted whatever
else is unanswered. An error answer to `switch_session` is not a doubt: omp restores
the session it came from. A plan hand-off that never reports its end becomes a doubt
after two minutes. Any `get_state` that names a file other than the registry key
closes the gate the same way.

**A chat omp continues in a copy.** omp never writes a session file that another omp
holds, or that changed under it. It goes on in a sibling file whose header names the
old id in `continuationOf` (only in `parentSession` before 18.13.2). 19.4.11 and 19.8.9
move as they open the file, 18.10.4 and 18.14.1 at the first write, inside the first
turn. `e2e/omp/verify-continued-copy.mjs` passes on all four.

`follow.rs` keeps every child registered under the file it writes:

- After each `switch_session` the daemon reads `sessionFile` before it sends anything.
  A copy of the requested chat is registered under its own path. Any other file fails
  the open.
- A live child that moves says so with a `session-persistence` notice. The gate closes,
  the settler asks for the new file, checks its header and moves the child there with
  its turn, open questions and roster. The receipt watcher follows the same event.
- `ChildEvent::Continued` sends phones on the original along (`session_follow`, reason
  `continued`). It is emitted only for something a person asked for. Opening a chat, or
  a move for omp's own bookkeeping, takes nobody anywhere.
- Receipts stay bound to the chat the phone sent the message for, and remember the file
  it was written to. Only that file can prove a message whose answer was lost. They and
  the withdrawn drafts follow every `Continued` event.
- The list gives the copy `continued` and `parentSession`, and the original
  `continuedIn`. A copy with no turn of its own is left out unless something runs in
  it: omp also makes one when it exits.

**Which file a call is for.** Once a chat went on in a copy, "the chat" is two files,
and the original is still a row in the list. A `Chat` (`follow.rs`) is the only thing an
agent can be called with, and there is no default: whoever makes one says which is meant.

| | the file | when another omp holds it | phones |
|---|---|---|---|
| `Chat::row`: delete, rename, export, fork | the one named | refused | stay |
| `Chat::look`: reads, `/api/prewarm` | where the conversation goes on | refused, no copy | stay |
| `Chat::act`: messages, Stop, answers, settings, opening on the computer | where the conversation goes on | omp makes a copy | go along |

A route makes it once, before it asks who may write, and stays with that file.
`chat_for` in `http/rpc.rs` places every `/api/rpc` command. Where the conversation goes
on is decided by omp's own rule (`jsonl::newest_copy`): a copy counts only if it holds
the newest turn of the file it was made from. An original that went on keeps its own
turns, so the next message there makes a new copy. The one exception is an agent of ours
that made a copy while the other omp was still answering: it gets the next message too.

**A chat that changes folder.** `/move`, `/cd` and `/wt` file the same session, with its
name and id, under another project folder. The state read after every command finds it,
and the child, its receipts and the phones go along. A call for the old path finds the
file by its name in the other folders. One for a file that is nowhere is refused: told to
open it, omp starts an empty session under that name. The child stays with the chat. It
loaded the settings, skills and tools of the old folder, so it is never switched to
another chat (`Child::serves`).

**Another process takes the chat during a boot.** Who may write the file (process
scan, desktop link, handoff in progress) is asked when an open begins and again right
before `switch_session`, because a boot takes seconds. After that only the link and the
handoff are asked, which needs no scan: as the child is registered or re-keyed, under
the `children` lock, and before each write. A link publishes itself before it looks for
a child to retire, so one of the two always sees the other. A child that has opened the
file by then is killed outright: on SIGTERM omp still appends a line, and the other
process would find its file changed and leave it for a copy. `src/omp/child/tests/takeover.rs`
has a test for each gap.

**A chat that omp says is held.** omp keeps a lease per session it writes and tells
any other omp about it (`get_session_lease`; 18.10.4 does not know the command). Only
an omp can ask, so the child asks just before `switch_session`. "Held" is evidence that
no process scan gives: a chat opened from inside a running terminal, or an RPC omp that
is not ours. "Free" is not evidence and skips no check (`authority/lease.rs` says why).
A held chat gets up to 3 s, counted from the answer that says so. If the holder exits,
the chat is opened. If its terminal links, as it does within 2 s of a daemon restart, the
open is refused and `/api/prompt` hands the message to that terminal. If neither happens the chat is opened anyway, and
omp goes on in a copy as above: refusing would lock the chat for as long as a forgotten
terminal has it open. Only something a person does is worth a copy. A read or a prewarm
is refused at once, and for 10 s without starting another agent to ask.

Leases live under `$XDG_STATE_HOME/omp` if that folder exists, else under `~/.omp`. A
terminal and a login service can disagree on it, and then neither omp sees the other's
leases and both write one file. The daemon logs one warning when it links such a
terminal.

A replaced child gets SIGTERM, then SIGKILL after 20 s, or after 5 s when its chat is
being reopened. A new child for a session is not started while an older one that may
still write the file is alive.

`gate/properties.rs` checks the table against random histories: no call runs in a
conversation it was not admitted for, and every state ends open or replaced.

**Physical admission.** Registered physical admission is retained separately from
live routing: successful spawn installs a manager-owned handle and charge before
fallible setup; registration does not change capacity. The reader still drains
output before logical finish, then polls wait in place under a short owner lock.
Only successful owned wait returns the slot; cancellation or error retains it.
Full-pool admission selects at most one eligible victim and accounts for registered
retirement already recorded at its serialized decision. Defensive trim excludes
already-committed stops from its remaining alive-route target. Independent
maintenance, operator and EOF paths keep their existing concurrent authority. Status
reports physical `occupied` separately from routing `alive`; `in_flight` is
saturating occupied-minus-alive, including stopped waiters. This does not change
sidecar or direct-switch policy, boot-caller cancellation, ephemeral cleanup or
shutdown completion obligations.

**Models and providers.** Phone-created children use the installed `omp` binary and
its model registry, including `~/.omp/agent/models.yml` overrides. Do not duplicate
provider or model selection in omp-pulse. `e2e/browser/verify-send.mjs` reports the
selected model name and API; a send ACK is not proof that the provider accepted it.
Never resolve a provider consent rejection by accepting a data policy silently. How
the service environment interacts with omp's own `.env` is in
[configuration](../user/configuration.md).

## New chats

`/api/new` names a chat and answers. Nothing is started and no file is made: the phone
shows the chat, and the first message is delivered like any other, so it is also held
like any other when all agents are busy (`src/omp/child/fresh.rs`). It used to answer with
the file of an omp that it had booted for the purpose, 0.9 to 10.6 seconds after the tap.

- **The name** is one that omp would give: its folder, the time and an id. The daemon
  keeps the names nobody has used in `new-chats.json` in the state directory. A path that
  is neither there nor on disk is a chat that was deleted, and is refused. The file is made
  when anything first uses the chat (`resolve_session_path` in `src/server/http.rs`), not
  when it has an agent, so its first message can wait for one and the chat is in the list,
  has its folder's files and commands, and can be renamed or deleted.
- **What it starts with** (`start`: model, thinking level, speed) goes with the name and is
  set in the agent before the first message. If omp refuses it, the message fails with the
  reason and the chat can still be looked at; choosing another model in it replaces the
  one in `start`. Without a model, omp's own default counts. omp forgets the thinking level of that default
  for a file that it is told to open, so the daemon reads it first and sets it again.
- **An agent ahead of the message** (`src/omp/child/spare.rs`). While somebody writes, the
  app asks for the name every 30 seconds with `ready` (for three minutes after the last
  letter), and the daemon boots one omp in that
  folder that opens nothing. The chat takes it over. It uses a free slot, or that of an
  idle chat nobody looks at, and it ends when the slot or the memory is needed, when an update
  goes ahead, or a minute after the last request. An abandoned draft leaves no file.

`e2e/browser/verify-new-chat.mjs` compares such a chat with one that omp makes by itself, and
runs against every new omp release.
