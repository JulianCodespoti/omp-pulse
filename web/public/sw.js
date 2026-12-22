"use strict";

// omp-pulse service worker — Vite pins the shell and its complete asset set.
// PWA shell cacher, Web Push receiver, notification router.

const SHELL_HASH = "__OMP_PULSE_SHELL_HASH__";
const RELEASE_ASSETS = /*__OMP_PULSE_RELEASE_ASSETS__*/ [];
const CACHE_NAME = "omp-pulse-release-" + SHELL_HASH;
const STATE_CACHE = "omp-pulse-release-state";

const BASE = new URL("./", self.registration.scope).pathname;
const STATE_URL = BASE + "__worker_release_state__";
const SHELL_URLS = [
  BASE + "manifest.webmanifest",
  BASE + "icon-192.png",
  BASE + "badge-96.png",
  BASE + "icon.svg",
];
const PRECACHE_CONCURRENCY = 4;

async function releaseState() {
  const cache = await caches.open(STATE_CACHE);
  const response = await cache.match(STATE_URL);
  return response ? response.json() : {};
}

async function installRelease() {
  // The source worker is intentionally not installable: dev uses Vite/HMR.
  if (!/^[a-f0-9]{64}$/.test(SHELL_HASH) || RELEASE_ASSETS.length === 0) {
    throw new Error("service worker has no built release");
  }
  const cache = await caches.open(CACHE_NAME);
  // A same-release reinstall must never delete or mutate its usable cache.
  if (await cache.match(BASE)) return;
  try {
    const options = { cache: "reload", credentials: "omit", redirect: "error" };
    const shell = await fetch(BASE, options);
    if (!shell.ok) throw new Error("shell fetch failed");
    const digest = await crypto.subtle.digest("SHA-256", await shell.clone().arrayBuffer());
    const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    // A deploy racing installation can serve another release's HTML.
    if (hash !== SHELL_HASH) throw new Error("shell release changed");
    const urls = [...SHELL_URLS, ...RELEASE_ASSETS.map((asset) => BASE + asset)];
    let next = 0;
    let failure = null;
    // Bound memory/network pressure on phones, and drain in-flight writes
    // before deleting a failed staging cache.
    await Promise.all(Array.from({ length: PRECACHE_CONCURRENCY }, async () => {
      while (!failure && next < urls.length) {
        const url = urls[next++];
        try {
          const response = await fetch(url, options);
          if (!response.ok || response.headers.get("content-type")?.includes("text/html")) {
            throw new Error("release asset fetch failed");
          }
          await cache.put(url, response);
        } catch (error) {
          failure = error;
        }
      }
    }));
    if (failure) throw failure;
    // INVARIANT: the canonical shell is the commit marker, written LAST.
    // No navigation or previous-release lookup can use a partial release.
    await cache.put(BASE, shell);
  } catch (error) {
    await caches.delete(CACHE_NAME);
    throw error;
  }
}

self.addEventListener("install", (event) => {
  // Never skipWaiting here: the existing explicit apply-update flow owns it.
  event.waitUntil(installRelease());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const state = await releaseState();
    const keys = await caches.keys();
    // First upgrade: keep the latest legacy cache for already-open pages'
    // chunks, but never use its mutable HTML for navigation.
    const legacy = keys.filter((key) => key.startsWith("omp-pulse-") &&
      key !== STATE_CACHE && key !== CACHE_NAME && !key.startsWith("omp-pulse-release-")).at(-1);
    const previous = state.current === CACHE_NAME ? state.previous : (state.current || legacy);
    const cache = await caches.open(STATE_CACHE);
    await cache.put(STATE_URL, new Response(JSON.stringify({ current: CACHE_NAME, previous })));
    // Keep exactly the previous activated release for already-open pages.
    // Failed/superseded installs and older legacy caches are discarded.
    await Promise.all(keys
      .filter((key) => key.startsWith("omp-pulse-") &&
        key !== STATE_CACHE && key !== CACHE_NAME && key !== previous)
      .map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  const path = url.pathname;
  if (!path.startsWith(BASE) || path.startsWith("/api/") || path.startsWith("/ws")) return;

  if (request.mode === "navigate") {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const shell = await cache.match(BASE);
      if (shell) {
        // Pin navigation to the activated release. Previously a response arriving
        // after the 1.5 s deadline replaced old HTML without fetching its new
        // chunks, making the next offline launch unusable. Only a fully installed,
        // explicitly activated worker may promote a different shell now.
        return shell;
      }
      // If the active release's cache was evicted by Android storage pressure or
      // cleared during an APK upgrade reset, throwing here bricks every future
      // WebView load with net::ERR_FAILED (the upside-down Android error page,
      // which has no navigator.serviceWorker to recover). Fall back to the
      // network without mutating CACHE_NAME (preserving the atomic-commit
      // invariant), and if offline fall back to a committed previous release.
      const state = await releaseState();
      try {
        return await fetch(request);
      } catch (networkError) {
        if (state.previous && state.previous !== CACHE_NAME && state.previous.startsWith("omp-pulse-release-")) {
          const previous = await caches.open(state.previous);
          const fallback = await previous.match(BASE);
          if (fallback) return fallback;
        }
        throw networkError;
      }
    })());
    return;
  }

  if (path.startsWith(BASE + "assets/") || path.startsWith(BASE + "providers/")) {
    const response = (async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(request);
      if (cached) return cached;
      const state = await releaseState();
      if (state.previous && state.previous !== CACHE_NAME) {
        const previous = await caches.open(state.previous);
        if (await previous.match(BASE)) {
          const retained = await previous.match(request);
          if (retained) return retained;
        }
      }
      const fetched = await fetch(request);
      // Only stable public provider logos are runtime-cached. Build assets
      // belong exclusively to their install-time release, never a late deploy.
      if (fetched.ok && path.startsWith(BASE + "providers/")) {
        await cache.put(request, fetched.clone());
      }
      return fetched;
    })();
    event.respondWith(response);
    event.waitUntil(response.then(() => undefined, () => undefined));
    return;
  }

  if (SHELL_URLS.includes(path)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(path);
      return cached || fetch(request);
    })());
  }
});

// Kind strings are a contract with the daemon (src/server/push/alerts.rs).
const KIND_AGENT_END = "agent_end";
const AUTO_CLOSE_MS = 4000;

// Notification inbox contract (src/server/push). A capable worker is told, by a
// silent {type:"notification_state"} push, that a notification was read or
// dismissed on some device. The worker never holds a credential and never calls
// the daemon: it only closes what it showed and remembers ids so a delayed push
// cannot bring a cleared notification back. The open page owns every request.
const INBOX_VERSION = 1;
const NOTIFICATION_STATE = "notification_state";
const NOTIFY_STATE_URL = BASE + "__worker_notification_state__";
const LEDGER_LIMIT = 128;
const QUIET_TAG = "omp-pulse-quiet";

// Ids this worker has shown (delivered) or been told are cleared. Ids only, no
// content, bounded, and in the release-state cache so activation keeps it.
let ledgerQueue = Promise.resolve();
function withLedger(update) {
  const run = ledgerQueue.then(async () => {
    const cache = await caches.open(STATE_CACHE);
    const stored = await cache.match(NOTIFY_STATE_URL);
    let ledger = {};
    try {
      ledger = stored ? await stored.json() : {};
    } catch (_err) {
      ledger = {};
    }
    const ids = (value) => (Array.isArray(value) ? value.filter((id) => typeof id === "string") : []);
    ledger = { cleared: ids(ledger.cleared), delivered: ids(ledger.delivered) };
    const result = update(ledger);
    ledger.cleared = ledger.cleared.slice(-LEDGER_LIMIT);
    ledger.delivered = ledger.delivered.slice(-LEDGER_LIMIT);
    await cache.put(NOTIFY_STATE_URL, new Response(JSON.stringify(ledger)));
    return result;
  });
  ledgerQueue = run.then(() => undefined, () => undefined);
  return run;
}

// True when a visible window of this app is showing exactly this conversation
// (App.tsx writes `#s=<encoded path>` and keeps it on the open chat).
async function conversationIsVisible(sessionPath) {
  const target = "#s=" + encodeURIComponent(sessionPath);
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  return windows.some((client) => {
    if (client.visibilityState !== "visible") return false;
    const hash = new URL(client.url).hash;
    return hash === target || hash.startsWith(target + "&");
  });
}

// Tell open pages the inbox changed so one without a live socket reads it again.
async function tellPages(notificationId) {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (const client of windows) client.postMessage({ type: "omp-inbox-changed", notificationId: notificationId });
}

// A push must end in a visible notification unless a page of this app is in
// front, or the browser posts its own "updated in the background" one. A
// push that has nothing to show (a clear, a duplicate, a cleared late arrival)
// shows a silent placeholder and withdraws it at once: no sound, no vibration.
async function stayQuiet() {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  if (windows.some((client) => client.visibilityState === "visible")) return;
  await self.registration.showNotification("omp", { tag: QUIET_TAG, silent: true, icon: BASE + "icon-192.png", badge: BASE + "badge-96.png" });
  for (const notification of await self.registration.getNotifications({ tag: QUIET_TAG })) notification.close();
}

async function closeShown(notificationId) {
  for (const notification of await self.registration.getNotifications()) {
    if (notification.data && notification.data.notificationId === notificationId) notification.close();
  }
}

async function applyNotificationState(payload) {
  const id = typeof payload.notificationId === "string" && payload.notificationId ? payload.notificationId : null;
  if (id && (payload.read === true || payload.dismissed === true)) {
    await withLedger((ledger) => {
      if (!ledger.cleared.includes(id)) ledger.cleared.push(id);
    });
    await closeShown(id);
  }
  if (id) await tellPages(id);
  await stayQuiet();
}

function textOr(value, fallback) {
  return typeof value === "string" && value ? value : fallback;
}

self.addEventListener("push", (event) => {
  event.waitUntil(
    (async () => {
      let payload = {};
      try {
        if (event.data) {
          payload = event.data.json();
        }
      } catch (_err) {
        // Malformed payload — fall back to defaults.
      }
      if (!payload || typeof payload !== "object") {
        payload = {};
      }
      // A typed push is not an alert. State is applied; a type this worker does
      // not know (a newer daemon) is ignored rather than shown as "Agent finished".
      if (payload.type === NOTIFICATION_STATE) return applyNotificationState(payload);
      if (typeof payload.type === "string") return stayQuiet();
      const title = textOr(payload.title, "omp");
      const body = textOr(payload.body, "Agent finished");
      const tag = textOr(payload.tag, "omp-pulse");
      const sessionPath = textOr(payload.sessionPath, null);
      const notificationId = textOr(payload.notificationId, null);
      const reqId =
        typeof payload.reqId === "number" && Number.isFinite(payload.reqId)
          ? payload.reqId
          : typeof payload.reqId === "string" && payload.reqId
            ? payload.reqId
            : null;
      const data = {};
      if (sessionPath) data.sessionPath = sessionPath;
      if (reqId !== null) data.reqId = reqId;
      if (typeof payload.kind === "string" && payload.kind) data.kind = payload.kind;
      // ensure sessionPath/reqId are present at top-level per contract.
      if (payload && typeof payload === "object") {
        for (const k of Object.keys(payload)) {
          if (!(k in data)) data[k] = payload[k];
        }
      }
      const options = {
        body: body,
        tag: tag,
        icon: BASE + "icon-192.png",
        // Android draws the badge as a mask: the full-colour icon became a
        // white square, so it gets its own white-on-transparent silhouette.
        badge: BASE + "badge-96.png",
        data: data,
      };
      // A later alert of the same kind from the same conversation shares the
      // earlier one's tag; without renotify it replaces that one silently. Only
      // questions used to say so, and a second finished turn made no sound
      // while the first one's notification was still up.
      if (payload.tag) options.renotify = true;
      if (notificationId) {
        // A delayed push can arrive after the notification was read or
        // dismissed elsewhere, and a provider may deliver one twice. Neither
        // may alert again. The ledger holds ids this worker showed or was told
        // were cleared; it works with no credential and no network.
        const alreadyClear = payload.read === true || payload.dismissed === true;
        const outcome = await withLedger((ledger) => {
          if (alreadyClear || ledger.cleared.includes(notificationId)) return "cleared";
          if (ledger.delivered.includes(notificationId)) return "duplicate";
          ledger.delivered.push(notificationId);
          return "new";
        });
        if (outcome === "cleared") {
          await tellPages(notificationId);
          return stayQuiet();
        }
        if (outcome === "duplicate") {
          const shown = (await self.registration.getNotifications({ tag: tag })).some(
            (notification) => notification.data && notification.data.notificationId === notificationId,
          );
          if (!shown) return stayQuiet();
          // Still on screen: refresh it in place without sound.
          options.silent = true;
          options.renotify = false;
          return self.registration.showNotification(title, options);
        }
      }
      await self.registration.showNotification(title, options);
      if (notificationId) await tellPages(notificationId);
      // The daemon notifies every finished turn even while the app is open
      // (it must, or the buzz is unreliable), so the entry for the
      // conversation the user is looking at is withdrawn after a moment
      // instead of lingering in the shade. A question is never withdrawn.
      if (payload.kind === KIND_AGENT_END && sessionPath && (await conversationIsVisible(sessionPath))) {
        await new Promise((resolve) => setTimeout(resolve, AUTO_CLOSE_MS));
        const shown = await self.registration.getNotifications({ tag: tag });
        for (const notification of shown) notification.close();
      }
    })().catch(() => {})
  );
});

self.addEventListener("notificationclick", (event) => {
  event.waitUntil(
    (async () => {
      event.notification.close();
      const data = event.notification.data;
      const sessionPath =
        data && typeof data.sessionPath === "string" && data.sessionPath
          ? data.sessionPath
          : null;
      const reqId =
        data && data.reqId != null ? data.reqId : null;
      // The tap names exactly this notification; the page marks only it read.
      const notificationId =
        data && typeof data.notificationId === "string" && data.notificationId
          ? data.notificationId
          : null;
      const windows = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      for (const client of windows) {
        if ("focus" in client) {
          client.focus();
          if (sessionPath) {
            const msg = { type: "omp-open", sessionPath: sessionPath };
            if (reqId !== null) msg.reqId = reqId;
            if (notificationId !== null) msg.notificationId = notificationId;
            if (data && typeof data.kind === "string" && data.kind) msg.kind = data.kind;
            client.postMessage(msg);
          }
          return;
        }
      }
      let url = BASE;
      if (sessionPath) {
        url = BASE + "#s=" + encodeURIComponent(sessionPath);
        if (reqId !== null) url += "&q=" + encodeURIComponent(String(reqId));
        if (data && typeof data.kind === "string" && data.kind) url += "&k=" + encodeURIComponent(data.kind);
        if (notificationId !== null) url += "&n=" + encodeURIComponent(notificationId);
      }
      return self.clients.openWindow(url);
    })().catch(() => {})
  );
});
self.addEventListener("message", (event) => {
  try {
    const data = event.data;
    if (data && typeof data.type === "string" && data.type === "SKIP_WAITING") {
      self.skipWaiting();
      return;
    }
    if (data && typeof data.type === "string" && data.type === "ping") {
      event.source.postMessage({ type: "pong" });
      return;
    }
    // Pages ask the ACTIVE worker, never a waiting one, before telling the
    // daemon this device can take silent state pushes.
    if (data && data.type === "inbox-capability" && event.ports && event.ports[0]) {
      event.ports[0].postMessage({ inboxVersion: INBOX_VERSION });
    }
  } catch (_err) {
    // Ignore — never throw out of a handler.
  }
});
