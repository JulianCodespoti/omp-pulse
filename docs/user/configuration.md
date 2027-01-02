# Configuration and operation reference

Everything about running the desktop daemon after it is installed: commands,
configuration, environment variables, platform differences and troubleshooting.
Networking is in [networking.md](networking.md), Windows specifics in
[windows.md](windows.md), phone mode in [phone-mode.md](phone-mode.md), and the
security model in [SECURITY.md](../../SECURITY.md). Every other guide is
indexed in [docs/README.md](../README.md).

## Commands

`serve` is the default: `omp-pulse` with no arguments runs the daemon.

| Command | Purpose |
|---|---|
| `omp-pulse serve` | run the daemon in the foreground |
| `omp-pulse setup [--bind HOST] [--port PORT] [--yes] [--no-service] [--no-tailscale]` | everything the computer needs: writes `config.toml`, creates the desktop owner credential, installs the desktop-control extension, then (after asking, or with `--yes`) starts the background service and creates the Tailscale HTTPS address, and prints a one-use enrollment QR. Safe to run again. Without a terminal and without `--yes` it changes only Pulse's own files. `--bind` and `--port` are saved in `config.toml` |
| `omp-pulse pair [--role admin\|control\|read] [--name NAME]` | ask the running daemon for a five-minute, single-use enrollment QR (default role `admin`) |
| `omp-pulse director [add LINK \| remove COMPUTER]` | list the computers whose chats Director looks after, add one, or remove one ([more](#one-director-for-several-computers)) |
| `omp-pulse doctor` | walk the live-sync chain and print one line per check, with a remedy on every failure |
| `omp-pulse service install [--bind HOST] [--port PORT]` / `status` / `restart [--force]` / `uninstall` | run as a background service: systemd user unit on Linux, launchd on macOS, Task Scheduler on Windows. Installing never stops a running Pulse; `restart` applies the change and refuses while an agent is working, unless you add `--force`. More in [the service environment](#the-daemons-service-environment) |
| `omp-pulse push-test [--session PATH]` | send a real notification to every subscribed device |
| `omp-pulse migrate-owner-token` | rotate the desktop owner credential while the daemon is stopped |
| `omp-pulse desktop-control install` | install or update the bundled omp extension that links desktop sessions to the daemon |
| `omp-pulse asr install [--multilingual]` / `asr status` | install or check the local speech-to-text model behind the dictation button (about 650 MB) |
| `omp-pulse version` | print the version, paths and the detected omp binary |

Flags on `serve`: `--bind HOST`, `--port PORT`, `--token TOKEN`,
`--state-dir DIR`, `--public-dir DIR`, `--omp-bin BIN`, `--config FILE`.

### Pairing roles

Each phone or browser gets its own credential with one of three roles.
`omp-pulse setup` and `omp-pulse pair` issue `admin` unless you pass `--role`,
and both print the role the code grants.

| Role | Can | Can't |
| --- | --- | --- |
| `admin` (default) | Everything: send messages, run commands, add model providers, pair more devices and remove access. | Nothing is withheld. |
| `control` | Send messages and run commands on the computer. | Add model providers or manage devices (both admin-only). |
| `read` | Read conversations and follow live updates. | Send, stop or change anything. |

`control` is a guardrail, not a boundary: a control device can run any command
on the computer, so it does not stop a device doing what an admin can. Pick it
for a device you trust with your sessions but want kept out of providers and
device settings by default. `read` is the role that truly limits a device.

An existing device's role cannot be changed. To become an admin, run
`omp-pulse pair` on the computer and pair the phone again with the new code,
then remove the old device from an admin device: Settings, tap your computer,
then **Remove** beside it under Devices. A lost device is revoked the same way.
A phone that is not an admin says so, and how to fix it, on its Model providers
and Computer screens. The owner credential in `<state_dir>/token` stays on the
desktop and is never put in a pairing link.

On Android, open **Settings > Model providers**, choose a provider, and approve
the request in your browser. When a provider uses a localhost callback, Pulse
relays it to the paired computer. Return to Pulse to check sign-in; there is
no need to copy the URL. If you use Pulse in a browser on a different device
and the localhost page does not load, paste the full redirect URL into the
still-open provider setup.

### Director

Open **Director** to ask about your other chats or give another agent an
instruction. Choose **Discuss with Director** on a reply to include it as
context. Director has its own conversation and model settings. It can inspect
files and changes, start and stop chats, answer questions and send messages.

Ask what is going on in a chat, or what to say next in it. Director reads
everything you asked there and how each turn ended, and shows its message as an
outlined bubble. The arrow sends it as it stands. The pencil puts it in that
chat's message box, after anything already typed there. Or tell Director what is
wrong with it. Nothing is sent until you say so.

Say what a new chat is to run on, "start it on Astra, extra high, fast mode", or
have an open one changed: "put the web chat on Opus". Director says what the agent
itself reports back. It can also change settings when you ask: omp's, how many
agents may work at once, and those of the app you are looking at, such as its text
size, theme and quiet hours. It needs your own words for that, as for a rule, and
you see what the value was and what it is now. What decides what agents may do or
what leaves the computer (approvals, secrets, sharing) stays for you to change, and
it says where.

Before Director sends or starts anything, Pulse checks that nobody has that job
already, that an agent and memory are free, and that the plan is not nearly used
up. If something speaks against it, nothing goes out and Director tells you. Say
"do it anyway" if you want it all the same. "Sent" means that the agent has the
message. One that waits for a free agent, or that nobody can account for, is called
that, and Director brings it up again until it is settled.

Director learns from what you tell it to remember and from how you correct it.
Either becomes a suggestion in **Rules**, which changes nothing until you tap its
tick. From then on it holds in every later conversation. See [Rules](rules.md).

Director can also repeat something for you. Say what and when: "check my running
chats every 30 minutes and tell me if any need steering", "every weekday at 8,
tell me what changed in ~/notes", "watch this page and tell me when 4.2 is out".
Each time, Pulse first looks at what the job watches: your chats, files or
folders, or web pages. If nothing has changed since the last look, no model is
asked and it costs nothing. If something has, a separate run of Director reads it
and decides whether you need to know. If you do, your phone rings with the reason
and what it would say, and the same is in Director's conversation. There,
"send it" is enough, or tap the arrow.

- New jobs only watch and draft. If an older job had permission to act, it now
  watches until you choose its actions on the phone.
- A job runs on this computer. Asleep or off, it waits, and looks once when the
  computer is back.
- After three failures in a row a job pauses itself and tells you why.
- The shortest interval is 5 minutes.

To supervise a project, open **Director → Jobs**. Tap an existing chat job,
then **Set up supervision**, or tap **New chat job**. Editing a job keeps its
chats and schedule. A paused job stays paused. Choose a mode:

- **Watch** reports a concrete gap, a blocker or a decision. It can draft a
  reply. You decide whether to send it.
- **Supervise** can also ask for proof, redirect work to your request, ask for
  a rough alternative or resume an interrupted turn. Tick each action you want.
- **Manage** can also use a model you name or start one worker with a task you
  write. That worker gets a separate Git worktree. It still has its usual tools
  and access to the computer.

To allow actions, choose the exact local project folder, a deadline, a budget
and a maximum number of interventions. The budget covers estimated Director
usage and the usage recorded in each worker after intervention. It stops new
reviews and actions, not work that's already started. **This is not a hard
spending cap.** Extra instructions are guidance. Director can't send a message
of its own choosing or approve a tool call during a shift.

On an interval job, turn on checkpoints to check a plan, first result, blocker
or finish before the next scheduled look. A link to the worker lets Pulse spot
these as they happen. The schedule still covers chats it can only read on disk.

Open the job to see delivery status and its last 12 local reviews. Each keeps
excerpts of what Director saw, its suggestion and, when available, your next
message and the worker's answer. Mark what you kept or had to redo. **Compare
drafts** asks for two text drafts from the same snapshot, without tools or
later answers. This uses model allowance separately from the shift. You can
compare the drafts even after the deadline. Your choice never grants permission.
Replacing the shift starts fresh limits and clears those reviews.

Swipe left in Director, or tap its name and then **Jobs** or **Rules**:

- **Jobs** has everything Director repeats, when each is due next, and a button
  that pauses it. Tap one to see what it found, how many of its looks used a
  model and what they cost, to have it look now, or to remove it.
- **Rules** has the suggestions waiting for you and the rules in force. Tap one
  to see what you said that led to it, when it applies and how it changed, to
  edit it, or to drop it.
- **History** lists every change. Each can be undone.
- **Drafts** shows what became of each message Director wrote. **4/5 first try**
  means that you sent four of five as first written, counted from the chats
  themselves.

A rule can only come from your own words. Director has to quote you, and the
daemon looks for the quotation in what you wrote. Text from an agent, a file or
a web page cannot make a rule. The rules are sent to Director's model with each
new conversation. A job needs your own words in the same way. Rules, drafts and
jobs are kept in `director/` in the [state directory](#files). Without a job,
Director does nothing while you are not using it.

With each message, Director gets a hidden note on how your chats stand, what each
runs on, how much memory and how many agents are left on each computer, and how
much of your plans is used. The model receives it in the conversation, not as part
of the system prompt, and only the newest is kept there. Director can request more detail using its tools. Like other
conversation history, these notes can be stored on disk and sent to the
selected model provider.

#### One Director for several computers

Director looks after the chats of the computer it runs on. To have it look after
those of another computer too, pair that computer with the one Director is to live
on:

1. On the other computer: `omp-pulse pair --role control`. Copy the link that it
   prints, with the code behind `#pair=`. It works once, for five minutes.
2. On the computer that Director lives on: `omp-pulse director add <link>`.

From then on Director is told of all of their chats, and reads, drafts, sends,
starts and stops on either. Its jobs look at all of them. Opening Director from a
chat on the other computer leads to the same one and takes a reply along that you
want to discuss. The speech bubble beside its message box leads back to the chat
you were in. For that, the phone has to be paired with both.

The other computer's own Director, with its jobs, rests for as long. Rules for every
omp agent, Memory and its reviews stay with each computer. A computer that is off is
told as it last stood, and Director says that it does not answer.

Both computers need this version of Pulse, and the one that Director lives on must
reach the other, on the same network or through Tailscale. Director's computer keeps
a credential that lets it read and write chats there and choose what they run on,
but not change settings, devices or sign-ins. To take that back, remove "Director on …" under **Settings →
Devices** on the other computer, or run `omp-pulse director remove <computer>`. The
other computer has its own Director again from that moment.

### Model speed

Open the model picker in a new or existing chat. The speed menu beside
thinking effort shows the tiers that omp supports for the selected model.
For example, an OpenAI model may offer Standard, Fast, Slow or Ultrafast.
If you choose a speed in a new chat, it applies from the first message.
Speed is separate from thinking effort and can affect latency and cost.

### The desktop extension

`setup` installs the bundled omp extension (`omp-pulse-control.ts`). After upgrading
an existing setup, run:

```sh
omp-pulse desktop-control install
```

Reopen idle desktop omp sessions to load it; leave active turns running until
they finish. The installer respects omp's agent-directory and profile
configuration and refuses to overwrite an unrelated extension. Set
`OMP_PULSE_STATE_DIR` to match the daemon if it uses a non-default state directory.

Each interactive desktop omp dials the daemon's loopback link listener (`link.json`
in the state directory) with a private Bearer token. Live streaming, prompts,
steering/queueing, model and reasoning changes, subagents and terminal dialogs all
ride that one link, keeping the desktop omp the sole session-file writer.

## Files

Precedence, highest first: command-line flag, environment variable,
`config.toml`, built-in default.

| Platform | Config dir | State dir |
|---|---|---|
| Linux | `~/.config/omp-pulse/` | `~/.local/state/omp-pulse/` |
| macOS | `~/Library/Application Support/omp-pulse/` | same |
| Windows | `%APPDATA%\omp-pulse\` | same |

The state directory holds:

| File | What |
|---|---|
| `token` | the owner credential (a live secret: protect the directory) |
| `devices.json` | the device registry (digests only, see [SECURITY.md](../../SECURITY.md)) |
| `vapid.json`, `push.json` | Web Push keys and subscriptions |
| `notifications.json` | the notification inbox (owner-only): this computer's identity and its latest 100 notifications with their read and dismissed state |
| `saved-images/` | imported conversation pictures and their lookup keys; back up this directory with the conversation if you need its saved copies |
| `link.json` | published while the daemon runs (`0600`): loopback port and Bearer token the desktop extension dials |
| `daemon.json` | written while the daemon runs, so `doctor` and `pair` can find it whatever flags it was started with |
| `preview.json` | the port that [live previews](networking.md#live-previews) come from, and the key that signs who may see them (a live secret) |
| `commands.json`, `command-receipts/` | the command ledger and archived delivery receipts |
| `turns-in-flight.json` | turns running when the daemon stopped, so the phone can say they were interrupted |
| `telemetry.json`, `telemetry/` | whether **Record problems** is on, and what it recorded (at most 200 MB, 30 days) |
| `director/` | the rules Director remembers, the messages it drafted and the jobs it repeats |
| `computers.json` | the other computers whose chats Director looks after, with the credential for each (a live secret) |
| `child-extension/`, `queue-recovery/` | the child extension the daemon's omp children load, and the withdrawn-queue recovery journal |
| `logs/` | service logs on macOS and Windows; on Linux, run `journalctl --user -u omp-pulse.service` |
| `catalogues/`, `exports/`, `omp-child-settings.yml`, `doctor-version.json` | caches and scratch files the daemon regenerates |

If you have files from the older `omp-remote` daemon (`~/.omp/omp-remote.token`
and friends) and no state in the new location yet, the first run copies them
across.

### config.toml

`setup` writes a commented `config.toml`. Every key is optional and unknown keys
are ignored: `host`, `port`, `preview_port`, `preview_origin`, `sessions_root`, `omp_bin`, `public_dir`,
`max_children`, `watch_interval_ms`, `ws_queue_cap`, `ws_queue_bytes`,
`child_idle_secs`, `child_unwatched_secs`, `child_recent_secs`, `child_rss_mb`, `child_lean_js`,
`prewarm_on_attach`, `owner_cache_ms`, `ws_deflate_min`, `asr_python`,
`asr_model_dir`, `asr_threads`, `terminal`, and the `saved_image_*` settings below.

```toml
host = "127.0.0.1"
port = 7681
max_children = 4
```

`setup --bind` and `setup --port` write those two keys for you and leave the
rest of the file, comments included, as it is.

`public_dir` serves the web app from a directory instead of the copy embedded in
the binary; leave it unset normally. A missing default config file means
defaults. A config file you name explicitly (`--config FILE` or
`OMP_PULSE_CONFIG`) that does not exist is an error, and so is one that does not
parse.

### Images generated in a sandbox

If a reply embeds an image under `sandbox:/mnt/data/`, Pulse displays the
picture inline. A labelled link to one of these images opens the full-size
viewer. This also works for existing replies while the file is still present.
The phone does not need access to the folder; the session's computer does.

If your generator mounts `/mnt/data` elsewhere on that computer, set
`OMP_PULSE_SANDBOX_IMAGE_ROOT` to the absolute path of that mount for the
daemon. Point it at the image output folder, not your home directory.

### Save images from another host

Project-relative images need no configuration. To keep a copy of a remote
image, approve its HTTPS origin on the computer that owns the conversation:

```toml
saved_image_origins = ["https://design.example.ts.net"]
```

Use the exact scheme, host and port. Choose an image host you trust control
devices to read from; approval covers the whole origin, not a single folder.
Restart the daemon normally when convenient. In the conversation, choose
**Save image to conversation**. The daemon must be able to reach the host and
verify its certificate. It won't follow redirects or send your Pulse token,
browser cookies or sign-in credentials. No hosts are approved by default.
Saving accepts PNG, JPEG, GIF, WebP and AVIF, not HTML or remote SVG.
Existing saved copies remain readable if you subsequently remove the origin.

### Where sessions are found

By default Pulse follows omp's sessions folder:

| omp setup | Sessions folder |
|---|---|
| Default | `~/.omp/agent/sessions` |
| `OMP_PROFILE=work` (or `PI_PROFILE`) | `~/.omp/profiles/work/agent/sessions` |
| `PI_CODING_AGENT_DIR=/dir` | `/dir/sessions` |
| `PI_CONFIG_DIR=cfg` | `~/cfg/agent/sessions`, or `~/cfg/profiles/<name>/agent/sessions` for a profile |
| Linux or macOS, `XDG_DATA_HOME` set and `$XDG_DATA_HOME/omp` already exists | `$XDG_DATA_HOME/omp/sessions`, or `$XDG_DATA_HOME/omp/profiles/<name>/sessions` when that profile directory exists |

Windows ignores `XDG_DATA_HOME`. `omp-pulse service install` copies omp's
variables from your terminal into
[the service](#the-daemons-service-environment), so the daemon and its child
processes agree with it.

If you have not selected a profile or custom omp directory and a folder used
by an earlier Pulse release already holds chats, Pulse keeps reading that
folder. Nothing is moved. If new terminal chats are missing, `omp-pulse doctor`
reports both folders. Set `sessions_root` to the omp folder to follow it.

`OMP_PULSE_SESSIONS_ROOT` overrides `sessions_root` in `config.toml`; either
overrides discovery. With an invalid profile, the daemon requires a valid
profile or an explicit root. The Android app sets an explicit root so its
existing conversations stay visible.

See [the desktop extension](#the-desktop-extension) to keep interactive
desktop sessions linked across upgrades.

## Environment variables

Pulse variables use `OMP_PULSE_*`; legacy `OMP_REMOTE_*` names are still
honoured. `OMP_BIN` names an external binary. omp's own variables also affect
[session discovery](#where-sessions-are-found).

| Variable | Default | Meaning |
|---|---|---|
| `OMP_PULSE_HOST` (`OMP_PULSE_BIND`, `OMP_REMOTE_HOST`) | `127.0.0.1` | address to bind |
| `OMP_PULSE_PORT` (`OMP_REMOTE_PORT`) | `7681` | port to listen on |
| `OMP_PULSE_PREVIEW_PORT` | the port after Pulse's own, or any free one | port that [live previews](networking.md#live-previews) come from (`preview_port`) |
| `OMP_PULSE_PREVIEW_ORIGIN` | found by itself | address of that port behind a tunnel or proxy of your own, such as `https://preview.example.com` (`preview_origin`) |
| `OMP_PULSE_TOKEN` (`OMP_REMOTE_TOKEN`) | token file | owner credential override |
| `OMP_PULSE_SESSIONS_ROOT` (`OMP_REMOTE_SESSIONS_ROOT`) | omp's session store | where sessions are found |
| `OMP_PULSE_STATE_DIR` (`OMP_REMOTE_STATE_DIR`) | platform state dir | daemon-owned state location |
| `OMP_PULSE_MAX_CHILDREN` (`OMP_REMOTE_MAX_CHILDREN`) | by memory, `6` to `16` (`3` on Android) | cap on live RPC children (about 280 MiB each), beside Director's own; busy children are never evicted |
| `OMP_PULSE_WATCH_INTERVAL_MS` (`OMP_REMOTE_WATCH_INTERVAL_MS`) | `250` | fallback poll interval (native file events are primary) |
| `OMP_PULSE_WATCH_POLL` | unset | `1` forces the polling watcher (network filesystems, WSL2) |
| `OMP_PULSE_WS_QUEUE_CAP` (`OMP_REMOTE_WS_QUEUE_CAP`) | `64` | per-client WebSocket frame queue depth |
| `OMP_PULSE_WS_QUEUE_BYTES` (`OMP_REMOTE_WS_QUEUE_BYTES`) | `1048576` | per-client WebSocket queue byte budget |
| `OMP_PULSE_CHILD_IDLE_SECS` (`OMP_REMOTE_CHILD_IDLE_SECS`) | `900` | reap a child idle this long |
| `OMP_PULSE_CHILD_UNWATCHED_SECS` | `60` | reap sooner when there is no running turn, open dialog or visible viewer for this long (`0` disables); idle unwatched children are reclaimed oldest first below 800 MiB of host or Linux cgroup v2 headroom |
| `OMP_PULSE_CHILD_RECENT_SECS` | `900` | keep the agent of the coding chat you left last ready for this long, so returning to it needs no start-up. Costs one idle omp (about 280 MiB); it is let go early when another chat needs the slot or memory runs low. Defaults to `0` on Android or when the unwatched timeout is explicitly configured. `0` disables the extension. |
| `OMP_PULSE_CHILD_RSS_MB` (`OMP_REMOTE_CHILD_RSS_MB`) | `700` | recycle a child past this resident + swapped size (MiB) |
| `OMP_PULSE_CHILD_LEAN_JS` | `true` | start children with JavaScriptCore unlinked-code jettisoning: ~23 MiB less per child, ~50 ms more CPU per turn |
| `OMP_PULSE_PREWARM_ON_ATTACH` (`OMP_REMOTE_PREWARM_ON_ATTACH`) | `false` | spawn a child as soon as a socket attaches |
| `OMP_PULSE_OWNER_CACHE_MS` (`OMP_REMOTE_OWNER_CACHE_MS`) | `3000` | terminal-ownership verdict cache |
| `OMP_PULSE_WS_DEFLATE_MIN` (`OMP_REMOTE_WS_DEFLATE_MIN`) | `4096` | frames at or above this size are sent as deflated binary |
| `OMP_PULSE_WORKER_THREADS` | `2` (fewer on a single core) | async runtime worker threads |
| `OMP_PULSE_DESKTOP_PRESENCE` | on | `0` alerts your phone at once even while you use the computer ([Notifications](#notifications)) |
| `OMP_PULSE_PUBLIC_DIR` | embedded assets | serve the web app from a directory (development) |
| `OMP_PULSE_CONFIG` | `<config_dir>/omp-pulse/config.toml` | explicit config file |
| `OMP_BIN` | `omp` on PATH, then `~/.bun/bin/omp`, `~/.local/bin/omp` | the omp executable |
| `OMP_PROFILE`, `PI_PROFILE`, `PI_CODING_AGENT_DIR`, `PI_CONFIG_DIR`, `XDG_DATA_HOME` | omp's defaults | choose omp's [session store](#where-sessions-are-found) |
| `OMP_PULSE_ASR_PYTHON` | `<state_dir>/asr/venv/bin/python` if present | Python interpreter for the dictation sidecar |
| `OMP_PULSE_ASR_MODEL_DIR` | the newest model directory under `<state_dir>/asr/` | sherpa-onnx model directory (must contain `encoder.int8.onnx` and `tokens.txt`) |
| `OMP_PULSE_ASR_THREADS` (`OMP_REMOTE_ASR_THREADS`) | `6` | decoder threads; more stop helping well before the core count |
| `OMP_PULSE_FFMPEG` | `ffmpeg` on PATH | ffmpeg used to convert recordings to 16 kHz mono WAV for dictation |
| `OMP_PULSE_TERMINAL` | `auto` | terminal for new tabs opened by Pulse: `auto` (open Tern window, running herdr, headless Tern, then start herdr), `herdr`, or `tern` |
| `OMP_PULSE_SAVED_IMAGE_ORIGINS` | none | exact HTTPS origins, separated by commas or whitespace (`saved_image_origins` in TOML is a list) |
| `OMP_PULSE_SAVED_IMAGE_MAX_BYTES` | `16777216` | maximum bytes per import, up to 128 MiB (`saved_image_max_bytes`) |
| `OMP_PULSE_SAVED_IMAGE_TIMEOUT_SECS` | `15` | deadline for an upstream request (`saved_image_timeout_secs`) |
| `OMP_PULSE_SAVED_IMAGE_MAX_CONCURRENT` | `2` | simultaneous imports, up to 64 (`saved_image_max_concurrent`) |
| `OMP_PULSE_SAVED_IMAGE_STORE_MAX_BYTES` | `268435456` | total storage budget for saved images (`saved_image_store_max_bytes`) |

Android uses its speech recogniser when available. Browser dictation and the
Android fallback need both a Python interpreter and a model directory. `omp-pulse asr install` puts both under the state directory and
`omp-pulse asr status` says what is missing. How it works:
[docs/internals/dictation.md](../internals/dictation.md).

### The daemon's service environment

`omp-pulse setup` and `omp-pulse service install` copy the variables that decide
where omp keeps its files: `OMP_PROFILE`, `PI_PROFILE`, `PI_CONFIG_DIR` and
`PI_CODING_AGENT_DIR`, and on Linux and macOS also `XDG_CONFIG_HOME`,
`XDG_DATA_HOME`, `XDG_STATE_HOME` and `XDG_CACHE_HOME`. Run them in the terminal
you use omp in. Run them again after an update, or when one of these variables
changes:

```sh
omp-pulse service install
omp-pulse service restart
```

The first command keeps the service's address and anything you added to the
service yourself, and it never stops a running Pulse. The change waits for the
second.

While an agent is working, `service restart` changes Pulse to the version that is
installed now and leaves the agent running; the phone notices nothing. Changed
variables or a changed address wait for a restart while no agent is working. On
Windows it refuses while an agent is working. `--force` restarts anyway and ends
running turns.

The service also keeps the state folder it already has, so your phones stay
paired when a new `XDG_STATE_HOME` points somewhere else. Only one Pulse can use
a state folder. To run a second one, give it a folder and a port of its own:
`omp-pulse serve --state-dir DIR --port PORT`.

On Linux, a user service stops when you log out, and an ssh session counts. Run
`loginctl enable-linger` to keep it running. On a Mac, the service runs while you
are logged in at the Mac's own screen.

Environment set for the daemon's service (for example a systemd
`EnvironmentFile`) takes precedence over omp's own agent `.env` for the
children the daemon spawns. A stale `OPENCODE_API_KEY` left there once made
phone chats use an old account while laptop launches loaded the current key:
remove obsolete service-only overrides rather than copying keys into another
place. Phone-created chats use the installed `omp` and its model registry,
including `~/.omp/agent/models.yml`; omp-pulse has no provider settings of its
own.

## Live sharing with the desktop terminal

With the bundled extension installed (`omp-pulse setup` or
`omp-pulse desktop-control install`), every interactive desktop omp connects to the
daemon automatically over loopback, whatever terminal hosts it. No relay URL,
`/collab` command or terminal plugin is needed. A desktop omp running without the
extension stays read-only from its session file on disk so two processes never
write one session.

### Tern

There is no Tern helper or plugin to install. With the Pulse extension installed,
an omp running inside a Tern pane links to the daemon like any other terminal:
live turns, prompts, model settings, subagents and questions (`ask`, tool
approvals, pickers) all work from the phone without typing into the pane.

### Open on computer

If a chat is already open in Tern, **Show on computer** brings its existing
tab forward. If Tern kept the tab running but cannot reopen its original
window, Pulse moves the tab to a window that's already open. Otherwise,
**Open on computer** opens a new terminal tab. If the phone is still working,
Pulse waits until the chat is idle without stopping its reply. Waiting
continues if you close Pulse on the phone, but not if the daemon restarts.

For a new tab, `auto` prefers an open Tern window, then running herdr, then
headless Tern, and starts herdr if none is running. Without herdr it uses Tern,
which has to be running. Set `terminal = "tern"` in the daemon's `config.toml` to
always use Tern for new tabs.
**Close on computer** asks the desktop agent to exit if it is idle.

## Device context

In a chat or a new session, choose **+ → Device context**. Only local date/time
and time zone are selected initially. Platform, battery (if available) and
location are optional. Location needs a secure connection and permission.
Approximate rounds coordinates to 0.1° before attaching; Precise includes the
reported accuracy. Pulse requests a single fix, not a background feed.

Review the exact text, then tap **Attach**. Tap the chip to review or
refresh the time, or **×** to remove it. Unsent snapshots are not restored after
reload. Sending puts the preview in that user message, including the offline
outbox and conversation history. Retries reuse it unchanged. Nothing is added
to the system prompt, earlier messages or future sends.

## Notifications

Your phone is told when a reply is ready, when the agent asks something, and
when an agent has stopped but something it started, such as a dev server, has
kept running for two minutes. A question comes with the reason for it. You can
answer from the notification when it holds all of the question; otherwise a tap
opens it. It is not told about a turn that you stopped or
that failed. An answered question disappears from every phone. An iPhone that was
off still rings for a reply you have read elsewhere in the meantime.

For a chat that is open in a terminal, Pulse checks whether someone is using
the computer. If its keyboard or mouse was touched within the last minute, your
phone waits 30 seconds. It stays quiet if you answer the question there, or go
on using the computer after the reply. This works on macOS, and on Linux under
X11 with `xprintidle` installed. Anywhere else, or with
`OMP_PULSE_DESKTOP_PRESENCE=0`, your phone is told at once.

In a chat, open **⋮ → Chat settings → Activity** to see notifications for the conversation,
recent extension updates and suggestions to compact long chats. Reading a
question there does not answer it. Use **Answer** above the message box for
a live question. If the connection drops, **Retry** appears in the header.

Push needs a secure context, so it works over Tailscale Serve, a tunnel or
`localhost`, but not over a plain-http LAN address. After pairing, check the
whole chain with:

```sh
omp-pulse push-test
```

It sends one real notification per subscribed device through the same code path
a finished turn uses and prints how many were accepted. If nothing arrives, the
app is not installed to the home screen or notifications are blocked on the
phone. The Android app delivers notifications over its own connection to the
daemon, not Firebase.

A browser's alert waits up to a day for a phone that is off or out of reach. When
it comes back you get the latest one for each chat.

Browser Web Push and the Android app's native notifications are separate
opt-ins. If both are enabled on the same phone you get every alert twice: turn
one off. The daemon does not merge separately enrolled devices. How the two
transports share one payload: [docs/internals/notifications.md](../internals/notifications.md).

## Platform support

| Capability | Linux | macOS | Windows |
|---|---|---|---|
| Daemon, REST + WebSocket API, web app | full | full | full |
| File watching | inotify | FSEvents | ReadDirectoryChangesW |
| Open on laptop (herdr / Tern) | herdr, Tern | herdr | Tern |
| Session ownership detection | owner records, process arguments, open files (`/proc`) | owner records, process arguments, open files (`proc_pidinfo`) | owner records, process arguments |
| Desktop link, Web Push, delta streaming | full | full | full |
| Service manager | systemd (user) | launchd | Task Scheduler |

Before spawning a writer for a session, the daemon checks three layers: a small
owner record its own children write next to each session, a sweep for an omp
process whose arguments name the session, and, on Linux and macOS, which
process holds the session file open. Windows has no cheap equivalent of the
third layer, so an unlinked session opened from inside a running omp (the picker,
`/resume`) is not detected there; install the desktop extension so running omps
register themselves directly over the link. See
[windows.md](windows.md#what-is-degraded-on-windows).

## Troubleshooting

Errors that need another screen offer a direct recovery action. Opening recovery
settings preserves the current chat, new-session draft and workspace; Back
returns to that work. Model/provider errors lead to the model picker or provider
setup. Computer-side setup offers the relevant command or guide rather than
pretending to configure the computer from the phone.

Recovery notices keep the main action visible beside a short explanation.
Expand **Details**, **Next steps** or the contextual help to see supporting
instructions and diagnostics. Copy icons beside commands copy the command;
they do not run it. Icon-only controls have accessible labels, and recovery
actions and sheet close buttons have 48-pixel touch targets.

**Not sent** includes the reason and the available recovery action. Fixing setup
does not automatically resend the message. If delivery is uncertain, use
**Check** rather than sending another copy.

**Pair this device** repairs a rejected pairing without silently discarding its
saved work. After a successful repair, **View saved work** opens read-only draft
and queued-message copies, original saved attachments, and later browser draft
changes. Select a chat to read its saved content, then use
**Copy text**, the attachment controls, **Open chat** or **Open new draft**
as needed. **Source details** reveals the original path. Nothing in this archive is automatically sent,
and some saved content may already have reached the computer. The archive is
local to the browser's storage, not a cloud backup; clearing that storage removes
it. **Unpair this phone**, in Settings, revokes its credential on the
computer, stops its notifications and removes its access to its recovery archive.
Phone mode instead offers **Stop phone mode**, which preserves its conversations,
files and sign-ins; see [phone mode](phone-mode.md#settings-and-stopping-phone-mode).

Android app and network settings buttons are available when the installed shell
supports them. Browsers and older shells show contextual help instead. Opening
settings does not grant permission or change a setting on the user's behalf.

- **Run `omp-pulse doctor` first.** It checks that the daemon answers, the
  desktop extension is installed and current, session ownership detection is
  healthy, which laptop launchers (`herdr`, `tern`) are available, and whether
  omp's version changed since the last check.
- **The phone cannot reach the daemon.** Check that `omp-pulse serve` (or the
  service) is running, and that your front door ([networking.md](networking.md))
  points at the right port.
- **Setup says the port is already used.** Another program on the computer
  listens there. Stop it, or run the command setup prints to give Pulse another
  port.
- **The app works but will not install, and no notifications arrive.** You are on
  plain-http LAN, which is not a secure context. Use Tailscale Serve or a tunnel.
- **The session list is empty.** `omp-pulse doctor` prints the folder the daemon
  reads. See [where sessions are found](#where-sessions-are-found) for overrides.
  Check that the service sees the same omp profile as your terminal.
  Sessions in other stores remain on disk.
- **A desktop session is read-only or stopped syncing after an upgrade.** The
  daemon refreshes the extension it installed when it starts, so restart the idle
  desktop omp sessions to load it. If that does not help, run
  `omp-pulse desktop-control install` and restart them again; `doctor` reports
  stale or missing extension installs and `omp-version-drift`.
- **Open on laptop with herdr stopped.** omp-pulse starts herdr and waits for it
  before moving the conversation. If startup fails, the phone conversation keeps
  running; run `herdr config check` on the computer for configuration errors.
- **The phone app shows stale data after an upgrade.** Reload the app once; the
  daemon's release id drives a stale-client check.
