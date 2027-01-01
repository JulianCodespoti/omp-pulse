# End-to-end suites

Every suite here runs against a throwaway daemon that its own run starts. They
spawn real `omp` children (about 280 MiB each) and are never part of `cargo test`. Where these
suites sit among the project's other tests, and which ones the gate runs, is in
[docs/contributing/testing.md](../docs/contributing/testing.md).

## Rules

1. **Only through the harness.** `e2e/run.sh` wraps every suite in
   `e2e/with-test-daemon.sh`; if you run a suite by hand, wrap it yourself. Never
   point a suite at a daemon you did not start: the conventional port of a real
   daemon, 7682, is refused, and a suite must fail with a clear message rather
   than fall back to a real token when the harness variables are missing. A
   suite that once reached a real daemon delivered its test prompts into a live
   conversation.
2. **Never touch real sessions.** Keep test writes out of the operator's session
   store, including `~/.omp/agent/sessions`, `~/.local/share/omp/sessions` and
   named profiles. omp rewrites whole session files; a second writer can destroy history.
3. **Let `e2e/run.sh` decide how many run at once.** It starts as many as the
   machine has cores and memory for, counting the runs of everybody else on it, so
   start as many runs as you like. A suite wrapped by hand is not counted.

## Tiers

A tier is a directory of suites grouped by what running them needs. Each tier
needs everything the one above it needs.

| Tier | Needs | In the gate |
|---|---|---|
| `daemon/` | what builds the daemon and the web client, `curl`, `python3` (with `websockets` for the smoke suite), Node.js | default |
| `omp/` | also omp (`OMP_BIN` or `omp` on PATH). The two terminal handoff suites need a configured model provider; the rest use the scripted model below. Desktop control also needs Chromium and `npm ci` in `web/`; both use the installed `herdr`, else one that is fetched for tests only (`scripts/test/herdr.sh`); the Tern suite needs Linux, `tern`, `xvfb-run`, `Xvfb` and usable GL or software rendering | `--full` |
| `browser/` | omp, Chromium and `npm ci` in `web/` (provides puppeteer-core and vite). No model account | `--changed`, and `--group browser`: every pull request, and `--full` |
| `android/` | also the Android SDK, an AVD and JDK 21; see the header of `e2e/with-emulator.sh` | `--full` |

There is nothing to build first. `e2e/run.sh` builds the daemon and the web client
if their sources changed, with `scripts/release/build-part.sh`: the files a deploy
to your own daemon ships, so what was tested is what goes live.

## Running

```sh
e2e/run.sh daemon                         # every suite in e2e/daemon/
e2e/run.sh omp browser android            # several tiers, in that order
e2e/run.sh e2e/browser/verify-send.mjs    # one suite
e2e/run.sh --changed browser              # the suites that what changed can reach
e2e/run.sh --shard 2/4 browser            # the second of four parts, as CI runs them
e2e/run.sh --jobs 1 --verbose e2e/browser/verify-send.mjs   # everything it said
```

`e2e/run.sh` finds every `*.mjs` and `*.py` directly in a tier directory, runs
it with `node` or `python3` under `e2e/with-test-daemon.sh` (android suites also
under `e2e/with-emulator.sh`), prints one line per suite and the tail of the
output of any that failed. A suite that fails beside others is run again with the
machine to itself, and that is its result: some measure how fast a key press is
drawn. The summary names those that needed it, so that they get fixed. A suite that
runs longer than five minutes is stopped and fails (`OMP_PULSE_SUITE_LIMIT`, in
seconds). With `OMP_PULSE_E2E_FAILURES` set to a folder, each failure leaves its whole
output and screenshots there. Unit tests of the suites' own helpers (`*.test.mjs`,
`test_*.py`) are skipped here; the gate runs them separately.

### Only what a change can reach

With `--changed`, a suite is left out when nothing that it used the last time it
passed on this machine has changed since. The browser itself says which functions of
the web client a suite ran; the daemon, the styles, the packages, the suite with its
helpers, omp and the browser count as a whole. What cannot be told counts as used, so
a suite too many runs, never one too few. `e2e/lib/affected.mjs` says what counts, and
hosted CI runs every suite on every pull request regardless.

To run one suite by hand, wrap it the same way:

```sh
e2e/with-test-daemon.sh python3 e2e/daemon/pulse-smoke.py
e2e/with-test-daemon.sh e2e/with-emulator.sh node e2e/android/verify-native.mjs
```

### The scripted model

Suites that send messages talk to `e2e/lib/scripted-model.mjs`: a server on
loopback that answers from the wording of the prompt ("Reply with exactly: ok"
gets "ok", "numbers from 1 to 400" gets a slow stream, a request for a subagent
gets one). omp is real, with an agent directory of its own, so no account is used
and a run costs nothing. `e2e/run.sh` passes `--scripted-model` to the harness for
you. A suite that asks for something new needs a rule in `answer`.

Set `OMP_PULSE_TEST_MODEL=provider/id` to run the same suites against a real
model with your own omp sign-in.

### Upstream omp compatibility

Run against a published omp binary:

```sh
OMP_BIN=/absolute/path/to/omp OMP_PULSE_CHROMIUM=/usr/bin/chromium \
  e2e/run.sh e2e/browser/verify-ask-compat.mjs e2e/omp/verify-desktop-control.py \
  e2e/omp/verify-modes.py
```

The latest stable release and Android's pinned version run in the scheduled
and manually dispatched **Upstream omp compatibility** workflow. It also keeps
three known protocol versions: v18.10.4 (structured questions), v19.0.0 (HTML
fields asked one at a time) and v19.1.0 (a whole HTML form). To require a
specific path locally, set `OMP_PULSE_TEST_ASK_WIRE=questions`, `fields` or
`form`, respectively. Otherwise the ask suite detects which protocol to check.
Version downloads and a first build need network access. The suites themselves
use loopback only for daemon, desktop link, browser and scripted model traffic;
no model account or `OMP_PULSE_TEST_MODEL` is needed.

Two further scripts are not suites:

- `e2e/fresh-install.sh [path-to-binary]` runs the built binary against a
  pristine `HOME` with no config, token, state or checkout, proving a stranger
  can use it. The default gate runs it.
- `e2e/with-emulator.sh` boots or reuses an emulator, installs a debug APK
  pointed at the test daemon over `adb reverse`, then runs its command. It must
  run inside `e2e/with-test-daemon.sh`.

## What the harness isolates

`e2e/with-test-daemon.sh` starts the daemon that `e2e/run.sh` built
(`OMP_PULSE_TEST_BIN`) with the web client beside it (`OMP_PULSE_TEST_CLIENT`), builds
them itself when it is used by hand, and gives the daemon its own:

- port, which the kernel picks (never 7682);
- token, state directory and sessions root, all under a temporary directory
  deleted afterwards, so `/api/sessions` sees only sessions this run creates and
  the desktop link endpoint, push store and VAPID keys are throwaway;
- named herdr session (`HERDR_SESSION`) and herdr config. Never isolate herdr
  with `HERDR_SOCKET_PATH` alone;
- plugins folder (`OMP_PULSE_PLUGINS_DIR`) and `OMP_PULSE_SKIP_SKILL_REFRESH`.
  The terminal handoff suites keep omp's own agent directory, so the daemon
  must not rewrite the developer's installed `pulse-plugin` skill.

`--isolated-agent` drops provider keys from the environment and also gives the daemon and suite a scratch home, agent directory
and configuration, and `--scripted-model` adds the local model to it. `e2e/run.sh`
passes one or the other for every suite except the terminal handoffs and Android.
If you run a suite by hand, pass the same flag before the command. Suites with a
server of their own install their own `models.yml` and will not run against your
agent directory.

It also unsets the terminal-integration variables (`HERDR_PANE_ID`, `TERN_PANE`,
`TERN_WINDOW_KEY` and friends) so spawned processes cannot inherit the developer's
live terminal session. Tern is isolated with a private `TERN_CONFIG_DIR` and
`TERN_DAEMON_SOCKET` under the temporary directory; unsetting the socket alone
would fall back to the developer's real daemon. `XDG_DATA_HOME` stays real, or
omp's native addon fails to load.

It exports `OMP_PULSE_TEST_BASE`, `OMP_PULSE_TEST_WS`, `OMP_PULSE_TEST_TOKEN`,
`OMP_PULSE_TEST_STATE_DIR`, `OMP_PULSE_TEST_SESSIONS`, `OMP_PULSE_TEST_TMP`,
`OMP_PULSE_TEST_HERDR_SESSION` and `OMP_PULSE_TEST_DAEMON_PID` to the suite.
Fixture session `cwd`s must exist on disk, or omp cannot switch into them.

## Overrides

Machine-specific inputs are resolved in one place, the header of
`e2e/lib/env.mjs`:

| Variable | Meaning | Default |
|---|---|---|
| `OMP_PULSE_CHROMIUM` | browser executable | puppeteer's, else `/usr/bin/chromium` |
| `OMP_PULSE_HEADLESS_SHELL` | `chrome-headless-shell`, for the 120 Hz phone of `verify-reading-position.mjs` (`npx playwright install chromium-headless-shell`) | the one Playwright keeps beside `OMP_PULSE_CHROMIUM`, else that phone runs at 60 Hz |
| `OMP_PULSE_PUPPETEER` | puppeteer module file | `web/node_modules` |
| `OMP_PULSE_WS` | `ws` module file | `web/node_modules` |
| `OMP_PULSE_OMP_MODULES` | an omp checkout's `node_modules` to borrow puppeteer-core and ws from | unset |
| `OMP_PULSE_TEST_MODEL` | `provider/id` of a real model to use instead of the scripted one, with your own omp sign-in | unset: the scripted model |
| `OMP_PULSE_SUITE_LIMIT` | seconds before a suite is stopped and fails | `300` |
| `OMP_PULSE_E2E_FAILURES` | folder that keeps the whole output and screenshots of each failed suite | unset |
| `OMP_PULSE_TEST_REQUIRE_TERN` | `1` turns the Tern suite's named SKIP (missing optional prerequisite) into a failure | unset: skip and exit 0 |
| `OMP_PULSE_SCROLL_SEEDS`, `OMP_PULSE_SCROLL_FROM` | how many new schedules `verify-reading-position.mjs` searches, and the first seed | unset: its fixed cases |

The emulator's overrides (`ANDROID_SDK_ROOT`, `OMP_PULSE_EMU_AVD`,
`OMP_PULSE_EMU_PORT`, `ANDROID_AVD_HOME`, `OMP_PULSE_JDK`) are in the header of
`e2e/with-emulator.sh`.

## Shared helpers (`e2e/lib/`)

- `env.mjs`: the overrides above, `launchBrowser()`, `startWebApp()`,
  `testModel()`. `startWebApp()` is the client that the daemon serves;
  `vite: true` is for a suite that opens single modules of `web/src`.
- `wait.mjs`: `until()` something is so, and `atRest()` for what has stopped moving.
  Use them instead of a pause of a guessed length.
- `painted.mjs`: how far a chat was from its newest message in each frame that was
  painted. A script that measures by itself also sees what nobody was shown.
- `run.mjs`, `affected.mjs`, `coverage.mjs`: behind `e2e/run.sh`.
- `browser-pairing.mjs`: `openPairedPage()` pairs a page by seeding the token
  into `localStorage` before the app boots, so the token never enters a URL.
- `ui-probe.mjs`: contrast, tap-target, clipping and overflow probes, shared by
  `verify-a11y.mjs` and the UI state capture.
- `ux-fixture.mjs`: the synthetic session corpus used by several browser suites,
  the UI state capture and the review daemon.
- `jump-latest.mjs`: the jump-to-latest gesture used by the navigation suites.
- `scroll-replay/`: the chats, the finger and the rules of `verify-reading-position.mjs`.
  `invariants.mjs` says what each rule tolerates and why.
- `session-file.mjs`: `currentFormat()` links fixture entries so omp has no older
  format to rewrite under an open chat.
- `scripted-model.mjs`: the local model described above.
- `png.mjs`: a small decodable picture for photo suites.
- `second-daemon.mjs`: another throwaway daemon beside the suite's own, for suites about two computers.
- `file-write-validation.py`: file-write checks the smoke suite runs.

## Suites

"Model" is whether a suite needs a model to answer: "scripted" is the local one
above, "own" a scripted server inside the suite, and "yes" a real provider. Each
suite's header comment says what it proves and why; exit code is the number of
failures.

| Suite | Tier | What it proves | Model |
|---|---|---|---|
| `pulse-smoke.py` | daemon | REST + WebSocket smoke: API, lazy spawn, watcher, RPC, file writes; skips and names live-child checks without omp | no |
| `verify-answer-loop.mjs` | daemon | every rejection branch of `POST /api/panes/answer` | no |
| `verify-restart-receipt.mjs` | daemon | after two power cuts, one saved message cannot confirm identical sends from both phones | no |
| `verify-swap-sockets.mjs` | daemon | a chat list read crosses a restart notice on each socket, new connections reach the next daemon and a sleeping phone cannot hold it up | no |
| `verify-issue-regressions.py` | daemon | provider-free HTTP smoke: project-scoped search, no HOME fallback and 404 downloads, resume targets, Git conflicts, withdrawn-queue journal replay and acknowledgement | no |
| `verify-session-discovery.mjs` | daemon | real filesystem events reach the listing WebSocket with no polling | no |
| `verify-catching-up.mjs` | daemon | a phone that was put away or stopped reading is brought up to date once over its socket, and ordered to fetch the chat again only where frames were lost | no |
| `verify-continued-copy.mjs` | omp | a message for a chat another omp holds lands once in the copy omp makes, and the phone is taken there; deleting, moving or forking a chat touches no other file | scripted |
| `verify-helper-origins.mjs` | omp | a nested print session stays out of chats, search and Director until promoted | scripted |
| `verify-library.mjs` | omp | real desktop and phone omps share only active project knowledge; history, stale revisions, withdrawal and off | scripted |
| `verify-bridge.mjs` | omp | the desktop bridge makes a desktop conversation live on the phone with the desktop omp as the only writer | scripted |
| `verify-desktop-control.py` | omp | real TUI over the desktop link: model and reasoning changes persist; editor, select and (where supported) whole-form answers reach the same TUI after a phone reload | no |
| `verify-desktop-dialogs.py` | omp | real omp TUI dialogs over the desktop link: a select, input, tool approval, structured ask and (omp 18.18.6+) HTML form ask raised in the terminal are answered or dismissed from the phone, a terminal answer closes the phone's copy, and an exiting omp withdraws them; set `OMP_BIN` to a Tern-managed build for the form ask | no |
| `verify-tern-handoff.mjs` | omp | "Open on laptop" with Tern: a conversation moves into a tab of a private Tern session (re-runs itself under a second harness whose `OMP_BIN` is `tern-omp-wrapper.sh`), is bridged back, and an idle one closes; the user's own Tern session is untouched | no |
| `verify-private-surfaces.py` | omp | every undocumented omp surface Pulse uses, each proved by its effect in a real desktop omp and a real worker; a failure names the surface, what Pulse loses and the omp version | own |
| `verify-laptop-handoff.mjs` | omp | "Open on laptop" moves a conversation into a herdr tab, starting herdr when safe; busy refusals | yes |
| `verify-restart-held-receipt.mjs` | omp | stop the daemon with two sends waiting for an agent: both are known not to have gone and neither is repeated | scripted |
| `verify-notify-e2e.mjs` | omp | a finished turn reaches a subscribed phone | scripted |
| `verify-update-held-order.mjs` | omp | two sends waiting for a free agent go before a third sent after an update, even when one request is repeated | scripted |
| `verify-held-guard.mjs` | omp | let an offline prompt wait through a daemon update, then change the conversation before a slot opens | scripted |
| `verify-desktop-guard.mjs` | omp | send twice from one offline copy to a terminal, stopping the outdated instruction | scripted |
| `verify-lost-admission.mjs` | omp | disconnect while the ledger is busy, then retry or update with two phones away: one saved prompt and one reply per chat | scripted |
| `verify-swap.mjs` | omp | the daemon changes to another build while three agents work: same processes, whole reply, open question answered, waiting messages sent, everything told once; a build that does not work changes nothing | scripted |
| `verify-stop.mjs` | omp | Stop interrupts a turn promptly | scripted |
| `verify-a11y.mjs` | browser | contrast, touch-target size and clipped text across the main surfaces | no |
| `verify-ask-compat.mjs` | browser | real omp asks via structured questions, separate HTML fields or one native form; the pending question survives reload, rejected values can be corrected, and the answers reach the running turn | own |
| `verify-agent-transcript.mjs` | browser | a real subagent's reply is readable from the Agents tab | scripted |
| `verify-batch-pills.mjs` | browser | identical prompts in flight get one status card per row | no |
| `verify-branch.mjs` | browser | rewinding from the Tasks tab's timeline creates and opens the new session | no |
| `verify-chrome.mjs` | browser | app chrome does not bury or crowd the transcript | no |
| `verify-command-shapes.mjs` | browser | each slash command keeps its laptop shape: pickers open their tab, builtins print into a sheet, drills reveal their subcommands | scripted |
| `verify-swap.mjs` | browser | the same change with two chats at work and open, one Pulse runs and one in a terminal, and a message half typed: no frame without the reply, neither shown as stopped, no notice about the connection | scripted |
| `verify-still-working.mjs` | browser | history and the chat list cross two updates during a reply: both phones show the saved messages and drop Stop | scripted |
| `verify-client-update.mjs` | browser | a web client published while the daemon runs: the open page keeps its chunks, hears of the new one and takes it; new pages get it; another daemon's does not count | no |
| `verify-commands.mjs` | browser | slash commands keep their laptop shapes on the phone | no |
| `verify-expanded-twice.mjs` | browser | a template answered before its receipt stays out of the transcript below its answer, on both phones | scripted |
| `verify-compact.mjs` | browser | `/compact` opens the style sheet; confirming Auto compacts the conversation or shows omp's reason why it cannot | scripted |
| `verify-composer-busy-enter.mjs` | browser | Enter steers a busy turn. Stop keeps the draft without sending it (no daemon traffic). | no |
| `verify-composer-input.mjs` | browser | every repeated key reaches the composer, p95 from key to next frame is below 50 ms under 4x CPU throttling, and so is the page's own processor time for a key on such a phone | no |
| `verify-composer-keyboard.mjs` | browser | one steady input and no tabs while typing in a new chat, an existing chat or Director, with both keyboard resize modes | no |
| `verify-composer-parity.mjs` | browser | composer parity with the omp TUI editor against a real child: two tiers, Send disabled when empty, `!cmd` in the Terminal tab | no |
| `verify-composer.mjs` | browser | drafts survive quick session switches, and two related composer faults | no |
| `verify-conversation-images.mjs` | browser | project-relative PNGs in Markdown and HTML render from the session workspace; code examples stay literal and importing a remote image requires an approved host | no |
| `verify-sandbox-images.mjs` | browser | a phone-sized chat paints the sandbox mockup's actual pixels; both labelled image links open the matching full-size picture | no |
| `verify-away-interrupted.mjs` | browser | after a crash, find the saved prompt above the current page but keep the other phone’s identical queued prompt (Linux) | scripted |
| `verify-crash-shell.mjs` | browser | kill the test writer mid-reply, run a command with its replacement and compare a watching phone with a new reader (Linux) | scripted |
| `verify-flight-check.mjs` | browser | close during the version check, then open again and see one prompt and one answer | no |
| `verify-dispatch-twin.mjs` | browser | closing the app before a prompt reaches the daemon keeps its status separate from the same words sent on a second phone | no |
| `verify-uncertain-twin.mjs` | browser | after omp dies, another phone sending the same words cannot hide an unconfirmed send, and Check does not resend it | no |
| `verify-double-send.mjs` | browser | a double tap sends once | no |
| `verify-chat-save-ack.mjs` | browser | close after saving in an existing chat, before the editor hears. Reopen through a different chat. Two phones see one send even inside autosave | scripted |
| `verify-draft-race.mjs` | browser | Send inside the autosave window delivers one prompt to the HTTP boundary and leaves no stale draft | no |
| `verify-edge-feel.mjs` | browser | visible opening frames stay pinned and delayed history never pulls back | no |
| `verify-edge-feel-link.mjs` | browser | a link that has gone dead: waiting for it, and the one indicator that says so, remain clear | no |
| `verify-edit-message.mjs` | browser | Edit from a repeated prompt or a timeline sibling. Checks the real branch prefix, intercepted delivery, photos, cancellation and the original draft. | no |
| `verify-quote-reply.mjs` | browser | selects a reply, opens a recorded multi-file change and checks the exact follow-up at the delivery boundary | no |
| `verify-director.mjs` | browser | open Director from a chat and verify its private session, chat search and tool results through real omp, what it learns, and a job it repeats | own |
| `verify-director-model.mjs` | browser | press a recent model while Director refreshes the list and check that the model under the finger stays put and is selected | own |
| `verify-features.mjs` | browser | the client's core surfaces (collapsed work groups, reasoning disclosure, command labels and output sheets, projects, slash palette, long-press sheet, image prompts, day separators, no overflow, settings), each its own named check; fails on any page error or `console.error` | no |
| `verify-history-autoload.mjs` | browser | earlier history loads by itself on scroll-up | no |
| `verify-history-tool-tail.mjs` | browser | the socket and HTTP show the latest prompt when ten tools finish together and the next history read fails | no |
| `verify-image-stash.mjs` | browser | per-session attachment trays survive a switch and back | no |
| `verify-projects.mjs` | browser | the drawer lists folders as projects, a folder opens only its chats, and New chat there arrives with it chosen | no |
| `verify-link-behind.mjs` | browser | switch networks after history headers arrive: both phones show all 22 new messages before the stalled body returns | no |
| `verify-link-state.mjs` | browser | cutting the network raises the connection banner in the drawer, keeps its chats, and clears by itself when the link returns | no |
| `verify-lazy-recovery.mjs` | browser | failed screen downloads recover through a draft-safe reload; Back and failed storage preserve unsent input | no |
| `verify-live-agents.mjs` | browser | the Agents tab shows desktop-agent messages and tool activity | no |
| `verify-markdown.mjs` | browser | the lazily loaded markdown layer and restricted grammar set | no |
| `verify-looking.mjs` | browser | opening chats starts no agent for them, a project never seen is asked about once, a tap on the message box does start one, and coloured words keep their colour; prints how many agents and how long | scripted |
| `verify-model-picker.mjs` | browser | `/model` opens a searchable picker fed by a live child | no |
| `verify-model-viewer.mjs` | browser | turn, zoom, measure and pin a 3D print, check the picture and coordinates omp receives, and time a 300,000-triangle part | scripted |
| `verify-nav-paging.mjs` | browser | history paging and the way back to the live edge | no |
| `verify-nav.mjs` | browser | the jump control's "latest" gesture lands accurately | no |
| `verify-open-scroll.mjs` | browser | a long chat opens at the newest message without travelling, and a reader who left the end is not pulled back | no |
| `verify-omp-surfaces.mjs` | browser | todo lists, desktop `!cmd` runs and other wire data are visible | no |
| `verify-flight-guard.mjs` | browser | leave work offline, finish one job elsewhere and review only the stale instruction before it runs | scripted |
| `verify-outbox-storage.mjs` | browser | outbox locks and IndexedDB transactions in real Chromium (no daemon traffic) | no |
| `verify-owned-session.mjs` | browser | the phone against a session a terminal omp owns | no |
| `verify-partial.mjs` | browser | a session file's unterminated tail renders as a provisional row | no |
| `verify-plan-tree.mjs` | browser | plan mode, tree moves, labels and `!!` through the child extension | scripted |
| `verify-plugin-slots.mjs` | browser | plugin slots and tap rules: review facts, options, row chips, conversation menus, composer actions, tool and message cards, host action refusals | no |
| `verify-plugins.mjs` | browser | plugins: review and enable, drawer and page slots, sandbox isolation probes, runaway and changed plugins | no |
| `verify-other-phone-removes.mjs` | browser | taking back a queued message retires the sender’s copy too, in a child and a terminal | scripted |
| `verify-queue.mjs` | browser | queued follow-ups show as removable chips | scripted |
| `verify-quiet-phone-idle.mjs` | browser | what a phone asks for while a chat is only open, in one the daemon runs and in one a desktop omp holds: at most one request in 22 s | scripted |
| `verify-quiet-phone-busy.mjs` | browser | the same beside another chat at work: at most two | scripted |
| `verify-quiet-phone-news.mjs` | browser | what such a phone must still learn: another chat's reply is announced within two seconds, and after the listing socket was down | scripted |
| `verify-reading-position.mjs` | browser | generated chats replayed with real touches while pictures load, folds open, history arrives and replies stream: no painted frame moves the text being read, and nothing moves under a finger. Needs no daemon | no |
| `verify-reading-position-fractions.mjs`, `verify-reading-position-120hz.mjs` | browser | the same on a phone whose text stands between whole pixels and that drops frames, and on one that draws 120 times a second | no |
| `verify-recording.mjs` | browser | the opt-in recording: off until asked, both sides arrive, no message text in it, the report reads it, off and delete work | no |
| `verify-recovery-order.mjs` | browser | lose the acknowledgement for two withdrawn messages, send the edit and reopen on either phone without getting the old draft back | scripted |
| `verify-reliability-transitions.mjs` | browser | cross-layer reliability transitions | scripted |
| `verify-resync-turn.mjs` | browser | a turn whose end frames were dropped still ends on screen | scripted |
| `verify-send-clock.mjs` | browser | a clock correction with the first request held: both phones see the four sends in the right chats and in order | scripted |
| `verify-cold-send.mjs` | browser | restart offline on read and control devices, then reconnect and check one reply | scripted |
| `verify-send.mjs` | browser | the primary journey: create a session, send, get a reply | scripted |
| `verify-session-actions.mjs` | browser | every session-sheet action does its job | no |
| `verify-shared-drafts.mjs` | browser | two views of one conversation do not overwrite a saved draft | no |
| `verify-prune-live-hole.mjs` | browser | two replies end alike at the same byte after pruning: keep the old messages until the missing ones arrive | no |
| `verify-shorter-gap.mjs` | browser | two phones agree after one misses 220 messages and pruning makes the file shorter | no |
| `verify-slow-outbox.mjs` | browser | open a chat before the outbox and recover an interrupted follow-up without a second visit or a second send (Linux) | scripted |
| `verify-small-parity.mjs` | browser | `/context`, `/todo`, slow mode and other small parity surfaces | scripted |
| `verify-sockets.mjs` | browser | both live sockets, `/ws` and `/ws/sessions`, connect and speak | no |
| `verify-stream-continuity.mjs` | browser | pause a real turn, join from another page, return via the drawer and keep both replies mounted through a tool call and commit, then accept the inline prediction with Space without sending it | own |
| `verify-surfaces.mjs` | browser | search sessions and files, browse Tasks, stop a command after tab removal, edit a Git change and preview the saved HTML | no |
| `verify-file-viewers.mjs` | browser | a reply lists the files its turn made; pictures, PDF, Word, Excel, CSV, STL and Markdown open drawn; a named file outside the project opens read-only and an unnamed one is refused; a watched chat stays in a corner through a drag and a reload | no |
| `verify-chat-list-lines.mjs` | browser | the chat list says what a working chat does, its task of how many, what a waiting one asks and how a finished one ended, for a chat Pulse runs and one in a terminal; opening it takes the line away; the switch takes out all that was said | scripted |
| `verify-one-director.mjs` | browser | two daemons as two computers, linked with `omp-pulse director add`: Director is told of the chats of both, writes to one on the other, and what it drafts for it is sent there once; the other's Director tab leads to it and Chats leads back; revoked there, it is shut out | own |
| `verify-director-acts.mjs` | browser | Director starts a chat on the model it is told and says what that runs on, does not start the same job twice, changes an open chat and settings of omp, the daemon and the app on screen, each only with the words that ask for it; with every agent at work it starts nothing, and what is sent all the same is told as waiting until it goes out | own |
| `verify-one-list.mjs` | browser | two daemons as two computers: the page of one lists the chats of both, a tap opens a chat on the other, whose list shows the first's; read and unread follow; a project stays this computer's; one that is off takes its chats with it. The suite stands in for the Android app | no |
| `verify-new-first-send.mjs` | browser | close Home after the first send reaches disk, reopen it and check both phones see one chat and one answer | scripted |
| `verify-new-chat.mjs` | browser | a new chat is on screen with its message at once, also without a connection; it is to omp what one of its own is, on the chosen model; the agent started while writing is the one that answers; an abandoned draft leaves no chat | scripted |
| `verify-notice-room.mjs` | browser | no control of the terminal, the files, a full sheet, the chats or Settings lies under a notice, asked of the browser with one up; a chat that never named its model opens without a notice | no |
| `verify-under-reply.mjs` | browser | under a finished reply: which checks its turn ran and how they ended, also behind a pipe and above the page the chat opened on; a file a script made without naming it; no painted frame moves the text being read when either arrives, at the end, between two replies and as a real turn ends | scripted |
| `verify-result-comments.mjs` | browser | comment on a picture (zoomed too), a PDF page, a cell and a paragraph, collect, change and remove some, send once; the text and the marked pictures are read back from omp's session file, with the marks where the finger was. Back leaves commenting first, and a read-only device is offered none | scripted |
| `verify-svg-preview.mjs` | browser | an `.svg` in the Files sheet and a ```` ```svg ```` fence preview as pictures; an absolute-path SVG loads through `/api/image` (sandbox headers, 403 when not embedded) | no |
| `verify-switch-landing.mjs` | browser | switch chats while reading, lose the network in the background, recover the draft and reading position, then follow the latest messages again. Set `OMP_PULSE_STRESS=1` for the large tool history. | no |
| `verify-sync.mjs` | browser | sync fundamentals: paging, bounded listing reads, optimistic echo | no |
| `verify-tool-images.mjs` | browser | `blob:sha256:` images resolve through the authenticated fetch | no |
| `verify-pictures.mjs` | browser | the pictures of a turn, swiped through with real touches, also those behind "+N"; a slow slip, an enlarged picture and another turn's pictures do not turn; the first tap after a flick that closed the viewer opens the next | no |
| `verify-compare-viewer.mjs` | browser | compare two captures of a page from the chat or image viewer; check the pixels across the split, while zoomed and on hold, keyboard and Back, and that a swipe and a pinch lay nothing out again; times their frames | no |
| `verify-live-preview.mjs` | browser | open a real Vite, React and Tailwind app from a chat with one tap: assets, routes, hot reload over its WebSocket, event streams, a 3 MB upload, cookies and redirects work; the page reaches nothing of Pulse; a second server starts clean, a stopped one comes back, an address the phone cannot reach is named | no |
| `verify-page-comments.mjs` | browser | comment on elements and an area of that page with real touches, and on an HTML file; pins follow a hot reload; omp's session file has the selector, the component, its line and the marked pictures; compare the page before and after an edit | scripted |
| `verify-transcript-content.mjs` | browser | every content kind omp emits renders | no |
| `verify-warm-tail.mjs` | browser | saved history paints before the network replies, preserves the reading position and pages on scroll | no |
| `verify-windowing.mjs` | browser | the transcript holds a bounded window into the file; an evicted span reloads by itself | no |
| `verify-answer-intent.mjs` | android | a question tap delivers the notification kind to the WebView and opens the intended chat | no |
| `verify-show-chat.mjs` | android | another screen points the phone at a chat: on screen, in the background without and with "appear on top", behind the lock, and with the app gone | no |
| `verify-computers.mjs` | android | pair the phone with two throwaway daemons, switch between their chats, send to one while looking at the other and stop one computer | scripted |
| `verify-flight.mjs` | android | let two computers save recent chats on the emulator, stop the app, cut both routes and open all twenty chats in flight mode | scripted |
| `verify-native.mjs` | android | everything only the Android shell has: bridge, plugins, permissions, deep links, predictive Back, native outbox, notifications and bubbles | yes |
| `verify-preview-frame.mjs` | android | only the app gets the Android controls, and a screen capture includes a live WebGL preview at the phone's pixel density | no |
| `verify-page-studio.mjs` | android | the same page in the installed app, with its keyboard, Back and a picture of the screen; compare before and after, then turn an STL part | scripted |

`verify-native.mjs` uses a debug-only loopback endpoint and never changes the
release endpoint. Its predictive-Back swipes need a navigation bar
(`hw.mainKeys=no` in the AVD config); WebView screenshots stay in the proof
directory the runner prints. To check just the keyboard in a new chat,
Director and an existing chat, append `--keyboard-only` to the command above.
Use an AVD with the on-screen keyboard enabled. This path sends no messages
and saves full device screenshots including the keyboard.

Run the Tern handoff suite with `e2e/run.sh e2e/omp/verify-tern-handoff.mjs`. It
is Linux only and needs `tern`, `xvfb-run` and `omp` (it launches a private Tern
session under Xvfb); missing prerequisites skip cleanly unless
`OMP_PULSE_TEST_REQUIRE_TERN=1` is set.
## Known failures

Checks that fail because the product is wrong, not the suite. Each entry goes
when the bug is fixed; until then `scripts/ci.sh --full` reports them.

None at present.

## Adding a suite

1. Pick the tier by the most demanding thing the suite needs.
2. Add `e2e/<tier>/verify-<name>.mjs` (or `.py`). `e2e/run.sh` picks it up; there
   is nothing to register.
3. Start with a header comment: what it proves, why it exists (name the bug),
   and which model answers. Prefer the scripted one.
4. Read `OMP_PULSE_TEST_BASE`, `OMP_PULSE_TEST_TOKEN` and friends from the
   environment; if they are missing, print `run through e2e/with-test-daemon.sh`
   and exit non-zero. Start the browser with `launchBrowser()` and pair pages with
   `openPairedPage()`. Exit with the number of failed checks.
5. Put helpers shared by more than one suite in `e2e/lib/`. The gate runs the
   `test_*.py` files in `e2e/daemon/` as unit tests of the suites' own helpers
   (today `test_pulse_smoke.py`); nothing discovers tests elsewhere in `e2e/`.
6. Wait for what you want to see, not for a time in which it should have happened.
   A pause belongs only where the check is that nothing happens. Keep a suite under
   40 seconds: the longest one is how long everybody waits.
