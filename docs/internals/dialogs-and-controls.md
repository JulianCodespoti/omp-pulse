# Dialogs and phone controls

This page covers how an agent's questions (the `ask` tool and other extension
dialogs) reach the phone and survive reconnects, how the phone finds a conversation
that is waiting on a question, and the controls the phone drives through the child's
helper extension (plan mode, Go here, labels, `!!`). The overview is in
[architecture.md](architecture.md).

## Interactive dialogs (the `ask` tool)

Both owners offer questions as `extension_ui_request` frames, so the phone uses
one `ExtensionDialogSheet` and the daemon uses one set of reply checks
(`src/omp/ui_dialog.rs`). Native HTML forms from either owner appear on the
phone as an `ask` with the same request ID.

**Desktop-owned sessions (the normal case).** A phone usually watches a session a
desktop `omp` holds open. That omp's Pulse control extension
(`extensions/pulse-control-dialogs.ts`) wraps the blocking methods of omp's shared UI
context (`select`, `confirm`, `input`, `editor`, the `ask` dialog, the HTML form
dialog and tool approval), shows the dialog in the terminal exactly as omp asked,
and offers the same dialog over the desktop link. A tool approval is offered as a
`select` of the terminal's choices and mapped back to omp's approval value. omp
18.18.6+ raises the `ask` tool as an HTML form: the extension forwards it as
`method:"form"` with the HTML, and the daemon uses the shared form adapter
described below. The terminal and the phone race, and the extension settles
it: a phone answer (sent as the
`answer_dialog` request, which skips the operation queue) dismisses the terminal
dialog through its abort signal, a terminal answer withdraws the phone's copy
with a `cancel`, and a phone dismissal resolves the dialog as cancelled (a
denial for an approval). On reconnect the owner re-offers its open dialogs.
Pulse keeps the phone's request identity and draft for the same verified owner
and dialog. Explicit closure or a different owner retires the old request.

The sheet comes up by itself and one question can take the place of another, so a
button can arrive under a finger that is already down, and the browser clicks what is
there when it lifts. An answer counts only when the finger came down on that same button
(`Press` in `web/src/lib/press.ts`), and every question has button elements of its own.
An older extension that cannot link keeps its dialogs in the terminal.

**Phone-driven sessions.** The daemon's own child runs `omp --mode rpc-ui` and speaks
`extension_ui_request` / `extension_ui_response`. `rpc-ui`, not `rpc`: only it sets
`session.hasUI`, and `AskTool.createIf` returns null without a UI, so an `rpc` child
could only ask in prose. omp 19.1+ sends the whole `ask` form in one
`method:"form"` request. Older omp versions can still walk that form through
one `select`, `input` or `editor` per field. The daemon still opts in with
`set_ask_dialog{enabled:true}` (non-fatal) for hosts that offer a structured
`method:"ask"` dialog directly. The same path carries prompts from hooks,
extensions, tool approval and login flows. The sheet uses a select request's
`initialIndex` to bring that choice into focus; it never selects or submits it.

`/api/panes/answer` takes `requestId` and a structured `response`: `confirmed`
for a confirm, the exact `value` (option label or text) for a select, input or
editor, `answers[]` for an ask, or `cancelled` to dismiss. Director and the quick
rows in a chat send plain `text` instead, held per question for a structured ask
until its last answer.

Structured `method:"ask"` permits an explicit empty selection for a multi-select;
single-choice still requires a choice or custom answer. Supplied option previews
are independent disclosures: inspecting one neither selects nor submits it.

### The sheet

An ask is one page (`web/src/app/ask/AskForm.tsx`): what the agent wrote, in its
order, with each question's answers under it. It used to be a pager with a page per
question and a review at the end, which put what led up to a question on another page
and took four taps to send two recommended answers.

One button leads through it (`use-ask-walk.ts`). It names the next question that has
not been on the screen and scrolls there, then the first that is still open, and only
then becomes Send. So it is obvious from the first look what is being asked, and
nothing is sent that was never seen. A question has been seen once its answers stood
on the screen for 0.7 seconds; a picture that loads late may still push it out. The
buttons are different elements, so a second quick tap cannot land on Send.

- An answer the agent checked is its recommendation (omp's tool prompt says so) and
  comes picked. Tapping it again keeps it; only a deck card goes back to undecided.
- A single choice left open is asked for once and can then be sent open. A required
  one cannot. The rule is `askQuestionNeedsAnswer`, the same that `askResponse` sends.
- "Other…" reveals the text field. On a single choice it drops the pick it
  replaces (`askUseOther`), so no hidden pick is ever submitted.
- In a long question the words that ask are set as its title (`askKeyWords`), and the
  first words of a long choice stand out from the rest (`askChoiceLead`). Both only
  change how text looks, never which text there is.

The same sheet answers for a chat that is not on the screen
(`web/src/app/sessions/AnswerSheet.tsx`): from the chat list, and from the card that
says another chat is waiting. `GET /api/ask?session=` gives it that chat's open
dialogs. When there are none, the chat runs in a terminal that Pulse is not linked
to; the answer then has `asked`, the question in the session file, which the sheet
shows whole and read-only (`AskRecord.tsx`).

Cancelling an OMP ask throws `ToolAbortError` and aborts its turn, so its action is
`Stop turn` (behind a confirmation). Any other extension question is dismissed with
`Skip`, except a permission: cancelling one denies it, which its own `Deny` says.
Close hides the sheet without answering or cancelling.

A pending dialog survives a reload. The child manager retains the full request
payload per id and replays it with its remaining timeout and transport delivery
state. A completed pipe write is only a handoff, not proof that OMP's callback
accepted the value. Asks retire on native cancellation, the matching ask tool
result, or terminal turn end; generic dialogs await native closure.
The child extension brackets its planning selects with private callback-scope
markers, allowing the monitor to close the exact native ID after its promise
settles even when no agent turn runs. Settlement uses the already-held session
binding; re-locking it would deadlock the stdout monitor.
The client retains submitted values, locks uncertain or handed-off answers against
duplicate dispatch, and preserves the reason for an explicit refusal.
Same-connection catch-up also requests the authoritative `extensionDialogs`
snapshot through `/api/history?feedback=true`. Reconciliation is per request ID:
missed pending questions reopen, absent questions close, and newer live asks,
closures, answers and drafts win over an older read. Binding and terminal-state
fences prevent a retired owner from restoring a dialog.

Drafts and attempts are scoped to credentials, conversation and request. Each
question surface retains at most 64 question slots, refuses visibly at capacity,
and releases only authoritatively ended questions rather than evicting outstanding
answers. Hiding, disconnecting or navigating away does not establish closure.
Plain-text routing skips retained native reservations so a later dialog remains
answerable. Terminal responses have submission identities, not guessed question
IDs: they retain text/status across reopening, require an explicit action to write
another response, and offer local removal without claiming remote settlement.

An `open_url` request from the daemon's own child is forwarded on the socket but not
rendered as a tap target on the phone (loopback sign-in URLs resolve to the phone
rather than the computer running omp), so omp's interactive `login` stays off the
phone allowlist; provider sign-in uses `/api/providers` instead.

## Form asks (omp 18.18.3 and later)

omp 18.18.3 replaced the `ask` tool's `questions[]` with one HTML form
(`arguments.html`). The same parser (`src/sessions/jsonl/ask_form.rs`) reads
questions from the session file and from live `form` requests. The shared
adapter (`src/omp/form_dialog.rs`) offers those requests as `method:"ask"`,
without sending raw HTML or hidden values to the phone. It retains the form's
field map and submits `extension_ui_response` with `data` keyed by control
name, or `cancelled: true`. A rejected field value does not reserve a child
pipe write, so the phone can correct it. Reconnects replay the same questions
with the remaining timeout. Without a live dialog, Pulse can show what is
waiting but cannot submit the form, and it never types answers into a terminal.

### Everything around the questions

The parser reads the whole form, not only its controls. It once kept the title and
the options, so the phone asked "Is it on?" while the paragraphs that said what "it"
was, and what to do, were dropped in the daemon.

INVARIANT: every word and picture a person could read in the form is in exactly one
place on the phone, in the agent's order. `ask_form/read.rs` walks the form once and
puts each block before a question's title, between its title and its answers, between
two choices, after its answers, or after the last question. A property test builds
random forms and counts every word (`every_word_of_a_form_is_drawn_once`).

Blocks are typed data (`ask_form/content.rs`; `web/src/runtime/ask-content.ts`):
`text` in styled spans with links, `list`, `table`, `code`, `mermaid`, `image`,
`svg`, `rule`, and `missing` for a picture that cannot be sent. A client draws an
unknown type's `text`. A question carries them as `before`, `blocks` and `after`, a
choice as `before` and `blocks`, the request as `after`. The rules for titles are in
`title_field`: a legend, a label, or the words before the control that ask. A table
with controls becomes its questions, as in omp's dialog.

Links, files and pages open as they do in a reply (`AskText.tsx`), so
`https://localhost:47990/pin` opens the computer's page and not the phone's. A local
picture is read through `/api/image`. A question grants its own pictures and files,
like a message does: from the open dialog, else from the `ask` call in the
transcript. As in omp's dialog, the path is relative to the project folder and may
leave it. A `mermaid` diagram is drawn by the library omp uses, loaded for the first
one; what it cannot draw is shown as text.

A notification leads with the question and says why it is asked
(`src/omp/ask_words.rs`). It offers the answers themselves only when it says
everything there is to know: one question, nothing cut off, no picture, table or
code, no explained choice, and labels that fit on a button.

The transcript shows a finished ask as it was asked, with the answers marked
(`AskTool.tsx`). It sends the call's arguments to `POST /api/ask/read`, so the one
parser reads them; a second one on the phone would come to disagree with it.

The native terminal can attach images to option notes, but omp 19.1's RPC
form result only reads `data`; it does not accept notes or image attachments.

A form's SVG pictures (inline `<svg>`, or an `<img>` whose `src` is an
`image/svg+xml` data URL) are sent as their text. The daemon takes at most
128 KiB for one and 384 KiB for a form, and none with script, foreign content,
event handlers, entity or processing instructions, or a reference leaving the
document. One it does not take is named as `missing`, never dropped in silence:
the question may be about it. The client draws a picture only through the shared
inert `SvgPreview` `<img>`, and shows its label as literal text, also when it
cannot be drawn. The listing's `pendingAsk` carries only the question, to keep the
ETag-validated session list small.

RPC gives no receipt for an answer, so an answered dialog stays pending (marked
`pulseDelivery`) until something proves it settled. For a form, that proof is the
matching ask call's `tool_execution_end`: the daemon associates dialogs
with the call at `tool_execution_start` and retires its answered dialogs
when it ends. Re-answering from the timeline runs the ask outside a tool
call, so the child extension wraps it in an `omp-pulse-dialog-scope` marker;
dialogs raised between `begin` and `end` belong to that scope, and `end` retires
every answered one. Unanswered dialogs are left for omp's own `cancel`. The
timeline reads a form decision's questions and answers from the result's
`details.answers`, and its questions from the HTML when the result has none.

An answered dialog is no longer a question. The chat's dialog sheet never shows a
handed-off dialog as the one to answer: it shows the next unanswered one, else one
whose delivery is in flight, refused or unknown, else the one just answered
while the ask is still running. This keeps the sheet open between older
omp's per-field prompts. Otherwise it closes, with no "Question waiting" pill.
`/api/awaiting` and the listing ignore handed-off child dialogs.

## A question must outlive the socket

The desktop broadcasts each `ui-request` exactly ONCE. A phone whose socket is shut
at that instant (an asleep tab, dropped cellular, or this daemon having just been
restarted) used to lose the frame entirely: it fanned out to zero clients and the
desktop agent then blocked forever on an answer nobody could be asked for. Measured
exactly that (`clients: 0` at the moment an `ask` was raised).

It is NOT sufficient that the owner re-offers its dialogs. The phone is a WS client
of this daemon, and a frame broadcast while it was away is gone. So the daemon keeps
every owner's outstanding dialogs: the child manager for its children, and the
desktop link per linked omp (`src/omp/desktop/dialogs.rs`).
`src/server/http/socket.rs` captures a complete pending snapshot after subscribing
and before awaiting history, then replays it on attach. Session, daemon generation
and revision fence that snapshot against queued older events, settling a missed
closure without retaining an unbounded log of closed IDs.

## Finding the blocked conversation

A tap on a waiting chat in the list opens its question there, with everything the
agent wrote (see [the sheet](#the-sheet)); answering goes to the exact request ID.
Dialogs of an extension open in their own conversation.

`GET /api/awaiting` answers "which sessions are holding a question", from the child
manager's pending dialogs and the desktop link's together. It is
deliberately NOT part of `/api/sessions`: that payload is ETag-validated against
file state (1.87 MB down to zero bytes on a steady poll), and a pending dialog is not
a property of the file, so folding it in would either defeat the validator or make
it churn every poll.

The inbox fetches it alongside the listing and re-renders only when the set changes,
because the list's own re-render is keyed on a signature the flag is not part of.
`asking` outranks every other row state (`inboxState` in
`web/src/app/session-format.ts`): it is the one case where the agent cannot proceed
without this person.

## Child startup errors

If omp exits during a cold start, the daemon drains its stderr before settling
the open or send. The phone keeps the bounded, escape-stripped diagnostic
instead of replacing it with a generic stopped-agent message. This preserves
the configuration file and entry when omp reports an invalid rule.

## Permissions and plan approvals

omp marks a `select` that asks for permission with `approval: true` (19.7.1) and adds
`toolCallId`, `parentToolCallId` (a call made from eval or a `bash` tool command) and,
for its own plan review, `planFilePath`. They pass through the daemon unchanged. The
sheet titles the question Permission needed or Review plan, names the call it gates
(`web/src/domain/approval-context.ts`) and opens the plan. omp names the plan file
absolutely, inside the session's artifacts, which `/api/file` serves only as
`local://`. Older omps send none of the fields and keep the plain sheet.

## Phone controls in the child

omp's RPC has no in-place tree moves, entry labels or shell commands excluded
from model context, and had no plan mode before 19.8.3. Pulse uses the owner's
extension for those controls across supported versions.

Every child the daemon spawns (`child_args` in `src/omp/child.rs`) therefore loads
one more extension with `-e`: `extensions/omp-pulse-child.ts`, embedded in the binary
and written to `<state dir>/child-extension/omp-pulse-child-<sha256 prefix>.ts` at
startup and before each spawn (`src/omp/child/extension.rs`). The name carries a
content hash, so a new daemon never edits a file a running child loaded. Each spawn
refreshes its own copy's mtime, and another version's copy is pruned only after an
hour untouched: two daemon builds can share a state dir (a deploy or rollback
overlap), and a child still booting needs its `-e` path on disk. The user's own
terminal omp never loads it; `-e` adds to the extensions omp discovers and replaces
none.

The extension registers `pulse-plan`, `pulse-goto`, `pulse-label` and `pulse-bash`.
omp runs an extension command when an RPC `prompt` starts with `/name` (agent-session
`#tryExecuteExtensionCommand`, even mid-turn), but such commands produce no RPC
output. So the daemon sends `/pulse-x <reqId> <json>` with an RPC id
`pulse-ext:<reqId>` (kept apart from `pulse-prompt:` receipts and turn tracking), and
the extension answers with a `setStatus` UI frame keyed `omp-pulse:<reqId>`.
`dispatch_value` settles the waiter from that frame and forwards neither it nor the
command's `prompt_result` to the phone. A waiting control keeps the child busy for
the reaper; a child exit wakes every waiter. The web hides any `pulse-*` name from
its command lists (`isInternalCommandName`).

Before the first control on a child, the daemon checks that omp's command catalogue
lists `pulse-plan`. An extension that failed to load would otherwise turn
`/pulse-plan …` into a message to the model. Without it every control fails with a
sentence.

What each control uses (tree navigation verified with omp 18.10.4):

- **Edit this prompt / Continue after answer** (`tree_goto`): the managed
  extension calls the live `AgentSession.navigateTree(id, {summarize:false})`.
  Prompt editing targets the user entry and restores its text to the composer;
  continuing after an answer targets that exact assistant entry and retains the
  answer in model context without preparing another prompt. `/api/tree` supplies
  separate `resumeTargets` for completed sibling answers; aborted, errored and
  tool-call entries are excluded.
  omp keeps an in-place move only in memory (its loader takes the branch from the
  LAST physical entry), so the extension then appends a metadata-only `custom`
  entry `omp-pulse-goto` whose parent is the new position and flushes. The TUI,
  `read_tree` and `src/sessions/branch.rs` all follow it. `/api/history` still
  serves every physical entry, so the web drops abandoned turns itself
  (`web/src/runtime/branch-view.ts`: from the newest marker back it keeps only the
  marker's ancestor chain) and re-seeds from the tail when a new marker arrives.
  In-place navigation is refused while the agent runs. A session the laptop owns
  keeps the file fork (`branch.rs`) and refuses the in-place move.
- **Labels** (`tree_label`): `ctx.sessionManager.appendLabelChange`. The documented
  `pi.setLabel(id, label)` only renames the extension (omp's `loader.ts`).
  `/api/tree` rows carry `label` (the newest `label` entry for the id wins; empty
  clears).
- **Plan mode** (`plan_mode`) and **`!!`** (`/api/bash` with
  `excludeFromContext: true`) need the live AgentSession, which no extension API
  exposes. The extension reaches it through the host's module namespace,
  `pi.pi.AgentRegistry.global().get(ctx.agent.id).session`: the same registry omp
  attaches every session to. Every method is feature-detected. A missing one fails
  that control with "This omp version can't do that from the phone yet." and never
  throws into omp.
  - Entering plan mode follows the TUI's `#enterPlanMode`: the goal guard,
    `setPlanModeState`, the built-in `write` added to the active tools, a
    plan-proposal handler, a steer of the plan context when mid-turn, and a
    `mode_change` `plan` entry. If the plan role changes model or thinking
    effort, the entry records the previous settings so they can be restored even
    after reopening the conversation. Leaving restores the tool layout, appends
    `mode_change` `none` and aborts a running turn as the TUI does. omp 19.1
    replaced `xd://` tool devices with tool commands: the extension
    reads the mounted set from `getMountedToolCommandNames()` there and from
    `getMountedXdevToolNames()` on 18.22, and the model proposes through omp's
    `propose` command (inside `bash` when bash is active, a top-level tool
    otherwise) instead of a `write` to `xd://propose`.
  - The proposal handler follows ACP's `#handleAcpPlanProposal`. It asks the phone
    through `ctx.ui.select` ("Plan ready: …" with Approve and run, Approve with
    compaction, Approve in a fresh conversation, Keep planning, Discard), which is
    the existing dialog sheet, and it survives reconnects like any dialog. Approval
    exits plan mode, restores the tools and keeps the plan file readable for the
    execution turn. A desktop omp's own plan review reaches the phone the same way
    (see [desktop-integration.md](desktop-integration.md#plan-review-from-the-terminal)).
  - Re-answering a historical question runs omp's `AskTool` inside an
    `omp-pulse-dialog-scope`. omp 18.22+ recovers only HTML forms, so an older
    `questions[]` call is converted to the equivalent form first; on 19.1 the ask
    raises one `form` request, which the daemon handles like any child form.
  - Both `!` and `!!` call
    `session.executeBash(cmd, onChunk, {excludeFromContext, useUserShell: true})`.
    Plain `!` includes its output in context; `!!` marks the `bashExecution`
    entry so `convertToLlm` drops it. The composer labels the configured user
    shell and piped output (no terminal PTY). The reply goes through
    `bash_result_from_data` and the WS `bash_result` frame.
  - Both forms require the managed extension: native RPC `bash` would silently
    change user-shell semantics and is not a fallback. `onChunk` batches output
    into at most one
    `setStatus` frame per 100 ms, keyed `omp-pulse-out:<stream>` (newest 64 KiB kept
    between frames). The daemon re-sends each as a `bash_output` WS frame
    `{id, text}`, `id` being the `runId` the client gave `/api/bash`; the Terminal
    tab (`web/src/app/tools/TerminalTab.tsx`) appends the frames of its own run
    (newest 64 KiB) until the reply replaces them.

Plan state on the phone comes from the transcript: the newest `mode_change` on the
loaded branch (`web/src/runtime/plan-state.ts`), plus each `plan_mode` reply. That
survives reloads and reconnects without a new protocol. It is also what the TUI
restores from on resume. To keep it true, the extension reconciles the live session
with the branch's mode on `session_start`, `session_switch`, `session_branch` and
`session_tree`. RPC itself never restores plan mode, so a respawned child would
otherwise drop it silently.

omp 19.8.3 added its own `/plan` over RPC (`rpc-plan.ts`). Pulse keeps its helper:
omp's review offers only approve or refine, keeps the session's model and ends with
the worker. The two share one journal, though. omp's controller appends `mode_change`
`none` on every transcript change, after the extension's hooks have restored plan
mode, so the extension waits for `waitForSessionTransition()` and records `plan`
again when the session is still planning. `get_state.planModeEnabled` settles the
phone's state only while the journal has not. `e2e/omp/verify-modes.py` kills a real
worker to check all of it.

One gap in either version: omp writes a brand-new chat's file only after
the first reply, so a reload between turning plan mode on and that reply shows it off
until the entry lands.
