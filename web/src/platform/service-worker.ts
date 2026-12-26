import { inboxOrdinal, type InboxSnapshot } from "../domain/notification-inbox";
import { readPairingToken } from "./browser-storage";

let workerRegistration: Promise<ServiceWorkerRegistration | null> | null = null;

export type OpenMessage = {
  sessionPath: string;
  reqId?: number | string;
  kind?: string;
  /** The exact notification the user tapped, when the worker knew it. */
  notificationId?: string;
};
export type OpenHandler = (msg: OpenMessage) => void;

const openHandlers = new Set<OpenHandler>();
const inboxHandlers = new Set<() => void>();
const pendingOpenMessages: OpenMessage[] = [];

function dispatchOpen(msg: OpenMessage): void {
  if (openHandlers.size === 0) {
    // A warm notification can arrive while register() is still awaiting the
    // service-worker handshake. Queue it so the first App listener cannot
    // miss the conversation tap.
    pendingOpenMessages.push(msg);
    return;
  }
  for (const h of openHandlers) {
    try {
      h(msg);
    } catch {
      // handler threw — ignore
    }
  }
}

export function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  // A tap on Update can race the registration started by App. Returning null
  // then told the caller to reload while the old worker still owned the page.
  return workerRegistration ??= startRegistration().then((registration) => {
    if (!registration) workerRegistration = null;
    return registration;
  });
}

async function startRegistration(): Promise<ServiceWorkerRegistration | null> {
  // Skip in dev — Vite's HMR and the dev server already handle reloads.
  const rawMeta: unknown = import.meta;
  if (rawMeta !== null && typeof rawMeta === "object" && "env" in rawMeta) {
    const envCandidate: unknown = rawMeta.env;
    if (
      envCandidate !== null &&
      typeof envCandidate === "object" &&
      "DEV" in envCandidate
    ) {
      const devVal: unknown = envCandidate.DEV;
      if (devVal === true) return null;
    }
  }
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator))
    return null;
  if (
    !(typeof window !== "undefined" && window.isSecureContext) &&
    window.location.hostname !== "localhost"
  )
    return null;

  try {
    // The app is served under a base path (`/app/` on the daemon), so a
    // hard-coded `/sw.js` registers at the wrong origin root and the PWA never
    // gets a controller. BASE_URL is `/` for a root deploy and `/app/` here.
    const base = import.meta.env.BASE_URL || "/";
    const reg = await navigator.serviceWorker.register(`${base}sw.js`, {
      scope: base,
    });

    // An unpaired page has no draft, turn or image to protect, and no Settings
    // to reach the update button from. It used to stay on its pinned release
    // forever: the phone kept a computer's old pairing page (no way back, a
    // flow the updated computer no longer matched) across every relaunch.
    let applying = false;
    const applyIfUnpaired = () => {
      if (applying || readPairingToken() || !(reg.waiting ?? reg.installing)) return;
      applying = true;
      applyClientUpdate().then(
        () => window.location.reload(),
        () => {
          applying = false;
        },
      );
    };

    // Update flow: call registration.update() when the app becomes visible.
    const maybeUpdate = () => {
      if (document.visibilityState === "hidden") return;
      reg.update().then(applyIfUnpaired, () => {});
    };

    // 1 s after load — catch a newly deployed sw.js without waiting for user interaction.
    window.setTimeout(() => {
      reg.update().then(applyIfUnpaired, () => {});
    }, 1000);

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) maybeUpdate();
    });
    window.addEventListener("focus", maybeUpdate);
    window.addEventListener("pageshow", maybeUpdate);
    window.addEventListener("online", maybeUpdate);

    // A newly installed worker remains waiting until the app explicitly asks
    // to apply it. Never reload from controllerchange: that used to interrupt
    // an active turn and discard a draft/image before the user could save it.

    // Listen for omp-open postMessage from the SW (notification tap warm start).
    navigator.serviceWorker.addEventListener(
      "message",
      (event: MessageEvent) => {
        const data = event.data as unknown;
        if (data !== null && typeof data === "object" && (data as Record<string, unknown>).type === "omp-inbox-changed") {
          // The worker showed, cleared or ignored a notification: read the inbox again.
          for (const handler of inboxHandlers) handler();
          return;
        }
        if (
          data === null ||
          typeof data !== "object" ||
          !("type" in (data as Record<string, unknown>)) ||
          (data as Record<string, unknown>).type !== "omp-open"
        ) {
          return;
        }
        const rec = data as Record<string, unknown>;
        const sessionPath =
          typeof rec.sessionPath === "string" ? rec.sessionPath : "";
        if (!sessionPath) return;
        const msg: OpenMessage = { sessionPath };
        if (rec.reqId != null) msg.reqId = rec.reqId as number | string;
        if (typeof rec.kind === "string" && rec.kind) msg.kind = rec.kind;
        if (typeof rec.notificationId === "string" && rec.notificationId) msg.notificationId = rec.notificationId;
        dispatchOpen(msg);
      },
    );

    return reg;
  } catch {
    return null;
  }
}

/** The worker says the inbox may have changed (a push arrived or was cleared). */
export function onInboxMessage(handler: () => void): () => void {
  inboxHandlers.add(handler);
  return () => {
    inboxHandlers.delete(handler);
  };
}

/** What the worker calls its note for a push with nothing to tell (`QUIET_TAG` in public/sw.js). */
const QUIET_TAG = "omp-pulse-quiet";

/**
 * Take down what this browser still shows of notifications that are settled:
 * read, answered or dismissed anywhere, or forgotten since. The worker is told
 * while the app is closed, but not of everything on an iPhone (`takes` in
 * src/server/push.rs), nor on a phone that was away for too long. Its own notes
 * go too: a browser may stop it before it has closed them.
 */
export async function closeSettledNotifications(inbox: InboxSnapshot): Promise<void> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  // A page in the background would take a note down before the browser has looked
  // for one (`showNote`). It is asked again when it comes to the front.
  if (typeof document !== "undefined" && document.hidden) return;
  const registration = await navigator.serviceWorker.getRegistration();
  const waiting = new Set(inbox.notifications.filter((item) => !item.read && !item.dismissed).map((item) => item.notificationId));
  const asOf = Number(inbox.cursor.slice(inbox.cursor.lastIndexOf(".") + 1));
  for (const shown of (await registration?.getNotifications()) ?? []) {
    if (shown.tag === QUIET_TAG) {
      shown.close();
      continue;
    }
    const { daemonId, notificationId } = (shown.data ?? {}) as { daemonId?: unknown; notificationId?: unknown };
    if (daemonId !== inbox.daemonId || typeof notificationId !== "string" || waiting.has(notificationId)) continue;
    // One that has come since is not in this snapshot yet.
    if (inboxOrdinal(notificationId) <= asOf) shown.close();
  }
}

/** The silent-state version the ACTIVE worker speaks, 0 for a worker that predates it or does not answer. */
export async function activeWorkerInboxVersion(timeoutMs = 1500): Promise<number> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return 0;
  // `active` of the registration, not `controller` and never `waiting`: a
  // downloaded update that has not taken over cannot yet close a notification.
  const registration = await navigator.serviceWorker.getRegistration();
  const worker = registration?.active;
  if (!worker) return 0;
  const version = (await askWorker(worker, "inbox-capability", timeoutMs))?.inboxVersion;
  // Passed on as it is: only the worker and the daemon know what it means,
  // and this page can be older or newer than its worker.
  return typeof version === "number" && version >= 1 ? version : 0;
}

function askWorker(worker: ServiceWorker, type: "inbox-capability" | "client-release", timeoutMs = 1500): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const finish = (data: Record<string, unknown> | null) => {
      window.clearTimeout(timer);
      channel.port1.close();
      resolve(data);
    };
    const timer = window.setTimeout(() => finish(null), timeoutMs);
    channel.port1.onmessage = (event: MessageEvent) => finish(event.data);
    try {
      worker.postMessage({ type }, [channel.port2]);
    } catch {
      // A newer worker can replace this one before the question gets to it.
      finish(null);
    }
  });
}

/**
 * An APK can change while its computer still serves this exact client.
 * Keep it only if the running JS, active worker and live release agree.
 * A worker whose shell Android evicted can also load from the network,
 * but needs reinstalling before the next offline launch.
 */
export async function isCurrentClient(registration: ServiceWorkerRegistration, loaded: string): Promise<boolean> {
  const worker = registration.active;
  if (!worker || worker !== navigator.serviceWorker.controller || !/^[a-f0-9]{20}$/.test(loaded)) return false;
  try {
    // release-id is public and, unlike navigation, never served from the
    // worker's cache. Don't hold a pending deep link for a network timeout.
    const [info, served] = await Promise.all([
      askWorker(worker, "client-release"),
      fetch(new URL("release-id", registration.scope), {
        cache: "no-store", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(1500),
      }).then((res) => res.ok ? res.text() : ""),
    ]);
    if (served.trim() !== loaded || info?.releaseId !== loaded || typeof info.cacheName !== "string") return false;
    // installRelease writes the shell last as its commit marker.
    const shell = await caches.match(registration.scope, { cacheName: info.cacheName });
    return shell?.ok === true && worker === navigator.serviceWorker.controller && worker.state === "activated"
      && !registration.waiting && !registration.installing;
  } catch {
    return false;
  }
}

export function onOpenMessage(handler: OpenHandler): () => void {
  openHandlers.add(handler);
  // Drain a tap that arrived before App finished registering its listener.
  while (pendingOpenMessages.length > 0) {
    const msg = pendingOpenMessages.shift();
    if (msg === undefined) break;
    try {
      handler(msg);
    } catch {
      // handler threw — ignore
    }
  }
  return () => {
    openHandlers.delete(handler);
  };
}

async function findUpdate(expectedRelease: string | null): Promise<ServiceWorker | null> {
  const registration = await registerServiceWorker();
  if (!registration) return null;
  // An unpaired page calls us just after update() found the worker. A paired
  // page can have an older one waiting when a new release is announced.
  const candidate = registration.installing ?? registration.waiting;
  if (candidate && (!expectedRelease || (await askWorker(candidate, "client-release"))?.releaseId === expectedRelease)) {
    return candidate;
  }
  await registration.update();
  return registration.installing ?? registration.waiting;
}

/**
 * Explicitly activate the waiting worker. Registration itself never activates
 * a new worker, and this function intentionally does not reload the page:
 * callers choose a safe moment after persisting drafts and pending images.
 */
export function applyClientUpdate(expectedRelease: string | null = null): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let worker: ServiceWorker | null = null;
    let finished = false;
    let activationRequested = false;
    const finish = (error?: unknown) => {
      finished = true;
      window.clearTimeout(timer);
      worker?.removeEventListener("statechange", observe);
      if (error) reject(error);
      else resolve();
    };
    const observe = () => {
      if (finished || !worker) return;
      if (worker.state === "activated") {
        finish();
      } else if (worker.state === "redundant") {
        finish(
          new Error(
            "The app update could not be installed. Your current page was kept.",
          ),
        );
      } else if (worker.state === "installed" && !activationRequested) {
        activationRequested = true;
        worker.postMessage({ type: "SKIP_WAITING" });
      }
    };
    const timer = window.setTimeout(
      () =>
        finish(
          new Error("The app update timed out. Your current page was kept."),
        ),
      10_000,
    );
    // A network check can itself take 30 s. Its result must not take over
    // the page after we have given up and the reader has gone back to work.
    findUpdate(expectedRelease).then((next) => {
      if (finished) return;
      if (!next) return finish();
      worker = next;
      worker.addEventListener("statechange", observe);
      observe();
    }).catch(finish);
  });
}

/**
 * Compare the current app release id against the daemon's release id.
 * Returns true when the daemon reports a different release — the app is stale.
 */
export async function checkAppVersion(
  currentReleaseId: string,
): Promise<boolean> {
  if (!currentReleaseId) return false;
  try {
    const token = readPairingToken();
    const headers: Record<string, string> = {};
    if (token) headers["Authorization"] = `Bearer ${token}`;
    const res = await fetch("/api/version", { headers });
    if (!res.ok) return false;
    const body: unknown = await res.json().catch(() => null);
    if (body === null || typeof body !== "object") return false;
    const record = body as Record<string, unknown>;
    const remoteId =
      typeof record.releaseId === "string"
        ? record.releaseId
        : typeof record.build === "string"
          ? record.build
          : typeof record.version === "string"
            ? record.version
            : "";
    return remoteId !== "" && remoteId !== currentReleaseId;
  } catch {
    return false;
  }
}
