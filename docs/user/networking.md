# Networking: reaching your daemon from a phone

There are three ways to get from your phone to the daemon. They are not equal:
two give you HTTPS and the full app, one is degraded. This document gives the
commands for each and explains why the difference matters.

## Why HTTPS matters

The phone app is a progressive web app. It registers a service worker, keeps
an offline queue, subscribes to Web Push for background notifications, and
uses binary WebSocket frames for compressed payloads. Browsers only permit
service workers, the Push API, and those binary frames in a **secure context**
(an HTTPS page, or `http://localhost`). On a plain-http LAN address:

- the service worker will not register, so the app cannot be installed and has
  no offline cache;
- Web Push subscriptions are refused, so background notifications never
  arrive;
- the app falls back to text frames and polling. That still works, it just is
  not what the app was built for, and every byte costs more.

So: use a TLS-terminating tier for everyday use, and treat plain LAN as a
quick-look tier.

## Tier 1: Tailscale (recommended)

Install Tailscale on the machine running the daemon and on the phone (the
Tailscale app for iOS or Android). Both devices must be signed into the same
tailnet.

```sh
sudo tailscale up
```

Then let Pulse do the rest:

```sh
omp-pulse setup
```

The daemon binds to `127.0.0.1:7681` by default, which is right for this tier:
Tailscale proxies to the loopback interface and nothing else on the network can
reach the daemon directly. With your agreement, setup exposes that port through
Tailscale's HTTPS proxy. Through v0.4.1 setup only writes the configuration.
Run `omp-pulse serve` in that case and leave it open. To set up HTTPS by
hand, check `tailscale serve status` in another terminal. If `/` is free:

```sh
tailscale serve --bg --set-path / http://127.0.0.1:7681
```

Run `omp-pulse pair` to get a fresh HTTPS link.

If that address already serves something else, newer setup versions print a
command that puts Pulse on a port beside it, such as `:8443`.

Your URL is `https://<machine>.<tailnet>.ts.net/`. `tailscale serve` terminates TLS with a certificate your devices
trust automatically, so this is a secure context: the app installs, Web Push
registers, and binary frames work. The URL is only reachable by devices on
your tailnet. The daemon detects this front door and uses it in pairing links.

Binding the daemon to the tailnet IP instead does not give you HTTPS: the phone
would reach it over plain HTTP, which is tier 3 with extra steps.

To take the address down again (use its port if it isn't 443):

```sh
tailscale serve --https=443 --set-path / off
```

To clear the whole serve configuration: `tailscale serve reset`.

If you want to reach the daemon from outside the tailnet, `tailscale funnel`
can publish the same proxy publicly. Think hard before doing that: device
credentials are then your only protection, and the daemon was designed
for a private network. See the security model in [SECURITY.md](../../SECURITY.md).

## Tier 2: Cloudflare Tunnel

A quick tunnel needs no account, no DNS, and no inbound firewall rules; it
works from anywhere, including machines behind CGNAT:

```sh
cloudflared tunnel --url http://127.0.0.1:7681
```

`cloudflared` prints a `https://<random>.trycloudflare.com` URL. It is HTTPS,
so this is a secure context and the full app works. Caveats:

- the quick-tunnel URL is random and changes every time the process starts, so
  you must re-open it on the phone each time;
- the URL is public: anyone who finds it reaches your daemon. Device
  credentials are then your only protection. The pairing link carries only a
  short-lived, single-use enrollment code in its URL fragment, and fragments
  are never sent to servers;
- traffic passes through Cloudflare's edge.

For a stable hostname, use a named tunnel:

```sh
cloudflared tunnel create omp-pulse
cloudflared tunnel route dns omp-pulse pulse.example.com
cloudflared tunnel --url http://127.0.0.1:7681 run omp-pulse
```

You can lock the named tunnel down further with a Cloudflare Access policy.
Run `cloudflared tunnel run` under the service manager of your choice so it
survives reboots.

## Tier 3: LAN plus token (degraded)

On a trusted home network, no tunnel is needed, but the daemon must listen on
the LAN interface rather than loopback:

```sh
omp-pulse setup --bind 0.0.0.0 --no-tailscale
```

`0.0.0.0` stands for every network the computer is on. Setup saves it in
[`config.toml`](configuration.md#configtoml), and the QR code and link it prints
carry the computer's address on your network. If that is the wrong address, find
the right one with `ip addr` (Linux), `ifconfig` (macOS) or `ipconfig` (Windows)
and give it to `--bind`. The code works once, for five minutes; `omp-pulse pair`
prints a new one.

Firewall note: open TCP 7681 on the laptop's firewall, and only on the
interface/subnet you trust. On Linux with UFW:

```sh
sudo ufw allow from 192.168.1.0/24 to any port 7681 proto tcp
```

On macOS, allow incoming connections when prompted; on Windows, add an inbound
rule for private networks in Windows Defender Firewall.

Why this tier is degraded: plain http is not a secure context, so the app
cannot install, Web Push subscriptions are refused, and binary frames are
unavailable; the app falls back to text frames and polling. Device credentials
also cross the LAN in the clear, which is acceptable on a trusted home
network and not on public Wi-Fi. Tailscale is free for personal use and takes
two commands; prefer it.

## Live previews

When you [open a page](reviewing.md) that your agent is working on, it comes from a
second address of your computer. A browser keeps addresses apart, so a page that
somebody else wrote cannot read what Pulse keeps on your phone. What you have to do
depends on how your phone reaches Pulse:

- **Tailscale.** Nothing. With the first preview, Pulse asks Tailscale for a second
  HTTPS port beside the one it has, `8443` or the next free one, for devices on your
  tailnet only. On Linux, Tailscale may want you to allow that once: Pulse shows the
  command. `tailscale serve --https=8443 --set-path / off` takes the address down again.
- **Your home network.** Open a second TCP port in the computer's firewall, if it has
  one: the one after Pulse's own, `7682`. If that port was taken, `preview.json` in the
  [state directory](configuration.md#files) has the one in use.
- **A named tunnel, or a proxy of your own.** Give it a second address that leads to
  the preview port, and name both in `config.toml`:

  ```toml
  preview_port = 7682
  preview_origin = "https://preview.example.com"
  ```

  A subdomain of the same domain works best. Phones with strict cookie settings may
  refuse one on another domain.
- **A quick tunnel.** It has one address, so a live page cannot be kept apart from Pulse
  and is not shown. HTML files still open.

An address for previews is no way into Pulse. Without a device that is paired and has
just opened a page, it answers with a refusal.

## Revocation and migration from shared-token pairing

Each enrolled device has its own read, control or administrator credential.
An administrator can revoke one device in Settings without disrupting other
devices or stopping desktop sessions. The affected device must pair again.

Older versions shared the desktop owner credential with phones. Merely
installing the new binary cannot invalidate a credential still used for
desktop administration. Perform the explicit cutover when ready to re-pair:

1. Stop the daemon or its service. Do not stop the desktop omp sessions.
2. Unset `OMP_PULSE_TOKEN` and `OMP_REMOTE_TOKEN` overrides if configured.
   `omp-pulse migrate-owner-token` refuses to rotate while an override remains.
3. Run `omp-pulse migrate-owner-token`. It replaces the desktop owner token
   on disk and refuses to run while the daemon is active.
4. Start the daemon, then run `omp-pulse pair` (admin by default) for your own
   device. Pair other devices with `--role control` or `--role read` as needed.
5. Forget the old pairing on each phone and redeem a fresh enrollment code.
   Old shared credentials are rejected by the restarted daemon.

The owner credential is never printed in the pairing QR. Treat both enrollment
links and device credentials as secrets. Use HTTPS: URL fragments are not sent
in HTTP requests, but pairing redemption and authenticated API requests do
transmit credentials.
