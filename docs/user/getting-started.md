# Getting started

Install Pulse on your computer, pair your phone and start your first
conversation. If you only want the agent on an Android phone, with no computer,
skip this guide and read [Phone mode](phone-mode.md).

## 1. What you need

- A Mac, Windows or Linux computer with [omp](https://github.com/can1357/oh-my-pi) installed and working. Check with `omp --no-session -p "Reply with exactly: ready"`. If omp has no model, run `omp setup` to sign in and choose one.
- A browser on the computer, or an Android phone or iPhone.
- [Tailscale](https://tailscale.com) signed in on both the computer and the phone. It is optional but recommended: it gives your computer a private, secure address that works anywhere.

## 2. Install Pulse

Before copying a command, read about
[Mac and Windows security warnings](../../README.md#desktop-security-warnings).

On Mac and Linux:

```sh
sh -c 'installer=$(curl -fsSL --retry 2 https://raw.githubusercontent.com/JulianCodespoti/omp-pulse/main/install.sh) && sh -c "$installer"' &&
export PATH="$HOME/.local/bin:$PATH"
```

On Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/JulianCodespoti/omp-pulse/main/install.ps1 | iex
$env:Path = "$env:LOCALAPPDATA\Programs\omp-pulse;$env:Path"
```

If a download stops with a server error such as `503`, wait a moment and repeat the block that failed. Stop if a signature or checksum doesn't match.

Keep this terminal open for setup. If a new terminal cannot find `omp-pulse`,
repeat the PATH line for your system.

Both installers check the download against the release's published checksums
(`SHA256SUMS`) before installing. Pulse goes to `~/.local/bin` on Mac and Linux,
and to `%LOCALAPPDATA%\Programs\omp-pulse` on Windows. The Windows guide has
more detail, including how to inspect the script first:
[Windows](windows.md).

## 3. Set it up

```sh
omp-pulse setup
```

If setup offers to start Pulse in the background and set up HTTPS, accept.
With these versions, `--yes` skips the question. `--no-service` and
`--no-tailscale` skip the corresponding steps.

**Through v0.4.1, setup only configures Pulse.** If setup prints
`omp-pulse is configured` or says Pulse isn't running, start it now:

```sh
omp-pulse serve
```

Leave that terminal open. To try Pulse on this computer, open the full link
printed by setup in a browser and choose **Connect**. A link to `127.0.0.1`
works only on this computer. Keep it private. Use a fresh code for your phone.

On Linux, a background service can stop when you log out. If yours will, setup
says so and gives the command that keeps Pulse running.

Why https matters: browsers only allow notifications and adding Pulse to your
Home Screen on a secure (https) address. Without one, Pulse still works on your
home Wi-Fi, but you lose both. See
[Why HTTPS matters](networking.md#why-https-matters).

Prefer not to use Tailscale? [Networking](networking.md) covers Cloudflare
Tunnel and plain home Wi-Fi.

### Updating Pulse

To update on Windows, [stop Pulse first](windows.md#updating). On Mac and
Linux, wait until no agent is working. If you started `omp-pulse serve`, press
**Ctrl+C**, run the installer again and restart `omp-pulse serve`. For a
background service, run the installer again, then `omp-pulse service install`
and `omp-pulse service restart`. With Homebrew, `brew upgrade omp-pulse` takes
the installer's place. Your phones stay paired.

A paired browser can keep the old app even after you reload the page.
Open Pulse at the same address. From a new chat, open the top left menu,
choose **Settings** and find **Version** under **About**. If it says
**Update available**, open that row and tap **Update**. After the page
reloads, check that **Version** says **Up to date**. Keep your browser data
so you stay paired.

## 4. Pair your phone

Use an unused HTTPS code from setup. If you have only a local link, sign in
to the same Tailscale network on both devices. In another terminal, check
`tailscale serve status`. If nothing uses `/`, run both commands below. If
Pulse is already served there, run just the second. If another app uses it,
[choose a separate address](networking.md#tier-1-tailscale-recommended).

```sh
tailscale serve --bg --set-path / http://127.0.0.1:7681
omp-pulse pair
```

Follow Tailscale's instructions to enable HTTPS if asked. Check the link from
`pair` starts with `https://` before scanning it.

- **Android app:** install the [Android app](https://github.com/JulianCodespoti/omp-pulse/releases/latest/download/omp-pulse.apk), tap **Connect a computer** and scan the QR code. It carries your computer's address, so there is nothing to type.
- **iPhone:** scan the QR code with the camera and open the link in Safari, but don't connect yet. Tap **Share**, then **Add to Home Screen**. Open Pulse from your Home Screen and scan the code there. Notifications only work from the Home Screen, which keeps its own pairing.
- **Another phone's browser:** scan the QR code, open the link and tap **Connect**.

If offered, turn on notifications. You can also do this in Settings.

Each code works once and expires after five minutes; run `omp-pulse pair` for a
fresh one. The code pairs your phone as an **admin**. Every paired device
has a role:

| Role | What it can do |
| --- | --- |
| `admin` (default) | Everything: send messages, run commands, add model providers, pair more devices and remove access. |
| `control` | Send messages and run commands on the computer, but not add model providers or manage devices. |
| `read` | Read conversations and follow live updates, but not send, stop or change anything. |

To pair someone else's device, or a spare one, with less access, run
`omp-pulse pair --role control` or `omp-pulse pair --role read`. More on roles:
[Pairing roles](configuration.md#pairing-roles).

## 5. Start a conversation

Start a new conversation in a project folder, or open a session that is already
running on your computer, including one you began in your terminal. You can read
any session straight away.

To reply to a chat that's open in a terminal, Pulse sends your message to
that running copy of omp. The extension installed by `omp-pulse setup`
connects automatically in any terminal.

Without the extension the chat is read-only in Pulse. If omp was already
open during setup, wait for it to finish its work, then reopen the session
to load the extension. If you still can't reply, run `omp-pulse doctor`
and check [the desktop extension](configuration.md#the-desktop-extension).

### What it checked

Under a finished reply Pulse says which tests, builds and other checks the agent really ran: "3 checks
passed", "1 of 3 checks failed", or "No checks ran" when it changed code without testing it. This comes
from the commands themselves and not from what the agent wrote. Tap the line to see each command, how it
ended and what it printed. A check from before the last change to a file is shown as out of date.

### Files it makes

When a reply is finished, the files it made are listed under it, also the ones a script made without the
reply naming them ("Changed by a command"). Tap one to read it: pictures, PDFs,
Word and Excel files, CSV tables, STL models, videos and Markdown open in Pulse, and anything else can be
shared to another app. A file outside the chat's folder opens when the chat names it, but only to read.

To say what is wrong with one spot, choose **Comment**. On a picture or a PDF page, tap the spot or drag
a box around it; in a spreadsheet, tap the cell first; in a Word or Markdown document, tap the paragraph.
Then write what should change. You can collect comments on several files. They wait above the message box,
where a tap opens one to change it, and go to omp as one message when you press Send. Pictures and pages
arrive with the spots marked.

### Pages it builds

When your agent starts a dev server, a button with the page's name appears under the chat's header. Tap it
to use the page on your phone, tap what should change, and compare it with how it was:
[Reviewing what an agent builds](reviewing.md).

### Switch chats

Tap a tab above the message box to switch chats. Swipe along the row to see more tabs.
The chat with the newest agent reply comes first. Sending a message or reading a
chat doesn’t move its tab. If you move a tab yourself, that order lasts until the next reply.
Swipe back to the start of the row and tap **+** to open a new chat in the same
project. You can change the project before sending your first message.

![Chat tabs between the New chat plus button and the Director waveform.](../media/screenshot-chat-tabs.png)

Tap the waveform to open [Director](configuration.md#director). Tap the speech bubble
in the same spot to return to your chats.

![Director’s message box with a speech bubble at the right end of the tab row.](../media/screenshot-director-tabs.png)

Tap the active tab or press and hold any tab to rename, move or close it. **Close tab**
keeps the chat, its draft and any running work. Tap **Undo** to put the tab back.

![The Chat tab menu with a name field and buttons to save, move or close the tab.](../media/screenshot-chat-tab-menu.png)

### Chat icons

Pulse picks icons on this device from chat titles and project names, even with Director off. To pick
one yourself, open **Chat settings > Chat icon**. Choose **Automatic** to let Pulse pick again.

To follow one chat while you read another, hold it in the list and choose **Watch**. It stays in a corner
of your other chats and shows when it is done or needs you.

### Suggested replies

When omp predicts a reply, it appears in grey inside the empty message box.
Tap the box to read it. Press **Space**, Tab or Right Arrow to accept it.

Already started typing? Tap **Suggested replies** (the sparkles beside **+**)
and choose a reply to add below your words. You can leave the chat and come
back to the same choices until the next turn. Nothing is sent until you send
it.

In omp settings, **Composer Predictions** controls whether omp asks the model
for a suggestion. Each eligible turn can use one extra billed request. Opening
the same chat on another device does not request another prediction. Turn on
**Prediction Alternatives** to get up to four choices. Swipe across the empty
message box to see the other predictions one at a time.

## 6. Check notifications

If you skipped them while pairing, open **Settings** in the app and choose
**Notifications**. To check that everything is
connected, run this on your computer:

```sh
omp-pulse push-test
```

It sends a real notification to every device that has them on. On iPhone,
notifications work only once Pulse is added to your Home Screen. See
[Notifications](configuration.md#notifications).

## 7. If something doesn't work

Run:

```sh
omp-pulse doctor
```

It checks every link between your phone, Pulse and omp. If that does not point
you at the problem, see [Troubleshooting](configuration.md#troubleshooting).

## 8. Next

- [Phone mode](phone-mode.md): run the agent on your Android phone.
- [Plugins](plugins.md): add your own buttons, chips and cards.
- [Networking](networking.md): Tailscale, Cloudflare Tunnel and home Wi-Fi.
- [Configuration and operation](configuration.md): every command and setting.
