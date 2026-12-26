# Updates in place

A new build of the daemon takes over without ending what the old one runs. A turn
goes on, a question stays open, and a phone redials within about a tenth of a
second. Linux and macOS; a restart does the job on Windows.

`POST /api/swap` (admin) asks for it and `GET /api/swap` says what it waits for or
why it failed. `scripts/deploy/pulse-restart.sh` and `omp-pulse service restart` are
the two callers. The build comes from the file the daemon was started from, never
from the request, so whoever may call this can only run what is installed.

## How

The process stays and its program changes, by `exec(2)` (`src/swap.rs`). So the
agents keep their parent and their pipes, connections wait in the listener's queue,
and systemd or launchd sees the same process.

1. The new build is asked whether it understands what it would be given
   (`omp-pulse can-take-over`). A broken one is refused here.
2. The daemon waits for calls in transit: an RPC without its answer, a message being
   sent, a command a person started, dictation, an install. Not for turns.
3. New connections queue for the next build. Sockets close with code 1012, on which
   the app redials at once (`DAEMON_SWAP` in `web/src/runtime/link-state.ts`). The
   daemon still answers requests on existing connections while it waits for the
   phones to answer the close. That takes at most 200 ms of the 400 ms allowed to
   finish requests, even if a phone has gone to sleep.
4. The agents are handed over (`src/omp/child/handover.rs`). Listening to each
   stops between two reads, and what was read of an unfinished line goes along.
5. What the daemon knows goes into a file without a name, and the new program gets
   it and the pipes as inherited file descriptors.

## What goes along

omp says once that a turn started or that it has a question, so the next daemon
cannot find out by asking. The file carries, per agent, its gate, open dialogs,
prompt, subagents and call; and for all, the session states, the reply being
written, turn clocks, when the computer slept, the alerts told or held back, messages
that wait for a free agent and chats that wait to open on the computer. Only the port
and the agents are required: without another section the phone catches up at the next
event.

Two builds write and read this file, and a rollback goes the other way. So fields
are only added, and each has a default. A test in
`src/omp/child/handover/tests.rs` holds this.

Receipts stay where they are, on disk. Those of an agent that came along are not
marked as cut off, and are watched again (`Unfinished` in
`src/server/http/prompt/sending.rs`). Messages still waiting for an agent take
back their places before the daemon accepts a new request. A new send waits to
find out which file each older one belongs to. This keeps them in order even
when one phone still has the original chat open and another sends to the copy.

A chat in a terminal is linked over a socket to its own omp, which dials the new
daemon by itself. The new daemon takes it for a link that has just dropped
(`src/omp/desktop/handover.rs`), so its turn and its questions stay as they are for
the 3 seconds any reconnect gets.

## When it goes wrong

Until the new program has everything ready, it has touched no agent. If it gives an
error, panics or takes longer than 20 seconds before that, it becomes the old
program again, which it holds open, with the same file. `GET /api/swap` of the old
one then says why. macOS cannot start a program from an open file, so there step 1
is the only safeguard. If exec itself fails, the old daemon never left: it listens to
its agents again and serves on. Something that begins at the last moment is no
failure: the change waits for that too, and tries again.

## Rules

- Something that is started for a person and dies with the daemon belongs in
  `Desk::busy` (`src/swap.rs`), so that an update waits for it.
- Something the daemon learns only once about a running agent belongs in
  `src/omp/child/handover.rs`, or it is lost at every update.
- Nothing may be spawned before `swap::receive()` in `main`: it would inherit the
  agents' pipes.

Tests: `src/omp/child/handover/tests.rs` and `src/swap/tests.rs`,
`e2e/daemon/verify-swap-sockets.mjs` (a read during the closing handshake),
`e2e/omp/verify-swap.mjs` (three working agents, two updates, a build that does not
work), `e2e/omp/verify-update-held-order.mjs` (three sends across an update)
and `e2e/browser/verify-swap.mjs` (what a reader sees, frame by frame, of a
chat Pulse runs and of one in a terminal, both at work).
