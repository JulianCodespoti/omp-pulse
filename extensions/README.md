# extensions/

The two omp extensions the daemon carries. The omp
extensions are TypeScript loaded by omp itself through its extension API; the
daemon embeds their source, and the `pulse-*.ts` modules they import, at compile
time with `include_str!`, so a binary always ships the version it speaks to and
an edit here needs a Rust rebuild.

## `omp-pulse-child.ts`: inside the daemon's own children

Phone controls for the omp children the daemon spawns with `--mode rpc-ui`.
Across omp 18 and 19, the daemon sends plan controls, tree navigation, entry
labels and user shell commands as RPC `prompt` slash commands (`/pulse-plan`,
`/pulse-goto`, `/pulse-label`, `/pulse-bash`). The extension replies through
`setStatus` frames that the daemon intercepts and never forwards.

- Embedded by `src/omp/child/extension.rs`, which writes it to
  `<state_dir>/child-extension/` (atomically, versioned per build) and passes it
  with `-e` to each child it spawns.
- Never installed into the user's own omp.
- After a normal turn, `composer.predictions` allows one metered side request
  through the active session. This replaces the interactive composer's
  prediction step in `rpc-ui`. Desktop sessions still make their own requests.
  Both record the offer in `model_usage`, so reconnecting only reads it.
- `before_agent_start` tells the main agent which rich blocks the phone draws.
- `/pulse-command-templates` exposes loaded project template metadata without
  copying template bodies. `/pulse-bash` uses the configured user shell for both
  context-including and context-excluding execution, with piped output.
- omp loads its model list once, at startup. `/pulse-refresh-models` brings a
  long-running child up to date before its picker or catalogue is read, and
  asks a model's own provider when choosing one the child has not heard of.
  The desktop extension does the same through the shared `pulse-models.ts`.
- Exact queue snapshots, removal and promotion share `pulse-queue.ts`. The daemon
  materialises its content-addressed support file before the child entrypoint;
  unsupported owner methods fail explicitly rather than falling back to text.

## `omp-pulse-control.ts`: inside the desktop omp

The desktop link and desktop controls. It runs inside the user's own omp
process, the only process allowed to write its session file, and dials the
daemon over one loopback WebSocket (`link.json` in the daemon's state
directory names the port and token): the agent's own events and the dialogs its
terminal shows go out, and prompts, steers, aborts, renames, model and reasoning
changes and dialog answers come back, executed through omp's API. The phone
therefore never becomes a second writer. How this fits the other live paths is
in [docs/internals/desktop-integration.md](../docs/internals/desktop-integration.md).

- Embedded by `src/omp/desktop/install.rs` and installed into omp's agent
  directory (`extensions/`) by `omp-pulse setup` and
  `omp-pulse desktop-control install`. The installer respects omp's agent
  directory and profile configuration and refuses to overwrite a file that does
  not carry its managed marker.
- `omp-pulse-control.ts` is the entrypoint: the link itself (dial, hello,
  receive, control), the owner subscription and the event hooks. What the link
  carries is in the `pulse-control-*.ts` modules beside it, one per topic; a
  request goes through `pulse-control-dispatch.ts` to its handler. Modules
  never import the entrypoint: what they need from it is on `BridgeState`
  (`pulse-control-types.ts`).
- The installer writes those modules and the shared `pulse-*.ts` ones under the
  private, content-addressed `pulse-support/` directory outside extension
  autodiscovery, then installs the entrypoint with its matching imports. The
  directory name is a hash over all of them, so a change to any module makes
  an installed entrypoint out of date. Existing unequal content-addressed files
  are refused, not overwritten. A new module goes in the list in `install.rs`.
- The entrypoint contains the placeholder `__OMP_PULSE_STATE_DIR_JSON__` exactly
  once, and no module contains one. The installer replaces it with the daemon's
  state directory as a JSON string literal, which is how the extension finds the
  daemon; an embedded entrypoint with any other count of placeholders is refused.

### Sessions started by tools

A Bash tool that runs `omp -p` starts a separate main session. Unlike a
`task` transcript, it sits beside ordinary chats. The managed control
extension records `omp-pulse-helper` at the start of a fresh `print` or
`json` session when omp supplies both `PI_SESSION_ID` and `PI_TOOL_CALL_ID`.
The entry names the new session, the calling session and the tool call.
Pulse omits it from the catalogue that feeds chat lists, history search and
Director. The file still opens by path. Starting a terminal chat, continuing
a conversation or forking one does not mark it as a helper.

For `--no-extensions`, apply [the native patch](../scripts/omp/tool-origin-v19.8.14.patch)
to a checkout of `can1357/oh-my-pi` at `v19.8.14` with `git apply` and build
omp from that checkout. Pulse does not install or patch omp. Only the child
needs the change. The CLI passes the two IDs to the allocator of a fresh
headless session. It writes `toolOrigin` in the session header with the same
three IDs. The extension skips that session. The field does not change how
omp resumes or forks a conversation. To test the resulting executable here:

```sh
OMP_BIN=/absolute/path/to/patched/omp OMP_PULSE_TEST_NATIVE_ORIGIN=1 e2e/run.sh e2e/omp/verify-helper-origins.mjs
```

An unpatched child without the extension, a cleared environment or a marker
outside the header window can leave a helper visible. A shell that keeps both
IDs after a tool finishes can pass them on to a manual print run. Pulse never
guesses from a title, folder or prompt. To recover older launches, run this offline
with the paths for the relevant omp profile (the log directory is optional):

```sh
node scripts/omp/helper-origins.mjs ~/.local/share/omp/sessions ~/.local/state/omp/logs > candidates.json
```

Review the file before using it. `pid` matches a Bash spawn to omp's start
log within the tool call. `argv` matches a single session created during
the call to an expanded print argument. Identical prompts and missing logs
can make this ambiguous. Check the parent tool calls, especially for
interactive launches. The script prints IDs and the evidence type only.

Copy the approved entries into `helpers` in `.pulse-origins.json` at the
root of the sessions directory. To bring back a helper, even one marked by
the extension, add its ID to `visible`. Preserve any existing entries. Pulse
reads this file on the next catalogue scan and ignores malformed files and
files larger than 1 MiB. No transcript needs editing.

```json
{
  "helpers": [{"sessionId":"child-id", "parentId":"parent-id", "toolCallId":"call-id"}],
  "visible": ["another-child-id"]
}
```

## Tern

There is no Tern plugin or helper. The control extension (`omp-pulse-control.ts`)
links from a Tern pane like any other terminal; "Open on laptop" can also launch
a Tern tab directly (see [docs/user/configuration.md](../docs/user/configuration.md#tern)).

## What Pulse uses that omp does not promise

omp publishes about nine releases a week and makes no compatibility promise for
most of what follows. Each row is used through a real desktop omp, a real worker
or both by `e2e/omp/verify-private-surfaces.py`, which runs on every new omp
release (**Upstream omp compatibility** workflow). A new dependency on omp
internals needs a row here and a check there.

| Surface | Used in | What Pulse loses | Supported route, and why it is not used |
|---|---|---|---|
| Live `AgentSession`, through `pi.pi.AgentRegistry` | both | model, reasoning, queue, plan and cost controls | none for a desktop session; RPC covers parts for a worker |
| Shared UI object (`ctx.ui`), patched in place: `setWidget`, `setOwnedWidget` (19.3.0+), `setStatus`, `notify`, `setEditorText`, `pasteToEditor` | control | what other extensions show in the terminal | none |
| The same object's dialogs: `select`, `confirm`, `input`, `editor`, `askDialog`, `formDialog`, `declinableFormDialog` (19.4.1+), `approve` | control | answering a desktop chat from the phone | approvals only: `ctx.resolveToolApproval` (19.4.3) cannot answer a provider's safety check or a restricted folder, which `approve` can. `searchSelect`, the terminal's `/review` picker, is not mirrored |
| Queue: `agent.peek*Queue`, `replaceQueue`, `peekLiveSteeredMessages`, `peekDeliveringMessages`, `promoteQueuedMessage`, `withdrawQueuedMessage`, `clearQueue` | `pulse-queue.ts` | removing, editing or promoting one queued message | RPC `remove_queued_message` and `promote_queued_message` match by text, so they pick the wrong one of two equal messages |
| Run state: `isStreaming`, `isCompacting`, `isRetrying`, plus `isRunActive` and `wakeSources` (18.21+) or `hasPendingAsyncWork()` (earlier desktops) | `pulse-quiet-run.ts` | hearing that an agent waits for background work when omp had announced that it goes on | none: omp announces each loop once, and neither `agent_end` nor RPC says it later |
| Plan mode: `setPlanModeState`, the plan proposal handler, tool presentation | child | plan mode from the phone, and the write guard while planning | RPC `/plan` (19.8.3) offers approve or refine only and is lost on a respawn; `ctx.sessionModes` works in the terminal only |
| Tree moves with a re-asked question: `recoverAskQuestions` (before 18.18.3), `recoverAskHtml`, `AskTool` | child | answering an old question again | RPC `navigate_tree` (18.13.2) refuses such a question |
| `executeBash` | child | the Terminal tab, and `!!` output staying out of the model's context | RPC `bash` (`excludeFromContext`, 18.18.1) neither streams nor runs the user's shell |
| Deep import `config/registry` | both | settings and spending limits | documented by omp |
| Deep imports `slash-commands/builtin-registry`, `slash-commands/acp-builtins` | control | the slash palette and commands run from it | none |
| Deep imports `modes/rpc/rpc-btw`, `rpc-goal`, `rpc-model-picker` (19.1+, earlier versions use the model catalogue), `rpc-subagents` | control | side questions, goals, model picker and subagents of a desktop chat | the RPC commands themselves, which a terminal omp does not serve |
| Deep import `config/service-tier`, and `@oh-my-pi/pi-ai` tier tables | `pulse-model-speed.ts` | Fast and Slow for a model | none |

The daemon has three more, checked by the same suite: session file entries
(`src/sessions/`; [documented by omp](https://github.com/can1357/oh-my-pi/blob/main/docs/session.md)),
the `model_usage` and `auth_credentials` tables of `agent.db`
(`src/sessions/model_usage.rs`), and the `files` and `messages` tables of
`transcripts.db` (`src/server/http/search.rs`). RPC frames are
[documented](https://github.com/can1357/oh-my-pi/blob/main/docs/rpc.md).

Deep imports are made at runtime: a moved file then costs one feature, where a
static import would stop omp loading the extension at all.

## Tests

`extensions/test/*.test.mjs` run under `node --test` (the gate's "extension and
tooling tests" step) and import the extension source directly:

```sh
node --test "extensions/test/*.test.mjs"
```

End-to-end coverage with a real omp is in `e2e/omp/verify-bridge.mjs`,
`e2e/omp/verify-desktop-control.py`, `e2e/omp/verify-desktop-dialogs.py`,
`e2e/omp/verify-private-surfaces.py`, `e2e/omp/verify-tern-handoff.mjs` and `e2e/browser/verify-plan-tree.mjs` (see
[e2e/README.md](../e2e/README.md)).

## On-demand knowledge

`pulse-library.ts` is shared by the desktop and child extensions. When enabled
under **Director → Memory**, `pulse_lookup` searches or opens a lesson or a
message in the current project, and `pulse_learn` saves, revises or withdraws a
page. Capture mode advertises only the writer. Off advertises neither. A change
in tool availability needs a fresh omp process. No pages are appended to the
system prompt. The desktop endpoint authenticates requests using its existing
loopback link, binds them to a live session owner, and rejects browser origins.
The isolated idle-review job has no tools. See [Memory](../docs/user/knowledge.md)
for boundaries, expiry, corrections and the optional review.
