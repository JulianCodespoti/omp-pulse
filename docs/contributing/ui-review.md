# UI review

Start with the interrupted conversation. It catches problems that a photograph
of a quiet chat misses. Use the camera to inspect the result, or record the
whole run if the problem only appears during motion.

All of them need what the browser suites need: a release build with the web
client embedded, `npm ci` in `web/`, and a Chromium (`OMP_PULSE_CHROMIUM`; see
[e2e/README.md](../../e2e/README.md#overrides)). They photograph the build
embedded in `target/release/omp-pulse` unless told otherwise, so rebuild first
or you are looking at the previous UI.

## The interrupted conversation

Run `bash scripts/ui/quality.sh` after rebuilding the embedded client. The
script runs each browser journey alone under a throwaway daemon. The full CI
gate also runs it, skipping the ordinary journeys the browser tier just ran.
Keep compilers and other browser suites idle during the measurements.
Compare `audit/ui-tap.json` and `audit/ui-motion.json` between builds. A
budget miss still writes the results. The motion report separates time
spent in script, layout and style. Check those columns before changing
an animation: a slow frame can be a page of history arriving mid-swipe.

For a slow chat, compare the time to visible text with the number of rows
mounted. The [warm history check](../../e2e/browser/verify-warm-tail.mjs)
delays the authoritative read, then checks a matching, stale and offline
copy. On a full screen the app can fetch one older page while idle, but it
should not render those rows until the reader scrolls towards them. A short
page of folded tool calls must still fill the screen without a swipe.

Start in a long chat, scroll up, select part of a draft and switch chats.
Background the app and take it offline. Let the first chat grow. Reconnect,
return to the same words and selection, then jump to the latest turn and
switch away and back again. These last two visits should land in different
places. Repeat on a phone with the keyboard open and with reduced motion.

The switch check allows 2 CSS pixels of drift. The typing check requires
every repeated key and a p95 below 50 ms to the next frame. Tap to content
allows 150 ms for a warm visit or a reopen. At 60 Hz the motion budget is
17.7 ms at p95. Mounts have a separate budget. Keep the camera report beside
the numbers. Inspect wrapping, obscured controls and focus, not just pixel
counts. A browser run cannot establish keyboard behaviour on a phone.

For a problem on a real device, open **Settings > Performance**, start a
recording, repeat the action and return to the same screen. Stop early or
wait 30 seconds. **Copy report** copies timing and viewport data, not the
conversation. **Clear** discards it. A hidden tab does not count as a long
frame. Report the build, device, keyboard, refresh rate and the gesture
separately. Input time ends at a frame callback, not at display scanout.

## Rejoin a paused reply

```sh
e2e/run.sh e2e/browser/verify-stream-continuity.mjs
node scripts/ui/states/capture.mjs --vite --only live-catch-up,live-thought-prose-call,live-new-below --out audit/live.html
```

The suite uses an isolated omp profile and a scripted loopback provider. It
holds back the next token until another viewer opens the chat and the first
viewer returns through the drawer. Both must show the unfinished reply. The
suite then releases a file read and checks that committing both replies keeps
their original text elements. The state camera covers reading above the tail
and the order of a thought, a sentence and a command. The prose-only timing
benchmark cannot detect these failures.

## Interrupt a workspace task

For a quick replay of the workspace, desktop owner and Director checks, run:

```sh
e2e/run.sh e2e/browser/verify-{surfaces,owned-session,director}.mjs
node scripts/ui/states/capture.mjs --vite --viewport 320x700x2 --only workspace-html-,composer-storage-full,director-handoff --out audit/ui-workspace-small.html
```

The browser runs a command, switches tabs and closes the workspace until
Terminal unmounts. Reopening must show Stop for that same command. The test
then opens a Git change from a subfolder, edits the file, checks the line
endings on disk and reads the heading inside the sandbox. Closing both
sheets must return to the updated diff. The camera uses synthetic responses,
so a good screenshot alone does not prove the file was saved.

On a test phone, start a draft with a photo. Switch between paired machines
while the photo saves. A failed save should leave the current machine open.
Return to the chat and check both the text and the photo. Dictate a thought
in Director, pause and correct it. Neither the pause nor finishing dictation
should send anything. Check the proposed brief, then add it to an empty chat
draft. It should still need Send. Record the build and which steps you tried
on the phone separately from the browser results.

## Workflow coverage

Reference versions: omp 19.4.7 on desktop, omp 19.1.0 in the phone runtime,
Tern 0.9.52 (c596cde), Pulse protocol 5. These are comparison points, not
a promise that every host supports the same commands. On a version change,
record the new versions and exercise the affected rows with the real host.
Run browser and omp cases below through `e2e/run.sh`. A passing case proves
the named behaviour only.

| Job | Evidence | Boundary |
| --- | --- | --- |
| Edit, send, interrupt and resume | [Edit a turn](../../e2e/browser/verify-edit-message.mjs), [switch](../../e2e/browser/verify-switch-landing.mjs), [composer](../../e2e/browser/verify-composer-input.mjs), [network](../../e2e/browser/verify-link-state.mjs) | Check keyboard, suspension and touch on hardware too. |
| Dictate while reviewing a screenshot | [Draft and explicit Send](../../e2e/browser/verify-composer-busy-enter.mjs), [phrase boundaries](../../web/test/compact-agent-reference.test.mjs), [chat switches](../../web/test/dictation-composer.test.mjs) | The camera uses simulated Android results. Check pauses, microphone release and the first syllable after a pause with the phone’s speech service. |
| Quote a reply or review its edits | [Selection through Send](../../e2e/browser/verify-quote-reply.mjs), [draft preservation](../../web/test/compact-agent-reference.test.mjs), [reader](../../web/test/code-reader-page.test.mjs) | Review shows the recorded patch. Check the Android selection handles and keyboard on a phone. The browser test intercepts Send. |
| Choose commands, models and tools | [Commands](../../e2e/browser/verify-commands.mjs), [dialogs](../../e2e/omp/verify-desktop-dialogs.py), [plugins](../../e2e/browser/verify-plugin-slots.mjs) | A desktop extension with its own terminal UI needs a supported phone surface. |
| Discuss a reply with Director | [Selected image, discussion and handoff](../../e2e/browser/verify-director.mjs) | A local provider stands in for the model. The test checks what reaches it, not the quality of its advice. |
| Supervise a worker | [Roster, parents and transcripts](../../web/test/desktop-agent-details.test.mjs), [reply identity and uncertain delivery](../../web/test/desktop-agent-reply.test.mjs), [terminal owner](../../e2e/browser/verify-owned-session.mjs) | A snapshot alone does not authorise a reply. An agent lifetime is more specific than its name. This does not establish parity for revive, kill or the Hub activity log. |
| Find, edit, preview and review | [Git to saved page](../../e2e/browser/verify-surfaces.mjs), [file paths and line endings](../../web/test/workspace-file-path.test.mjs), [local links](../../web/test/page-link.test.mjs), [review notes](../../web/test/review-notes-ui.test.mjs) | Preview local web servers and HTML, not arbitrary sites. Changes reviews the working tree, not the Git index. |
| Run a command | [Stop after tab removal](../../e2e/browser/verify-surfaces.mjs), [history and output](../../web/test/bash-request-owner.test.mjs), [context exclusion](../../e2e/browser/verify-plan-tree.mjs) | Each command runs through omp. This is not a persistent interactive terminal. |
| Switch machines or continue in Tern | [Drawer](../../web/test/run-on-switcher.test.mjs), [settings](../../web/test/run-on-computers.test.mjs), [pairing](../../web/test/connect-computer.test.mjs), [private Tern desktop](../../e2e/omp/verify-tern-handoff.mjs) | Switching paired machines and handing off a chat are separate actions. Neither provides an SSH client or arbitrary pane control. |

## Every UI state, photographed: `scripts/ui/states/`

```sh
node scripts/ui/states/capture.mjs                  # whole catalogue (~125 states, ~40 s)
node scripts/ui/states/capture.mjs --save-baseline  # this run becomes the reference
node scripts/ui/states/capture.mjs --only chat-     # ids containing "chat-" (an exact id selects just it)
node scripts/ui/states/capture.mjs --only chat-code-,chat-quote,chat-review --viewport 320x700x2
node scripts/ui/states/capture.mjs --vite           # live web/src instead of the embedded build
node scripts/ui/states/capture.mjs --serve --vite   # stay up; each stdin line is one run
node scripts/ui/states/capture.mjs --review audit/ui-review.json   # annotated review (see below)
```

`captureAllStates()` in `capture.mjs` is the single call. It seeds a corpus
(`e2e/lib/ux-fixture.mjs` plus `scripts/ui/states/fixtures.mjs`), runs every
recipe in `scripts/ui/states/recipes.mjs` in parallel in one browser, and
writes `audit/ui-states.html` (a self-contained gallery) and
`audit/ui-states.json`. Run bare, it re-executes itself under
`e2e/with-test-daemon.sh`, so the only daemon it can reach is a throwaway one.

Each state is compared with `audit/ui-states-baseline/`. The gallery shows
before, after and diff for anything that moved; the JSON names the changed
states, their bounding boxes, and the UI-probe findings (contrast, tap targets
under 44 px, clipping, overflow; shared with `e2e/browser/verify-a11y.mjs`
through `e2e/lib/ui-probe.mjs`) that the change introduced or resolved. Two
runs of an unchanged tree report 0 changed: the page clock is pinned, the
timezone is UTC, motion is frozen, and `stabilize.mjs` removes the remaining
noise (sub-pixel scroll, elapsed seconds) before each shot.

Every non-GET `/api` call is answered in the page (default `{ok:true}`), so the
daemon stays read-only, recipes cannot interfere with each other, and no run
spawns an omp child or costs a model call. Live states (streaming, running
tools, desktop questions, update banners) come from protocol frames injected
into the real sockets.

`--serve` keeps the daemon, corpus, vite and browser up between runs; with
`--vite`, re-shooting one state after an edit to `web/src` takes a few seconds.
Recipes marked `embeddedOnly` need a real release ID and are skipped under
`--vite`, where the build is always "dev".

`--review <file-or-folder>` turns captures into an annotated review: findings
in JSON (schema at the top of `scripts/ui/states/review.mjs`), each pinned to a
state and to elements by selector or visible text. The run resolves every mark
to a box in the live page and writes `audit/ui-review.html` with numbered
callouts, zoomed crops and severity and category filters. A mark that no longer
matches is listed as unresolved, not drawn in the wrong place. A folder merges
every `*.json` in it.

## Clicking through by hand: `scripts/ui/review-daemon.sh`

A long-lived, isolated daemon for human or agent UI review. The deployed app
serves your real conversations, and a reviewer clicking through every flow will
eventually hit Send, Fork, Delete or Rename; this instance has its own port,
token, sessions root and state directory, seeded with `e2e/lib/ux-fixture.mjs`,
so anything may be clicked.

```sh
scripts/ui/review-daemon.sh                          # port 7690; prints BASE and the private credential-file path
OMP_PULSE_UX_PORT=7691 scripts/ui/review-daemon.sh   # another port
```

It serves the client embedded by the last `cargo build --release` at `/app/`
(no vite) and runs in the foreground so a supervisor owns its lifetime. Never
print its credential or a URL containing it. `scripts/ui/review-daemon.test.mjs`
covers it in the gate's tooling tests.

## A recorded run, frame by frame: `scripts/ui/recording/`

For what a screenshot cannot show: a row that blinks, a page that leaps when a reply
arrives, text that appears whole and is typed again. Record a real turn against a
throwaway daemon (`e2e/with-test-daemon.sh`, never your own), then read the video as
numbers and as pictures.

1. Install `probe.js` before the page loads (`tab.addInitScript`). It logs every row
   mount and unmount, the newest row's height and opacity, and `scrollTop`, per frame.
2. `tab.recordStart('/tmp/run.mp4')`, drive the turn, `tab.recordStop()`, then save
   `JSON.stringify(window.__probe)`.
3. `ffmpeg -i run.mp4 -fps_mode passthrough frames/%04d.png`, then
   `python3 scripts/ui/recording/frames.py frames/` lists each burst of change and every
   flicker (a large change undone within three frames).
4. `python3 scripts/ui/recording/report.py probe.json` counts remounts, placeholder-height
   rows, `scrollTop` jumps and entrance restarts.
5. `python3 scripts/ui/recording/sheet.py frames/ FIRST LAST out.png` makes a contact
   sheet of a burst to look at. The frame-to-probe clock offset is the recorder's start-up
   (about 0.9 s); line them up by an event both show, such as the send.

The recorder emits a frame only when the page changes, so the 30 fps file repeats frames
between changes; the counts above are per changed frame. Needs ffmpeg, numpy and Pillow.

## README media: `scripts/docs/capture-readme-media.mjs`

The screenshots and demo GIF in `docs/media/` are regenerated from invented
data on a throwaway daemon:

```sh
node scripts/docs/capture-readme-media.mjs                    # all four
node scripts/docs/capture-readme-media.mjs --only chat,gif    # sessions | chat | phone | gif
node scripts/docs/capture-readme-media.mjs --out /tmp/media   # write somewhere else
```

It reuses the UI state capture's page harness (pinned clock, stubbed writes,
injected frames), so no omp child is spawned and no model is called. It also
needs ffmpeg for the GIF and pngquant for the PNGs.

`node scripts/docs/render-brand-images.mjs` regenerates `docs/media/social-card.png`, the
1280x640 link-preview card the website serves as `og:image`, and
`docs/media/readme-hero.webp`, the README's three-phone image, from the screenshots above;
it needs no daemon, and `magick` for the WebP.
