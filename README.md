<p align="center">
  <img src="web/public/icon.svg" width="76" height="76" alt="OMP Pulse icon">
</p>

<h1 align="center">OMP Pulse</h1>

<p align="center">
  <strong>Your AI coding agent, in your pocket.</strong> Follow, answer and steer <a href="https://github.com/can1357/oh-my-pi">omp (Oh My Pi)</a> from Android or iPhone, or run it natively on Android with no computer at all.
</p>

<p align="center">
  <a href="https://github.com/JulianCodespoti/omp-pulse/actions/workflows/ci.yml"><img src="https://github.com/JulianCodespoti/omp-pulse/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="https://github.com/JulianCodespoti/omp-pulse/releases/latest"><img src="https://img.shields.io/github/v/release/JulianCodespoti/omp-pulse?label=release&color=7c65ec" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-MIT-34d399" alt="MIT Licence"></a>
</p>

<p align="center">
  <a href="https://juliancodespoti.github.io/omp-pulse/">Website</a> ·
  <a href="docs/user/getting-started.md">Get started</a> ·
  <a href="#on-your-phone">Phone mode</a> ·
  <a href="https://github.com/JulianCodespoti/omp-pulse/releases/latest/download/omp-pulse.apk">Download APK</a> ·
  <a href="docs/README.md">Documentation</a> ·
  <a href="SECURITY.md">Security</a>
</p>

<br>

<p align="center">
  <a href="docs/media/readme-hero.webp"><img src="docs/media/readme-hero.webp" width="800" alt="Three phones side by side: a &quot;Reply ready&quot; notification over a conversation, a question from the agent with choices to tap, and the list of lines the agent changed in a file"></a>
</p>

<p align="center">
  <em>Get a tap when a reply is ready, answer the agent's question, then check exactly what it changed.</em><br>
  <a href="https://juliancodespoti.github.io/omp-pulse/#film"><strong>Watch the 48-second demo →</strong></a>
</p>

---

## What you can do

Everything you would check at your desk, from wherever you are. Pulse shows the agent's real work as it happens, laid out for one thumb.

- **See what it's doing, as it does it.** Every file it reads, change it makes and test it runs appears the moment it happens; step in mid-task or stop it.
- **Get a tap when it needs you.** Pulse notifies you when a reply is ready or the agent is waiting on you, even when the app is closed. Open **Activity** in the chat menu to review notifications and extension updates.
- **Answer in one tap.** When the agent needs a decision, pick a choice and it carries on, with no typing.
- **Check the work before it lands.** See exactly what changed, open any file, run a command in a terminal, and watch helper agents and the to-do list.
- **Point at what should change.** Open the page your agent is building, tap a part of it and say what you want; then swipe between before and after. Works for pictures, documents and 3D parts too. [How it works](docs/user/reviewing.md).
- **Every conversation, one swipe away.** Sessions are grouped by project, and you can search every conversation by title or by what was said.
- **Make it yours.** Add your own buttons, status chips and cards with [plugins](docs/user/plugins.md), or type `/pulse-plugin` and ask your agent to build one. Nothing runs until you approve it.

And:

- **Pick up right from your terminal.** Links automatically to live desktop omp sessions in any terminal (including [Tern](docs/user/configuration.md#tern)) through the bundled extension, and can hand phone chats into a Herdr or Tern tab without overwriting your terminal's work.
- **Easy on your phone's battery.** Parks its file watcher and drops its wake lock whenever no turn is running, instead of keeping an active terminal session open in the background.
- **Talk instead of typing.** Dictate a message; your speech is turned into text on your own computer, not in the cloud. Or call omp and have a conversation while it works.
- **Switch models on the fly.** Change the model or how hard it thinks, mid-conversation.
- **Never lose a message.** Drafts and unsent messages survive a dropped connection.
- **Keep an eye on limits.** See how much of your model provider's usage limits you have left.
- **Watch-only devices.** Pair a second device that can follow along but not send.

## Two ways to use it

The same app either way. There is no Pulse account and no Pulse server in the middle: your code stays on your hardware, and the agent talks straight to the model provider you already use.

| | [With your computer](#on-your-computer) | [Phone only](#on-your-phone) |
|---|---|---|
| Works on | Android and iPhone | Android |
| Where the agent runs | Your Mac, Windows or Linux computer | The phone itself |
| Good for | Following long tasks away from your desk, answering questions, reviewing changes | Coding with no computer: clone, test, fix |

---

## Quick start

### On your computer

Pulse uses [omp](https://github.com/can1357/oh-my-pi) on your computer. You'll need a model you can use through a provider account, API key or local server. Your provider may charge for prompts. If omp already answers you, skip to **Install Pulse**.

**Get omp working first.** Use a terminal on Linux or Mac (x86_64 or Arm64), or 64-bit PowerShell on x64 Windows. Run both lines for your system. If a download stops with a server error such as `503`, wait a moment and repeat the block that failed. Stop if a signature or checksum doesn't match.

On a minimal Linux install, you may need `curl` to download omp and the `openssl` command to verify it. Run the line for your distribution as root if needed, then return to your usual account to install omp and Pulse.

- Debian or Ubuntu: `apt-get update && apt-get install ca-certificates curl openssl`
- Alpine: `apk add --no-cache ca-certificates curl openssl libstdc++ libgcc`

Linux or Mac:

```sh
sh -c 'installer=$(curl -fsSL --retry 2 https://omp.sh/install) && sh -c "$installer"' &&
export PATH="$HOME/.local/bin:$PATH"
```

Windows (PowerShell):

```powershell
irm https://omp.sh/install.ps1 | iex
$env:Path = "$env:LOCALAPPDATA\omp;$env:Path"
```

Run `omp setup` in the terminal. Sign in to your provider or enter its API key there. Press **Esc** on the provider list to continue. Pick a default model you have access to and press **Enter**. Finish setup, then type `/exit` in omp to get back to your terminal.

<details>
<summary>No provider account? Try a small local model instead of signing in</summary>

**Alpine 3.24:** Skip the server download in step 1. As root, install the Alpine packages with `apk add --no-cache -X https://dl-cdn.alpinelinux.org/alpine/v3.24/community llama-server llama.cpp-cpu`. As your usual user, save the linked model as `model.gguf` in an empty folder. In step 2 run `llama-server` without `./` from that folder.

On a fresh machine you can skip `omp setup` and use these files instead. Don't overwrite an existing omp configuration. This small model is for trying a first message, not for coding.

On Ubuntu 24.04 or Debian 13, use the Ubuntu build. It needs `libgomp.so.1`. If it's missing, run `apt-get update && apt-get install libgomp1` as root, then switch back to your usual account.

1. Download and extract **one** llama.cpp CPU build. On a Mac, **About This Mac** tells you which chip you have. The Intel build comes from an earlier release because the newer one only includes Apple silicon.

   - Mac: [Apple silicon](https://github.com/ggml-org/llama.cpp/releases/download/b13718/llama-b13718-bin-macos-arm64.tar.gz) or [Intel](https://github.com/ggml-org/llama.cpp/releases/download/b13171/llama-b13171-bin-macos-x64.tar.gz)
   - Ubuntu Linux: [x86_64](https://github.com/ggml-org/llama.cpp/releases/download/b13718/llama-b13718-bin-ubuntu-x64.tar.gz) or [Arm64](https://github.com/ggml-org/llama.cpp/releases/download/b13718/llama-b13718-bin-ubuntu-arm64.tar.gz). Check with `uname -m` (`aarch64` means Arm64). These builds aren't for Alpine.
   - Windows: [x64](https://github.com/ggml-org/llama.cpp/releases/download/b13718/llama-b13718-bin-win-cpu-x64.zip)

   Save [this Qwen model](https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/9217f5db79a29953eb74d5343926648285ec7e67/qwen2.5-0.5b-instruct-q4_k_m.gguf) as `model.gguf` next to `llama-server`.
2. Open a second terminal in that folder. Run this and leave it open. On Windows use `.\llama-server.exe` in place of `./llama-server`.

   ```sh
   ./llama-server -m model.gguf -a qwen2.5-0.5b-instruct -ngl 0 -c 32768 -np 1 --host 127.0.0.1 --port 8099 --temp 0 --jinja
   ```

3. In your home folder, create `.omp/agent` if needed. Save these two plain text files there:

`models.yml`

```yaml
providers:
  localtest:
    baseUrl: http://127.0.0.1:8099/v1
    auth: none
    api: openai-completions
    models:
      - id: qwen2.5-0.5b-instruct
        name: Qwen 2.5 0.5B Instruct
        contextWindow: 32768
        maxTokens: 512
        reasoning: false
```

`config.yml`

```yaml
modelRoles:
  default: localtest/qwen2.5-0.5b-instruct
```

</details>

Back in the first terminal, check you can get an answer before installing Pulse:

```sh
omp --no-session -p "Reply with exactly: ready"
```

Look for `ready`. If the model answers in its own words, you can continue. If there's an error or no answer, fix that before installing Pulse:

- **Local model:** leave `llama-server` running. Open `http://127.0.0.1:8099/health` on this computer and wait for `ok`. Check that `models.yml` and `config.yml` are in `.omp/agent` under your home folder, without a `.txt` extension. You don't need to sign in.
- **Provider account:** run `omp` and use `/login` or `/model` to check your sign-in and model. Never paste a key into a chat. Type `/exit` to return to the terminal.

Repeat the check after making changes.

1. **Install Pulse.** The `curl` and `irm` commands below download and run a script. Read [install.sh](install.sh) or [install.ps1](install.ps1) before you paste. If your computer blocks Pulse, stop and check [desktop security warnings](#desktop-security-warnings).

   Linux or Mac:

   ```sh
   sh -c 'installer=$(curl -fsSL --retry 2 https://raw.githubusercontent.com/JulianCodespoti/omp-pulse/main/install.sh) && sh -c "$installer"' &&
   export PATH="$HOME/.local/bin:$PATH"
   ```

   Homebrew (Mac or Linux) can be a release behind. For the latest version use `curl` above instead. To use the tap:

   ```sh
   brew install juliancodespoti/tap/omp-pulse
   ```

   Windows (PowerShell):

   ```powershell
   irm https://raw.githubusercontent.com/JulianCodespoti/omp-pulse/main/install.ps1 | iex
   $env:Path = "$env:LOCALAPPDATA\Programs\omp-pulse;$env:Path"
   ```

   Keep this terminal open. The PATH line lasts for this session. In a new terminal, repeat just that line if `omp-pulse` is not found.

2. **Start Pulse.** You can try it in a browser on this computer without a phone or Tailscale.

   ```sh
   omp-pulse setup
   ```

   If setup offers to start Pulse in the background, accept. **If you see `omp-pulse is configured` (v0.4.1 and earlier) or setup says Pulse isn't running**, run this in the same terminal and leave it open:

   ```sh
   omp-pulse serve
   ```

   Open the full link from setup (including `#pair=...`) in your browser and select **Connect**. A link starting with `http://127.0.0.1` works only on this computer. Keep the link and QR code private: each grants admin access, works once and expires in five minutes. For a new one, run `omp-pulse pair` in a second terminal with Pulse on PATH.

3. **Get your first reply.** If asked about notifications, choose **Not now**. On the new chat screen, tap the folder near the message box. If you see recent projects, tap **Other folder**. Choose an empty folder under your home directory (create one on the computer first), then tap **Use this folder**.

   In **Describe a task**, type `Reply with exactly: pineapple` and tap the up arrow beside it. A local model on a CPU can take a few minutes. Look for `pineapple` **below** your message. A different answer from the model also means Pulse is working. Your own message or an error doesn't count.

   If nothing comes back, run `omp-pulse doctor` in another terminal. Check that it found omp and repeat the `ready` test there. Keep the computer awake and Pulse running while you use it.

   To reply to a chat that was already open in a terminal during setup, wait for omp to finish its work, then reopen that session to load the [Pulse extension](docs/user/configuration.md#the-desktop-extension).

4. **Pair a phone (optional).** Install [Tailscale](https://tailscale.com/download) on both devices and sign in to the same network. If setup already gave you an unused `https://` link, scan that code. Otherwise, open a second terminal with Pulse on PATH.

   Check `tailscale serve status`. On a Mac without `tailscale` on PATH, use `/Applications/Tailscale.app/Contents/MacOS/Tailscale` in its place. If nothing uses `/`, run both commands below and follow any prompt to enable HTTPS. If Pulse already uses it, run only the second. Don't replace another service.

   ```sh
   tailscale serve --bg --set-path / http://127.0.0.1:7681
   omp-pulse pair
   ```

   Check the new link starts with `https://` before scanning. On Android, install the [app](https://github.com/JulianCodespoti/omp-pulse/releases/latest/download/omp-pulse.apk), tap **Connect a computer** and scan. On iPhone, scan with the camera, open in Safari and **don't connect yet**. Tap **Share**, then **Add to Home Screen**. Open Pulse from there and scan again. Turn on notifications if you want them.

This pairs your phone as an admin; to pair another device with less access, see [pairing roles](docs/user/configuration.md#pairing-roles).

### On your phone

Android only, no computer needed: a 64-bit phone with Android 7 or newer and about 600 MB free.

1. Install the [Android app](https://github.com/JulianCodespoti/omp-pulse/releases/latest/download/omp-pulse.apk) (or [add to Obtainium](https://apps.obtainium.imranr.dev/redirect?r=obtainium://app/%7B%22id%22%3A%22com.omppulse.app%22%2C%22url%22%3A%22https%3A%2F%2Fgithub.com%2FJulianCodespoti%2Fomp-pulse%22%2C%22author%22%3A%22JulianCodespoti%22%2C%22name%22%3A%22OMP%20Pulse%22%7D) for automatic updates).
2. Tap **Run on this phone**.
3. Sign in to your model provider and start a chat.

The [phone mode guide](docs/user/phone-mode.md) covers the rest, including letting the agent use your phone.

### Updating Pulse

If you used the script and started `omp-pulse serve`, wait for your agents to finish. Press **Ctrl+C** in that terminal, repeat both **Install Pulse** lines for your system and run `omp-pulse serve` again. For a background service, follow the [service update steps](docs/user/getting-started.md#updating-pulse).

Your browser can still show the old app. At the same address, open the menu at the top left of a new chat. Choose **Settings**, then **Version** under **About**. If it says **Update available**, tap **Update**. After the page reloads, check **Version** says **Up to date**. You don't need a new pairing code.

---

## How it works

Pulse is one small program that runs next to omp on your computer, plus the app on your phone. The program keeps your phone and your terminal in step, makes sure only one of them writes to a session at a time, and does almost nothing while nobody is watching. The Android app contains the same web app, so every client matches the program. For the full picture, read [Architecture](docs/internals/architecture.md) and [Performance](docs/internals/performance.md).

In desktop mode, the daemon starts omp processes for phone-created conversations, links to live desktop omp sessions through its bundled extension (`omp-pulse setup`), and reads session files to show older conversations. The extension links from any terminal, including [Tern](docs/user/configuration.md#tern). **Open on computer** brings an existing Tern tab forward or moves the chat into a new terminal tab once the phone's agent is idle. A session has one writer: if Pulse cannot safely take ownership of a file, it refuses rather than starting a second writer.

---

## Privacy, Security & Limitations

- **Your credentials stay with you.** Devices are stored on your computer by a hash of their key, each with a role (`admin`, `control` or `read`; your own phone is an admin by default). Pairing QR links carry a short-lived code, never your owner secrets.
- **Phone mode is not sandboxed.** In Android phone mode, **`proot` is not a security sandbox**: commands the agent runs have the same Android user ID and permissions as the Pulse app. Read [SECURITY.md](SECURITY.md) before you turn on Android phone tools.
- **Platform limits.** There is no native iOS app and no on-device runtime for iPhone; iPhone uses the web app connected to a computer. The Android app is for arm64 phones only (`arm64-v8a`, with both 4 KB and Android 15+ 16 KB page sizes). The desktop link works on all platforms where omp runs; the strongest session ownership detection (inspecting open file descriptors) and "Open on laptop" (`herdr`, `tern`) are Unix-only ([Windows guide](docs/user/windows.md)).

### Desktop security warnings

The Pulse installers check the archive against `SHA256SUMS` on the same release. A match confirms the download is intact. It doesn't identify the publisher. The Mac builds have no Apple Developer ID signature. The Windows executable has no Authenticode signature.

If a checksum fails, or Gatekeeper or SmartScreen blocks Pulse, stop. Don't run the file or turn off protection. On a managed computer, ask your IT team whether you can use Pulse. If you suspect someone changed the download, [report it privately](SECURITY.md#reporting-a-vulnerability).

---

## Build from Source

You need Git, **Rust 1.95+** with Cargo and a C compiler, and **Node.js** with npm (22.22.2 or later in the 22 series, 24.15+ in the 24 series, or 26+). On Windows use the MSVC toolchain and install the Visual Studio Build Tools with Desktop development with C++.

Run these lines in order in a terminal or PowerShell. Stop if any command fails. If PowerShell blocks npm scripts, use `npm.cmd` and `npx.cmd` instead. Build the web client in the checkout first: Cargo embeds it in the binary.

```sh
git clone https://github.com/JulianCodespoti/omp-pulse.git omp-pulse
cd omp-pulse
cd web
npm ci
npx vite build --base=./ --outDir ../public/app --emptyOutDir --sourcemap false
cd ..
cargo install --path . --locked
omp-pulse --version
```

Cargo installs into its bin folder, normally `.cargo/bin` under your home folder. If the last command isn't found, add that folder to PATH. Follow [On your computer](#on-your-computer) to set up omp, skip the Pulse download and continue with `omp-pulse setup`.

To build the static product & documentation website locally into `website/dist/`:

```sh
node website/build.mjs
```

---

## Documentation

| Guide | What it covers |
|---|---|
| [Getting started](docs/user/getting-started.md) | Install Pulse, pair your phone and start your first conversation |
| [Configuration & CLI](docs/user/configuration.md) | All commands, `config.toml`, state files, environment variables, local speech-to-text |
| [Networking & HTTPS](docs/user/networking.md) | Tailscale Serve, Cloudflare Tunnel, LAN trade-offs, and PWA secure-context requirements |
| [Android Phone Mode](docs/user/phone-mode.md) | On-device Alpine runtime, storage & battery setup, Obtainium updates, Android agent tools |
| [Sandboxed Plugins](docs/user/plugins.md) | Custom drawer chips, transcript cards, quick actions, and host-command data sources |
| [Windows Setup](docs/user/windows.md) | Installing, running as a Task Scheduler task, and platform differences on Windows |
| [Architecture](docs/internals/architecture.md) · [Performance](docs/internals/performance.md) | Subsystem map, the three live paths, ownership arbitration, and measured benchmarks |
| [Documentation Index](docs/README.md) | Full user, contributor, Android build, UI review, and internals index |

---

## Contributing & Licence

Bug reports and focused pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) for workspace setup and run `scripts/ci.sh` before opening a PR (AI coding agents: read [AGENTS.md](AGENTS.md) first). Community participation follows the [Code of Conduct](CODE_OF_CONDUCT.md). Release notes live in [CHANGELOG.md](CHANGELOG.md).

**Relationship to omp:** OMP Pulse is an independent, unofficial companion for [omp (Oh My Pi)](https://github.com/can1357/oh-my-pi), not affiliated with or endorsed by its authors. It contains no `omp` source code.

**Licence:** [MIT](LICENSE). Third-party notices — including the unmodified GPL-2.0 `proot` binaries bundled in the Android APK and accompanied by complete source archives on every release — are documented in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
