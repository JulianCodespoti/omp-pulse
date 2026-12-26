# Running omp-pulse on Windows

This is the whole setup for a Windows machine, plus an honest account of what is
degraded there and what has not been tested.

## What you need

- Windows 10 or 11 (64-bit). The binary imports only system DLLs and the
  universal CRT, so there is nothing else to install.
- `omp` already working on that machine. omp-pulse drives your existing omp; it
  does not bundle it. Check with `omp --version` in PowerShell.
- A phone on the same network, or Tailscale on both.

## 1. Install

If you already have Pulse, [stop it before updating](#updating). You can
[read the installer](../../install.ps1) first. In a 64-bit PowerShell window,
run both lines:

```powershell
irm https://raw.githubusercontent.com/JulianCodespoti/omp-pulse/main/install.ps1 | iex
$env:Path = "$env:LOCALAPPDATA\Programs\omp-pulse;$env:Path"
```

The installer checks the Windows archive against `SHA256SUMS` and installs
`omp-pulse.exe` to `%LOCALAPPDATA%\Programs\omp-pulse\`. The second line puts
it on PATH in this window. In a new window, repeat just the PATH line if
PowerShell can't find Pulse.

To install by hand instead, download `omp-pulse-<version>-x86_64-pc-windows-msvc.zip`
and `SHA256SUMS` from the release, compare the hashes, and unzip `omp-pulse.exe`
somewhere stable:

```powershell
Get-FileHash .\omp-pulse-<version>-x86_64-pc-windows-msvc.zip -Algorithm SHA256
```

## 2. First run

```powershell
omp-pulse.exe setup
```

That creates the owner credential, writes a config file and installs the desktop
extension. If setup offers to start Pulse in the background, accept. If it
only says `omp-pulse is configured` (through v0.4.1), or Task Scheduler cannot
start it, run this and leave the window open:

```powershell
omp-pulse.exe serve
```

Open the complete link from setup in a browser on this computer. A link to
`127.0.0.1` won't work on your phone.

Configuration and state both live in `%APPDATA%\omp-pulse\` (`config.toml`,
the owner credential `token`, which you should treat like a password, and the
rest of the files listed in [configuration.md](configuration.md#files)).

Pulse follows omp's session folder, normally `%USERPROFILE%\.omp\agent\sessions`.
It keeps reading an older Pulse store with existing chats unless you pick a
profile or override the folder. See [where sessions are found](configuration.md#where-sessions-are-found).
To check what Pulse resolved:

```powershell
omp-pulse.exe version
```

If that says `omp binary:  (not found; install omp or set OMP_BIN)`, set
`OMP_BIN` to the full path of your omp executable, or add its folder to PATH.

## 3. Let your phone reach it

The app needs a **secure context** (HTTPS or `localhost`) to install, keep an
offline cache and receive notifications; a plain `http://192.168.x.x` address
does not qualify. [networking.md](networking.md) explains the three ways in and
the trade-offs; the commands are the same on Windows. In short:

### Tailscale (recommended)

Install Tailscale on the Windows machine and on the phone, sign in on both, and
use an unused HTTPS code from setup. If setup printed only a local link, open
a second PowerShell window with Pulse on PATH. Check `tailscale serve status`
first. If nothing uses `/`, run both commands. If Pulse already uses it,
run only the second. Don't replace another service.

```powershell
tailscale serve --bg --set-path / http://127.0.0.1:7681
omp-pulse.exe pair
```

Binding the daemon to the tailnet address instead (`--bind` with
`tailscale ip -4`) does not give you HTTPS: the phone would reach it over plain
HTTP, which is the degraded tier.

### Cloudflare Tunnel

```powershell
omp-pulse.exe serve
cloudflared tunnel --url http://127.0.0.1:7681
```

The quick-tunnel URL is public and changes on every start; read the caveats in
[networking.md](networking.md#tier-2-cloudflare-tunnel) first.

### LAN (degraded)

```powershell
omp-pulse.exe setup --bind 192.168.1.50   # your LAN address
```

Windows Defender Firewall blocks inbound connections by default, so add a rule.
This needs an elevated PowerShell **once**:

```powershell
New-NetFirewallRule -DisplayName "omp-pulse" -Direction Inbound `
  -Action Allow -Protocol TCP -LocalPort 7681 -Profile Private
```

Keep it on `Private` so it never applies on a coffee-shop network. On this tier the
app still works for browsing and prompting, but it cannot be installed to the home
screen and notifications will not arrive.

## 4. Pair the phone

Scan the QR code for the HTTPS address. On an iPhone, add Pulse to the Home Screen first
and scan from there. For a new code, run:

```powershell
omp-pulse.exe pair
```

The code expires after five minutes and can be used once. The phone receives
an independent credential, an admin by default (it can add model providers and
manage devices); use `pair --role control` or `pair --role read` for a device
with less access. Keep enrollment links private.

## 5. The background task

Through v0.4.1, use `omp-pulse.exe serve` in a terminal. The old task may
register without starting Pulse. Newer versions offer a background task during
setup. To install that task separately or check on it:

```powershell
omp-pulse.exe service install
omp-pulse.exe service status
```

On Windows this registers a Task Scheduler task called `OmpPulse` that starts
Pulse when you sign in. The task belongs to your account and needs no admin
rights. Installation also starts it, waits until Pulse answers and says so if it
doesn't. A real Windows Service would need a service-control binary; a logon task
keeps this user-level.

Pulse runs without a window, though one may flash up for a moment when you sign
in. It keeps running on battery, starts again after a crash and stops when you
sign out. Its log is `%APPDATA%\omp-pulse\logs\service.log`.

`omp-pulse.exe service uninstall` removes the task. Your pairings and settings
stay.

If Windows answers `Access is denied`, the task was made in an administrator's
terminal, which older versions needed. Once no agent is working, end `OmpPulse`
in Task Scheduler if it's running. Remove the task in an administrator's
terminal. Return to an ordinary one for the installation:

```powershell
schtasks /Delete /TN OmpPulse /F
```

### Updating

Windows can't replace `omp-pulse.exe` while it's running. Wait until no agent
is working, then stop Pulse the way you started it:

- **Terminal:** if you ran `omp-pulse serve`, press **Ctrl+C** in that window
  and wait for the prompt. Removing a task won't stop this copy.
- **Background task:** through v0.4.1, end `OmpPulse` in Task Scheduler first
  if it's running. Run `omp-pulse.exe service uninstall` to remove the task.
  On newer versions that command also stops it.

Run both lines in [step 1](#1-install) again in an ordinary PowerShell window.
The original command didn't save an `install.ps1` file. Check the new version
with `omp-pulse.exe --version`, then run `omp-pulse.exe serve` again or, on
versions after v0.4.1, `omp-pulse.exe service install` for the background task.
Your phones stay paired. If you use Pulse in a browser,
[finish the update there](getting-started.md#updating-pulse) too.

## 6. Check it

```powershell
omp-pulse.exe doctor
```

Every line either passes or says why. It reports the omp binary it found, the
sessions it can see, the address the running daemon actually bound, whether that
address is a secure context, and what ownership protection this platform gives.

Once the phone has the app installed and has allowed notifications:

```powershell
omp-pulse.exe push-test
```

That sends one real notification per subscribed device. If none arrive, the app is
either not installed to the home screen or notifications are blocked for it.

## What is degraded on Windows

Some features are reduced or missing on Windows:

| feature | Windows | why |
|---|---|---|
| phone browsing, prompting, streaming | full | no platform dependency |
| notifications | full | needs a secure context, as everywhere |
| history, search, file browsing | full | |
| autostart | Task Scheduler logon task | a real service needs a service-control binary |
| Open on computer | Tern only | the herdr launcher targets Unix; desktop sessions started by you still link normally |
| protection against two writers on one session | **reduced** | see below |

**Desktop link.** With the bundled extension installed (`omp-pulse.exe setup` or
`omp-pulse.exe desktop-control install`), interactive desktop omp sessions dial the
daemon over loopback (`127.0.0.1`) with no Unix-socket or terminal dependency.
**Two-writer protection.** omp rewrites a session file wholesale from memory, so
two processes writing one session destroys history. omp-pulse refuses to spawn a
writer for a session another omp already holds. It detects that in three layers:
a sidecar `.owner` file, matching process arguments, and inspecting open file
handles. The third layer needs `/proc` (Linux) or libproc (macOS); Windows has no
cheap equivalent, so it runs with the first two. In practice: if the other omp was
started with the session path or id on its command line, or by another omp-pulse,
it is detected. A session opened in a way that names neither is not.
`omp-pulse.exe doctor` states this plainly under `ownership-guard`.

## What has not been tested

omp-pulse is compiled for Windows, its test suite runs on real Windows in hosted
CI, and the release build links the C runtime statically (the release workflow
checks it imports no Visual C++ runtime DLL). **It has not been used interactively
on Windows.** The Linux and Alpine paths are exercised end to end; on Windows only
the tests have run.

So if you are the first person to run this on Windows, expect the rough edges to be
in the platform-specific corners: the Task Scheduler task, path handling with
spaces, and the ownership guard. `omp-pulse.exe doctor` is the first thing to run
when something looks wrong, and its output is the most useful thing to send back.
