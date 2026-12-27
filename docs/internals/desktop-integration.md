# Desktop integration

This page covers how the daemon reaches conversations a desktop omp owns: the
desktop link, desktop model control, subagent transcripts and follow-ups, and
moving a conversation to a laptop terminal. The overview, including why there are
three live paths, is in [architecture.md](architecture.md#the-live-paths-and-why-there-are-three).

## The desktop link

The desktop omp runs the omp-pulse extension (`extensions/omp-pulse-control.ts`, with
the `pulse-control-*.ts` modules it imports; layout in
[extensions/README.md](../../extensions/README.md#omp-pulse-controlts-inside-the-desktop-omp)).
It reads `link.json` from the daemon's state directory (`{version, port, token,
pid}`, mode 0600, published by every daemon start) and dials one WebSocket to
`ws://127.0.0.1:<port>/link` with the token as a Bearer header. The listener binds
loopback only, whatever `--host` says, and refuses any request that carries an
`Origin`, so a web page cannot reach it. The first frame is `hello`: the protocol
version (`desktop::PROTOCOL`, currently 3), the omp's pid, its exact session file,
whether a turn is running, its capabilities, its current notices, its open dialogs
and its subagent roster. After it the owner sends the same `AgentSessionEvent`s
`omp --mode rpc-ui` prints — with assistant `message_update`s compressed to one
initial snapshot plus compact `message_delta` frames and gated by a `watch` frame
the daemon sends only while at least one phone watches the conversation — and
`src/omp/desktop.rs` (`desktop/stream.rs`) reconstructs or synthesises events into
the child-event channel, so a laptop turn reaches the phone through the child
pipeline unchanged (delta encoding, listing refresh, activity, the completion buzz).
The daemon sends `rpc` frames and the owner answers each with `rpc_result`;
`src/omp/desktop/rpc.rs` holds the closed set of methods with their size, timeout
and capability limits. A session switch
(`/resume`, `/new`, a branch) sends a second hello on the same socket, which rebinds
in place, so a request in flight across the switch still gets its owner's answer.
An extension speaking another protocol gets one `refused` frame, shown once as a
terminal notice.

The connection is the liveness. An omp that exits closes its socket; a closed link
counts as reconnecting for 3 s before its turn is declared ended, which covers a
session switch or a daemon hiccup without a false "turn ended".

A turn can end while there is no link, as during an update of the daemon. The extension
keeps how the last run stopped, and the agent's last message, until the next hello
brings them as `missed`; the daemon publishes them as if they had just been sent. Only
the last run counts: a new one or a switch to another chat drops them, and so do ten
minutes, because a daemon that somebody starts later must not ring once for every omp
that is open. Without `missed` a hello only says how the run stands.

Phone prompts and Stop go back as `rpc` requests. The owner processes prompts
through `AgentSession.prompt` and native skill invocation, preserving normal magic
keywords, model mentions, templates, images and steering/follow-up queues. Plain
Stop uses `ctx.abort()`. Stop with queue recovery first withdraws held messages
and lets eligible running tools continue, as omp does for a redirected turn.
Queued Edit and Remove select an exact owner-issued object ID through
`extensions/pulse-queue.ts`, preserving photos and hidden companions even among
identical texts. Steering and follow-up rows already taken by omp are read-only.
Promotion delegates to native `promoteQueuedMessage` with a one-shot, exact-index
matcher; the native owner still performs its single queue move, idle drain and
retry unblocking. No mutation falls back to text matching. Recovery responses have
the native 64 MiB bound rather than the 512 KiB settings bound; older extensions
without queue recovery refuse recovery instead of claiming their queues are empty.
The owner stays the only writer, so this is also the strongest ownership proof
`write_path` and `ChildManager::open` consult. A desktop omp running without the
bundled extension stays read-only from its session file.

Remove sends `discard: true` to an owner advertising `discard_queued_message`.
It leaves no draft. Before replying to a restoring Stop or Edit, the extension writes the
withdrawn text and photos to the same per-session journal the daemon reads
(`queue-recovery/` in the state directory) and returns its `recoveryId`. A record too
large for the link frame stays intact on disk and the reply carries only
`recoveryPending`; the daemon replays it one record at a time. The phone
acknowledges a record with `acknowledge_queue_recovery` only after its own draft save.
See [delivery.md](delivery.md#withdrawn-native-queues).

The extension translates the owner's `agent_end.willContinue` into RPC
`isTerminal: false`. A logical turn stays running through compaction, retry and
continuation pauses, including link reconnects; settings and close requests
remain blocked during those pauses. Only a terminal owner end clears the turn.
Losing the owner connection is not successful completion.

Read-only `get_prompt_config` and `get_model_mention_choices` expose the owning
session's effective keyword settings/tool eligibility and scoped model choices.
The phone never substitutes local defaults when this metadata is unavailable.

The extension mirrors the shared native UI's notices, status text, text widgets
(including `setOwnedWidget`, where omp 19 sends each extension's own) and
prepared editor text after Pulse initialises, while still invoking the original
terminal methods. Bounded current feedback and stable draft IDs survive link
reconnects; clear operations and owner changes remove stale state.
OMP 18.8.6 exposes no getter for earlier notices/status/widgets, so calls made by
other extensions before Pulse's initialisation cannot be recovered. The native
stdio path captures its startup frames independently.

Only the interactive main session links (subagents share the process, and their
hello would rebind the link to the subagent's session), and the daemon's own
children are excluded by `OMP_PULSE_CHILD=1`. With no desktop omp running there is
no connection and nothing to watch, so a phone with no desktop omp is not woken. A
daemon restart drops every link; each extension redials on a backoff (0 s, then
0.25 s up to 15 s, starting over after a link that lasted 5 s) and re-reads
`link.json` each time, so it finds the new port and token.
`e2e/omp/verify-bridge.mjs` proves the loop end to end.

## Desktop control: model settings and compaction

Desktop model and reasoning settings ride the same link as `rpc` requests.
The daemon resolves the existing process owner before routing a
request. omp applies settings through its own API and returns observed state;
native session navigation is blocked while an asynchronous settings change is
applying. No second writer or direct session-file edit is introduced.
`omp-pulse setup` installs the extension and `omp-pulse desktop-control install`
reinstalls it. Daemon startup only refreshes a managed copy that was installed
for its own state directory (`refresh_extension`), so a deploy reaches the desktop
at its next omp start, while isolated harness daemons, whose state directory
differs, cannot rewrite the user's installed extension. Startup never installs
one that is missing.
`e2e/omp/verify-desktop-control.py` covers it.

Delivery modes, auto-retry, fast/slow mode, side questions (`/btw`), goal mode,
plan mode toggles, HTML export, model picker queries, session stats, context
clearing (`clear_context`), queue promotion, retry/branch-summary cancellation,
and safe slash commands (including `/mcp`) all ride the desktop link through
the active desktop `AgentSession` when the installed extension advertises their
capabilities (`session_settings`, `btw`, `goal`, `plan_mode`, `export_html`,
`model_picker`, `session_queries`, `clear_context`, `promote_queued_message`,
`abort_retry`, `abort_branch_summary`, `slash_commands`, `interrupt_prompt`).
Older extensions without delivery-mode setters still report `settingsReadOnly: true`,
and unknown modes remain Unavailable; no default selection is invented.
Commands that wait for the owner to finish something (a prompt's admission,
compaction, context clearing, a tree move, a slash command that starts a turn)
run outside the extension's control queue: omp awaits this extension's own
session handlers before those complete, and Stop must still get through.
Context snapshots carry the native-clock start of their measurement so a response
started before compaction cannot restore a stale percentage.

Phone-initiated compaction of a desktop-owned session rides the same link:
`ExtensionContext.compact` runs in-process on the host, so the single-writer
invariant holds.

The owner also forwards what the phone needs to stay current without polling:
omp `notice` events (such as `task.autoParallel` suggestions, shown as toasts), the
live todo phases, `agent_pause` as a background wait (see
[session-state.md](session-state.md#background-waits-approvals-and-owner-todos)),
mirrored select metadata (`selectionMarker`, `checkedIndices`, `markableCount`,
`initialIndex`), each model's thinking capability including Auto for models omp has
not verified yet, and command catalogue updates after a plugin or extension reload.
Todo edits (`set_todos`), Continue and Stop and send queued ride the link as `rpc`
requests to the owner, gated by the capabilities its hello names; the owner compares
the current plan before committing a todo edit.

## Plan review from the terminal

omp 18.22 exposes a native plan review (`plan_review_requested`/`plan_review_resolved`,
`getPendingPlanReview()`, `resolvePlanReview()` with stable choice IDs). The extension
mirrors it to the phone in the vocabulary every dialog uses: a `select` titled
"Plan ready: …" with the plan preview and the review's choices, followed by an `input`
for a choice that takes feedback. The terminal and the phone race and the owner
arbitrates: whichever resolves first wins, and the other side's dialog is withdrawn
with a `cancel`. A review still pending when the phone reconnects is offered again.
Execution uses the terminal's selected tier; the phone does not pick one.

## Subagent roster, transcripts and direct follow-ups

The extension tracks active and completed subagents through `pi.pi.AgentRegistry`
and publishes bounded `live_agents` frames on the desktop link (`src/omp/desktop/agents.rs`).
`GET /api/agent-transcript` reads a subagent's session file over the link via the
`read_agent_transcript` RPC method rather than opening an uncoordinated local reader,
checking the parent session, agent identity and byte cursor (`MAX_SAFE_CURSOR`).

The Agents conversation sends direct replies through the `agent_command` (`chat`)
RPC method on the desktop link, separately from preparing a main-chat draft.
Running, idle and parked subagents are eligible; cancelled agents, advisors,
ambiguous identities and unavailable owners are refused. The route never starts a
replacement child or silently falls back to the main conversation.

Admission checks the captured daemon binding, parent session, desktop connection,
scoped agent identity and creation time, so replacement or disconnection cannot
replay a reply into a new owner. The UI prevents duplicate dispatch and retains
refused or unconfirmed text.

Native omp does not include an expected agent reference/creation time or callback
receipt on `agent.chat`. Its host can await parking before re-reading an agent ID,
so the daemon's fences cannot make that final host-side replacement/cancellation
window atomic; a successful call reports owner acceptance on the link, not
confirmed execution inside the subagent turn.

## Laptop handoff

`POST /api/desktop/open` (`src/terminal/handoff.rs`) first checks whether an
existing Tern pane holds the exact session file and, if so, reveals that
pane. If Tern cannot reattach a retained window and another window is
already open, Pulse moves the same tab into the attached window without
resuming the session. With no existing pane, it moves an idle conversation
to a new terminal tab.
The `terminal` setting (`auto`, `herdr`, `tern`) applies to new tabs. Auto
prefers an attached Tern window, then a running herdr server, then a running
headless Tern daemon, then starts herdr.

Both launchers run `omp --resume <file>`. The extension links the new owner
back to Pulse. Herdr groups tabs into `Pulse mobile`, `Pulse mobile 2` and
so on, without changing focus. Tern creates a tab in `Pulse mobile` and
shows it. `POST /api/desktop/close` asks the linked owner to exit if idle,
regardless of which terminal hosts it.

With `waitForIdle: true`, a busy phone-owned chat queues the handoff instead
of refusing it. `GET /api/desktop/open?session=…` reports the outcome without
starting another job. Requests for the same chat join the pending handoff.
Waiting does not block a phone reply, and the queue is cleared on daemon restart.

If herdr is chosen while stopped, handoff starts it and waits for its API before
releasing the phone owner. Only a structured server-not-running response permits
startup; timeouts and protocol errors never launch a competing server. Busy or
foreign-owned conversations are refused before startup and checked again afterwards.

`src/terminal/herdr_startup.rs` validates the selected herdr's configuration with
`herdr config check`, then atomically sets only
`session.resume_agents_on_restore = false`, preserving comments, permissions and
symlink targets. Otherwise herdr can restore saved conversations still owned by phone
children; even a schema error can enable that behaviour by falling back to defaults.
Layout and history remain, but only the selected conversation resumes. A running
server's config is untouched. On systemd Linux, startup uses a separate user scope so
restarting omp-pulse cannot kill herdr.

**INVARIANT: the TUI starts only after our own child for the session has exited.**
Signalling is not enough: omp flushes the session on SIGTERM. The handoff
reaches the terminal before retiring the phone child. It checks idleness
under the same gate that admits RPC, so a racing prompt or background job
cannot be cut off. While that move is in progress, `ChildManager::do_open`
refuses to spawn a second child for the same path.

`e2e/omp/verify-laptop-handoff.mjs` proves it against a throwaway named herdr
session; `e2e/with-test-daemon.sh` isolates both `HERDR_SESSION` and
`HERDR_CONFIG_PATH`. The suite covers cold start, saved-layout restoration without
bulk session writers, failure preservation, and herdr surviving daemon shutdown.

## Laptop sessions in the list

How the phone's list shows sessions open on the laptop, and how laptop-driven turns
are told apart from open-but-idle ones, is in
[web-client.md](web-client.md#laptop-visibility-and-read-state). A linked desktop omp
reports its own running state and open dialogs over the desktop link, whatever
terminal hosts it, and that feeds the listing's running and waiting state for laptop
TUIs; an omp without the link is inferred from its session file. Checking it against
a deployed daemon is described in [deploying](../contributing/deploying.md).
