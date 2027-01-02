/**
 * The first script of every previewed page, run before the page's own. It makes
 * the page work as it does on the computer: `http://localhost:3001` leads to the
 * computer and not to the phone, and cookies read the way the page wrote them.
 * It also tells Pulse where the page is, and fetches the agent when asked to.
 *
 * The daemon writes it into the page as text, so it stays small and stands alone
 * (`build/preview-agent.ts` makes one file of it).
 */

import type { About, Link, PageSays, PulseSays } from "./protocol";

const about: About = self.__pulse__!;
delete self.__pulse__;
// Gone before the page looks at itself: React 18 throws away a page whose head
// holds a script that it did not write.
document.currentScript?.remove();

/** A frame inside the preview can read its parent; the preview's own parent is Pulse, on another origin. */
function isInside(): boolean {
  try {
    return Boolean(parent.document);
  } catch {
    return false;
  }
}

const speaks = parent !== self && !isInside();
/** A page that has drawn nothing this long after it loaded is shown as it is. */
const EMPTY_MS = 300;
const say = (message: PageSays, transfer?: Transferable[]) => parent.postMessage(message, about.app, transfer);
const path = () => location.pathname + location.search + location.hash;

// ── Addresses of the computer ───────────────────────────────────────────────

const LOOPBACK = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])$/;
const pagePort = about.page && new URL(about.page).port;

/**
 * Where an address leads in the preview: the page's own server answers at the
 * root, every other port of the computer under a path of its own. Null for one
 * that is not about the computer.
 */
function onComputer(address: string): URL | null {
  if (!pagePort || !URL.canParse(address, location.href)) return null;
  const url = new URL(address, location.href);
  const socket = url.protocol.startsWith("ws");
  if (!/^(http|ws)s?:$/.test(url.protocol) || Number(url.port) < 1024 || url.host === location.host) return null;
  // `${location.hostname}:3001` means the computer just as well.
  if (!LOOPBACK.test(url.hostname) && url.hostname !== location.hostname) return null;
  const moved = new URL(location.origin);
  if (socket) moved.protocol = location.protocol.replace("http", "ws");
  moved.pathname = url.port === pagePort ? url.pathname : `/__pulse__/port/${url.port}${url.pathname}`;
  moved.search = url.search;
  moved.hash = url.hash;
  return moved;
}

const led = (address: string | URL) => onComputer(String(address)) ?? address;

if (pagePort) {
  const request = self.fetch;
  self.fetch = async (input, init) => {
    const to = onComputer(input instanceof Request ? input.url : String(input));
    if (!to) return request(input, init);
    const answer = await request(input instanceof Request ? new Request(to, input) : to, init);
    // What a browser at the desk would have refused to hand over (`beside.rs`).
    if (answer.headers.has("x-pulse-refused")) {
      console.error(await answer.text());
      throw new TypeError("Failed to fetch");
    }
    return answer;
  };
  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
    return Reflect.apply(open, this, [method, led(url), ...rest]);
  };
  const beacon = navigator.sendBeacon?.bind(navigator);
  if (beacon) navigator.sendBeacon = (url, data) => beacon(led(url), data);
  // Subclasses, so that `instanceof` and the constants hold.
  self.WebSocket = class WebSocket extends self.WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) { super(led(url), protocols); }
  };
  self.EventSource = class EventSource extends self.EventSource {
    constructor(url: string | URL, init?: EventSourceInit) { super(led(url), init); }
  };
  // A picture or a stylesheet with such an address fails first: the phone has
  // no server there. An `error` does not bubble, so it is caught on its way in.
  addEventListener("error", ({ target }) => {
    if (!(target instanceof Element)) return;
    const name = target.hasAttribute("src") ? "src" : "href";
    const to = onComputer(target.getAttribute(name) ?? "");
    if (to) target.setAttribute(name, to.href);
  }, true);
}

// ── Cookies ─────────────────────────────────────────────────────────────────

// A cookie belongs to a host and not to a port, and this host is shared. The
// daemon keeps a dev server's cookies apart by a name in front (`cookies.rs`).
const jar = about.asked ? Object.getOwnPropertyDescriptor(Document.prototype, "cookie") : undefined;
if (jar) {
  const ours = `pulse.${about.asked}.`;
  const secure = location.protocol === "https:";
  Object.defineProperty(Document.prototype, "cookie", {
    configurable: true,
    enumerable: true,
    get(this: Document) {
      const all: string = jar.get?.call(this) ?? "";
      return all.split("; ").filter((cookie) => cookie.startsWith(ours)).map((cookie) => cookie.slice(ours.length)).join("; ");
    },
    set(this: Document, cookie: string) {
      const [pair = "", ...attributes] = String(cookie).split(";");
      const kept = attributes.filter((attribute) => {
        const name = attribute.split("=")[0]!.trim().toLowerCase();
        return name !== "domain" && (secure || (name !== "secure" && name !== "samesite"));
      });
      jar.set?.call(this, [ours + pair.trim(), ...kept].join(";"));
    },
  });
  // It would show the names as they are. Most browsers do not have it either.
  Object.defineProperty(self, "cookieStore", { configurable: true, value: undefined });
}

// ── Pulse ───────────────────────────────────────────────────────────────────

if (speaks) {
  const link: Link = { about, path, say, waiting: [], hear: null };
  let loading = false;
  addEventListener("message", (event: MessageEvent<PulseSays>) => {
    if (event.source !== parent || event.origin !== about.app || !event.data?.pulse) return;
    // Not for the page, which may take any message for one of its own.
    event.stopImmediatePropagation();
    if (link.hear) return link.hear(event.data);
    link.waiting.push(event.data);
    if (loading) return;
    loading = true;
    const script = document.createElement("script");
    script.src = about.agent;
    script.pulse = link;
    script.onload = () => script.remove();
    // The next word from Pulse tries again.
    script.onerror = () => {
      script.remove();
      loading = false;
      link.waiting = [];
      say({ pulse: "unable" });
    };
    (document.head ?? document.documentElement).append(script);
  }, true);

  say({ pulse: "hello", path: path(), page: about.page });
  let last = path();
  const tell = () => {
    if (path() === last) return;
    last = path();
    say({ pulse: "route", path: last });
  };
  for (const name of ["pushState", "replaceState"] as const) {
    const change = history[name];
    history[name] = function(this: History, ...to: Parameters<typeof change>) {
      change.apply(this, to);
      tell();
    };
  }
  addEventListener("popstate", tell);
  addEventListener("hashchange", tell);

  let painted = false;
  const show = () => {
    if (!painted) say({ pulse: "painted" });
    painted = true;
  };
  if (PerformanceObserver.supportedEntryTypes.includes("paint")) {
    new PerformanceObserver((entries) => {
      if (entries.getEntriesByName("first-contentful-paint").length) show();
    }).observe({ type: "paint", buffered: true });
  }
  // Not at once: an app's scripts have only just run by then, and it draws in a task of its own.
  addEventListener("load", () => setTimeout(show, EMPTY_MS));

  // After the page's own handlers: a router that takes a click has prevented it.
  addEventListener("click", (event) => {
    const anchor = event.composedPath().find((node) => node instanceof HTMLAnchorElement);
    if (event.defaultPrevented || !anchor?.href || anchor.hasAttribute("download")) return;
    const to = onComputer(anchor.href);
    if (to && !to.pathname.startsWith("/__pulse__/")) {
      anchor.href = to.href;
    } else if (/^https?:$/.test(anchor.protocol) && (anchor.origin !== location.origin || anchor.target === "_blank")) {
      event.preventDefault();
      say({ pulse: "open", url: anchor.href });
    }
  });
}
