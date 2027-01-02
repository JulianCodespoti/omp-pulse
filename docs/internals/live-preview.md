# Live previews and commenting on a page

A dev server on the computer, open and working on the phone: its pages, routes,
uploads, event streams and hot-reload sockets. A tap on a part of the page says
what should change there, and omp gets the element, its component and line, and
a picture. Nobody forwards a port or configures the dev server.

There is one place that shows a page, `web/src/app/review/PageStudio.tsx`. The
chip under a chat's header, a link in a reply, a file's own button and
**Live preview** in Chat settings all open it.

## Why previews have an address of their own

A page shown under a path of Pulse's own origin can read what Pulse keeps in the
browser, the pairing credential first of all. An iframe sandbox without an origin
prevents that, and takes away the page's storage, cookies and service worker with
it: most real apps then fail to start. And a path in front of every address breaks
the ones that dev servers write, such as `/src/main.tsx` and a socket at the root.

Browsers tell origins apart by scheme, host **and port**. So a second listener
(`src/server/preview.rs`) answers on the same host and another port, with the dev
server's pages from its root. Every address in them is right as it stands, and the
browser itself keeps the page and Pulse apart.

`src/server/preview/door.rs` finds the address that leads a phone there:

| The phone has Pulse open on | Previews come from |
|---|---|
| `http://localhost:7681`, or the computer's address on the LAN | the same host, the listener's port |
| the computer's Tailscale HTTPS address | a second HTTPS port that Pulse asks Tailscale for, on the first preview |
| another proxy or tunnel | `preview_origin`, which only its operator can make |

A page that loads proves that the phone gets there. If nothing comes, or only the browser's own page
about an address that it cannot reach, `LivePage.tsx` asks that address for a script of Pulse's and
names the firewall when there is no answer.

The listener takes the port after Pulse's own, or any free one, and keeps it in
`<state_dir>/preview.json`: an HTTPS address in front of it names the port.

## From a tap to the page

1. **Finding it.** `GET /api/preview/servers?session=` lists what listens on
   loopback (`src/server/preview/servers.rs`). A server belongs to the chat when its
   agent started it or it runs in the chat's project folder. omp names the chat in the
   environment of every command (`PI_SESSION_FILE`), so one that runs on as a service, in
   whatever folder, is known too. Only those are asked for a page, each once however many
   phones want the list. A server on a port that the system picked (32768 and up) has to stay
   for three seconds first: it is most often that of a unit test, which counts what it is
   asked. The phone asks when a chat opens, around each command of its agent and at the end
   of a turn, never on a clock.
2. **Getting in.** `POST /api/preview/open {port, path}` needs the pairing credential
   and answers with an address that holds a signed ticket, good for a minute. The
   listener trades it for a signed `HttpOnly` cookie and redirects to the page
   (`src/server/preview/pass.rs`). The cookie names the device, so unpairing it ends
   its previews at once, open sockets included. Nothing is kept per preview: a daemon that
   was replaced still knows every pass.
3. **Carrying it.** `src/server/preview/proxy.rs` passes requests on, in both directions
   as they come.

What the proxy changes, and why:

- **Host, `Origin` and `Referer`** become `localhost:{port}`. Dev servers refuse
  others, and with that check in place nobody has to switch it off.
- **Redirects** to another port of this computer lead to a ticket for that one, so a
  sign-in server beside an app works.
- **Cookies** carry the preview's port in front of their name. Cookies know no ports,
  and every dev server and Pulse share the host.
- **`http://localhost:3001` in the page** leads to the computer and not to the phone,
  under `/__pulse__/port/3001/`. To the browser that is the page's own origin, so the
  daemon keeps the rules for other origins itself (`src/server/preview/beside.rs`): what
  CORS forbids at the desk stays forbidden on the phone.
- **Policies** about framing and content go, since they were written for a page that is
  not in a frame and has no helper in it. The page gets a policy that lets only Pulse
  frame it.

A page of another service on the same computer cannot act through the cookie: only
requests of the preview's own pages, and a person going there, are let through.

## Fast on a phone's connection

On the computer a page's hundred small files cost nothing. On a phone each costs a round trip,
and a browser learns of a file only from the one that imports it.

- **The imports are followed beforehand.** When the daemon finds a server it loads its page, follows
  every `import` from there (`src/server/preview/modules.rs`) and so has the dev server compile them
  all before anybody waits. The page then names them in a `Link: rel=modulepreload` header, and the
  browser asks for all at once. In the header and not in the page: React 18 throws a page away whose
  head is not as it wrote it. A file that is gone makes the daemon look again.
- **Scripts come without their source maps**, which Vite writes into them: two thirds of a page's
  bytes, for a debugger that no phone has open. A comment that needs a line asks for the whole script
  (`x-pulse-whole`).
- **Text is compressed**, unless the browser is on this computer.

From the tap until the page has drawn something, in a browser in the lab, with the daemon behind HTTPS and
HTTP/2 as behind Tailscale. The daemon, the dev server and the browser shared one and a half CPU cores.
"Directly" is the same dev server over the same link without Pulse:

| Median | 20 modules, first | again | directly | 275 modules, first | again | directly |
|---|---|---|---|---|---|---|
| No delay | 281 ms | 132 ms | 128 ms | | | |
| 20 ms, 50 Mbit/s | 582 ms | 283 ms | 820 ms | | | |
| 60 ms, 20 Mbit/s | 531 ms | 333 ms | 1,648 ms | 2,198 ms | 979 ms | 6,912 ms |

Of the small one, the phone's own part is 103 ms of work for the browser's main thread the first time and
58 ms again, on a laptop's processor. On one a quarter as fast, that is 0.3 s more.

What is left of the large one is the page itself: a dev server answers 259 "has this changed?" in
50 ms, and the app then starts up.

**The page is shown when it has drawn something**, and until then something stands over it. That it has loaded is
no sign of it: an app's scripts have only just run by then. And it must not be made invisible instead. A browser
does not count what nobody can see as drawn, so the page would never report its first paint.

## The page's half

The daemon writes `web/src/preview-agent/boot.ts` into every page as its first script:
4 KB that lead addresses of the computer back to it and tell Pulse where the page is.
Once Pulse wants to comment, that loads `agent.ts`, which turns a tap into an element,
keeps the pins on their elements through scrolls, hot reloads and full reloads, and
remembers nothing. Until it says that it has the fingers, the page gets none: one meant for a
comment would press a button. `web/build/preview-agent.ts` builds them, and `protocol.ts` has what the
two sides say to each other.

**The page is not trusted.** Any script in it can say what the agent says. So
`web/src/app/review/page-channel.ts` listens to one frame and one origin, takes each
message apart field by field with a limit on every text, and Pulse shows all of it as
text. The worst a page can do is describe itself wrongly in a comment that a person reads
and sends. It cannot send one, open another address in Pulse or reach the app's controls.
An Android app that is too old to keep its controls from a page (`givesPagesItsControls` in
`web/src/platform/native-shell.ts`) is asked to be updated, and gets no page to show.

## What a comment holds

`web/src/app/review/use-page-comments.ts` puts comments into the draft of the chat, like those on
[pictures and files](web-client.md#commenting-on-a-result): they wait there, survive a reload
and go as one message. Sent from the preview they go alone, and whatever else is in the draft never
leaves it. Each says where it is in words that stand alone:

> Comment 1 on the page `http://localhost:5173/`, at the button “Add a bag”
> (`[data-testid="add-bag"]`, component Hero, `components/Hero.tsx:16`), 117 × 44 px at x 40, y 295
> of the 390 × 792 px viewport, marked 1 in the attached picture

- **The selector** is the shortest that finds the element again and nothing else: a test id, an
  id, a name or a label before places in the tree (`describe.ts`).
- **The component and line** come from what a development build says about itself: React's fibers,
  Vue's, Svelte's and Astro's marks (`source.ts`). Vite's source maps and the ones that Next.js
  gives out lead back to the line, also for a server component. What is not known is left out.
- **The picture** is the part of the page around the element, with the mark on it.

**Two ways to a picture.** No browser gives a page the pixels of its screen by itself: screen capture asks
the person to choose a screen every time, and Android's browsers do not have it. So in a browser the previewed page draws
itself from its elements and styles (`draw.ts`, loaded when needed), which misses images from elsewhere
that forbid it. Pulse's Android app photographs the screen instead (`captureScreen` in
`web/src/platform/native-shell.ts`), with everything on it, WebGL and video included. Android makes the file on
a thread of its own, and the page asks for it until it is there.

**Before and after.** The view that a comment was made on is kept until the next round of comments, also
when the preview is closed. Once omp is done, **Compare** takes the same views again, as wide as they were, and opens them in the
comparison viewer. Only in memory, and six at most.

## HTML files

A report that an agent wrote has no server. `POST /api/preview/file {session, path}` grants its folder under
`/p/{token}/` on Pulse's own address (`src/server/http/preview/folder.rs`), with `Content-Security-Policy:
sandbox` on every answer. The page is without an origin wherever it is opened and can read nothing of
Pulse's. It may read the scripts, styles, fonts and pictures in its folder, or a page that was built with
Vite would not start, but no data and no other page. It opens behind any proxy.

A file in the project folder is granted with that folder as its root, so `../assets/app.css` still loads. One
outside it opens only when the chat names it, with its own folder as the root. Hidden names, symlinks out of
the root and, for the filesystem root and the home folder, data files are refused.

## Limits

- **One HTTPS host and port cannot hold both.** A quick tunnel or a proxy that passes one port on gives a
  browser one origin, and the page could then read Pulse's storage. Pulse says so and names the setting
  instead of showing the page with less protection. HTML files still open.
- **Sign-in somewhere else** that returns to `http://localhost:5173/callback` ends on the phone's own
  localhost. The provider only accepts addresses that it was given.
- **Camera, microphone and location** are not offered to a previewed page, which has Pulse's name on the
  screen around it. **Open in browser** shows the page under its own.
- **A page's own content policy does not apply** in a preview, so a page that it would break on the computer
  can work on the phone.
- **Another dev server starts with an empty browser**: storage knows the origin, and that is one for all.
  Opening a second one clears what the first had kept: with `Clear-Site-Data`, or on a plain address at
  home, where browsers do not act on that, with a page of Pulse's own in between. Cookies stay apart.
- **Back in the Android app** leaves the preview; it does not go back in the page.

## Checks

`e2e/browser/verify-live-preview.mjs` runs a React app on its real Vite server: assets, routes, hot reload
without a reload of the page, event streams, uploads, cookies, a second server, a stranger, and a server that
stops and comes back. `e2e/browser/verify-page-comments.mjs` comments on it with real touches, reads the
message from omp's session file and compares before and after. `e2e/android/verify-page-studio.mjs` does the
same in the installed app, and `e2e/android/verify-preview-frame.mjs` checks that the app's controls stay out of
a page's reach.
