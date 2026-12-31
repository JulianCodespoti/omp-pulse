# Deploying to your own daemon

How to put a change live on a daemon you run yourself, and how to check it
afterwards. Releases for other people are in [releasing.md](releasing.md).

## The pipeline: `scripts/deploy/pulse-deploy.sh`

```sh
scripts/deploy/pulse-deploy.sh               # whatever differs from what is live
scripts/deploy/pulse-deploy.sh --daemon      # the daemon alone, while a change to the screens waits
scripts/deploy/pulse-deploy.sh --apk         # and the Android app, changed or not
scripts/deploy/pulse-deploy.sh --build-only  # build it; nothing goes live
scripts/deploy/pulse-deploy.sh --rollback    # go back to what the last deploy replaced
scripts/deploy/pulse-deploy.sh --phone       # the daemon on this phone, from its own shell
```

Improve this script rather than running ad-hoc build sequences. It finds the
running service through `scripts/deploy/pulse-target.sh`, asks it what it runs,
builds only the parts whose sources differ, and says at the end what went live
and how long each took. A changed line costs, on a 10-core laptop with nothing
else to do, from command to live (with other builds beside it, about twice that):

| Changed | Seconds |
|---|---|
| nothing | 0.2 |
| web client | 2.5 |
| daemon | 6 to 8 |
| Android app | 0.2, and 75 in the background |

The first build of the daemon on a machine compiles its dependencies as well and
takes a minute or two.

### Three parts, three identities

`scripts/release/release-id.sh client|daemon|apk` prints the identity of each: a
fingerprint of the files that part is made from and of nothing else.

- **Web client.** Vite builds it into `<state>/client/<client id>/`, which is never
  written to again, compressed copies included. The file
  `<state>/client/for-<daemon id>` names the client that daemon serves. It is
  written last and renamed into place; the running daemon notices it, and open
  phones hear of the new version as they do of a new release. Nothing restarts.
- **Daemon.** Cargo builds it with the profile `live` (in `Cargo.toml`) and without
  the `embedded-client` feature: optimised like a release, compiled in pieces, no
  client in it. It is kept as `~/.local/opt/omp-pulse/omp-pulse-<daemon id>`, and
  `scripts/deploy/pulse-restart.sh` gets that path. Its
  client is named before it starts; without one it refuses to start.
- **Android app.** `scripts/deploy/pulse-apk.sh` builds it in the background, as the
  user unit `omp-pulse-apk`, and logs to `<state>/logs/apk.log`. The daemon offers
  it from `<state>/client/apk-<version>/` once `<state>/client/apk` names that
  directory. It is due when the app's own sources changed (`mobile/`,
  `phone-harness/`, the runtime, the protocol numbers, the address baked into it),
  not when the client or the daemon did: a phone that shows its computer's Pulse
  needs neither from the app. For **phone mode**, which runs the daemon inside the
  app, use `--apk`.

A pointer belongs to one daemon, so a client never outlives the daemon it was
published for, and an earlier daemon finds its own client again. A daemon nothing is
published for serves the client it carries, which every release does.

A page that is open while its client is replaced goes on loading the chunks it had
not needed yet: the daemon answers for hashed assets of every client still kept. The
last five clients and daemons are kept, and every client that a kept daemon names.

`--rollback` undoes the last deploy, whichever parts it changed, and again the one
before that. What was built before is not built again, so a deploy that returns to
it takes no time.

### Keep a Windows desktop on the same web client

Switching computers opens the web client **that computer serves**. To follow the
Linux computer's deployments, give it an SSH alias that runs commands in WSL on
Windows. Both ends need Python 3.12 or later. Test the alias first: it needs to work
without prompts. Use the desktop daemon's existing state directory as WSL sees it.

```sh
python3 scripts/deploy/pulse-mirror.py my-desktop /mnt/c/Users/me/AppData/Roaming/omp-pulse
```

For automatic updates, put `MIRROR_HOST=my-desktop` and
`MIRROR_STATE=/mnt/c/Users/me/AppData/Roaming/omp-pulse` on separate lines in
`~/.config/omp-pulse/mirror.env`. Then, on the Linux computer:

```sh
install -Dm755 scripts/deploy/pulse-mirror.py ~/.local/lib/omp-pulse/pulse-mirror.py
install -Dm644 -t ~/.config/systemd/user scripts/deploy/omp-pulse-mirror.{path,service}
systemctl --user daemon-reload
systemctl --user enable --now omp-pulse-mirror.{path,service}
```

The path unit follows the deployment record, including rollbacks, from any
checkout. Test builds and edits do not trigger it. It runs at login too. If the
desktop is offline, the service retries every minute with the latest live client.
Check `journalctl --user -u omp-pulse-mirror.service`. To stop following, run
`systemctl --user disable --now omp-pulse-mirror.{path,service}`.

Only the published web files cross SSH. Each daemon's owner credential stays
on its own machine. The desktop must already serve a published client and speak
the same protocol. The receiver checks the live version after the switch and
restores the old pointer if it cannot confirm the change. It keeps five recent
copies and any still in use. Windows executables and Android apps have their own
builds. This does not update them or restart a daemon.

### Merged work

The script refuses a branch that lacks commits of GitHub's `main`. It compares with
what this clone saw last at once, asks GitHub beside the builds, and compares again
before anything goes live.

### The Android build

`pulse-apk.sh` runs its stages in an order that is not free: Vite writes the client
to `public/app`, Capacitor copies it into the app,
`scripts/android/build-runtime.sh` compiles it into the phone's daemon, and Gradle
packages both. By hand it does the same in the foreground. After an AGP or Gradle
bump, or a change of signing, R8 rules or SDK, run
`(cd mobile/android && ./gradlew clean)` first.

It takes the HTTPS endpoint that is baked into the app from Tailscale Serve (needs
`tailscale` and `jq`) or from `OMP_PULSE_SERVER_URL`. Gradle needs JDK 21 (a newer
default JDK fails in jlink); set `OMP_PULSE_JDK` if it is not at
`/usr/lib/jvm/java-21-openjdk`. Sources that failed to build are not tried again by
the next deploy, only by `--apk`.

## Changing the daemon: `scripts/deploy/pulse-restart.sh`

```sh
scripts/deploy/pulse-restart.sh <binary>   # install it and run it; pulse-deploy.sh ends with this
scripts/deploy/pulse-restart.sh            # run the installed one again, for a changed config.toml
scripts/deploy/pulse-restart.sh --status   # what runs, and is a change pending?
scripts/deploy/pulse-restart.sh --force    # restart the service instead, ending every turn it hosts
```

Nothing waits for chats to finish. The daemon changes its own program and keeps its
agents ([updates in place](../internals/updates-in-place.md)), so a deploy is safe
at any time, also from a chat that this daemon hosts. It takes about 0.15 seconds.
Only something that would be cut off is waited for: a shell command a person started
from the phone, dictation, or an install.

The script puts the binary where the service starts it from, asks the daemon to
change, and checks that this build answers here and at the phone's address. A build
that does not start leaves the old daemon running, and the old file is put back, so
that a reboot does not start the broken one.

Use `--force`, or `systemctl restart`, only when the person running the daemon asks:
it ends every turn the daemon hosts. It is needed after a change to the service
definition, and once for a daemon from before updates in place.

The service should start a file of its own, such as
`~/.local/opt/omp-pulse/omp-pulse`, not a checkout's `target/release/omp-pulse`,
which every `cargo build --release` there replaces.

`scripts/deploy/pulse-restart.test.sh` (in the gate) covers finding the service and
keeping its file and the running daemon in step, against a scripted daemon;
`scripts/deploy/deploy-parts.test.sh` covers which parts are built, put live,
rolled back and kept.

## Phone-hosted daemon

`--phone` puts the parts live on the daemon at `127.0.0.1:7681`, from a checkout on
the phone. The client works as on a computer. A new daemon goes to the phone
harness's `pulse-swap` helper instead of `pulse-restart.sh`
(`OMP_PULSE_PHONE_SWAP` can select its path), and the app itself is left alone:
install one with `scripts/android/build-on-phone.sh`.

The helper must provide its idle-safe waiter: it waits until all daemon-hosted
turns finish before restarting. A deployment conversation hosted by that daemon
cannot observe its own cutover before ending. Do not claim that the new daemon is
live merely because the swap was queued; compare `/api/version`'s `daemonId` with
the one the deploy printed after reconnecting. The helper falls back to the app's own
daemon if the new binary fails during startup.

For an isolated smoke check first, use `--build-only` and run the checks through
`e2e/with-test-daemon.sh`, never against the live port.

## Checks against a deployed daemon

These three scripts read a real, deployed daemon. They are not in the gate,
because the gate never touches a real daemon, and because what they compare
(the phone's view, herdr's panes, network timing) only exists on a live
machine. All three are read-only. Send and state-transition regressions run
only through `e2e/with-test-daemon.sh`; see [testing.md](testing.md).

| Script | What it checks | Run |
|---|---|---|
| `scripts/deploy/verify-as-user.mjs` | loads the deployed app as the owner, opens every live laptop session plus N recent ones, and diffs rendered state (message counts, titles, exact rendered paths, console errors, dead sockets) against the daemon | `OMP_PULSE_BASE=https://host OMP_PULSE_TOKEN=... node scripts/deploy/verify-as-user.mjs [N]` (N defaults to 5) |
| `scripts/deploy/verify-perf.mjs` | the load-performance budget of the deployed app on a mid-range phone profile (4x CPU throttle, about 4 Mbps, 150 ms RTT), median of several runs | `OMP_PULSE_BASE=https://host OMP_PULSE_TOKEN=... node scripts/deploy/verify-perf.mjs` |
| `scripts/deploy/verify-herdr-alignment.py` | every herdr pane against the daemon's listing: herdr's view against real files and API ownership | `python3 scripts/deploy/verify-herdr-alignment.py` (`OMP_PULSE_BASE`, default `http://127.0.0.1:7682`; `OMP_PULSE_TOKEN_FILE`, default the state directory's `token`) |

Each exits with the number of failures or mismatches.
