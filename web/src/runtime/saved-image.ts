import { isSandboxImagePath } from "@/domain/sandbox-image";
import { readPairingToken } from "@/platform/browser-storage";
import { fetchWithDeadline, readJsonResponse, readRequestSignal } from "./request";

/**
 * Where an image's bytes come from, decided from the author's `src` alone.
 *
 * - `inline`: a `data:image/…` URL or a path this app serves itself.
 * - `blob`: omp's `blob:sha256:<hash>`, read from the daemon.
 * - `computer`: a file on the computer (absolute, `file://`, drive letter, or
 *   relative to the conversation's project), read from the daemon.
 * - `sandbox`: a historical `sandbox:/mnt/data/…` reference, read from the
 *   daemon with the whole reference as written; it only serves one that
 *   matches an image on the computer for the conversation embedding it.
 * - `remote`: an `http(s)` address on another host. The page may show it
 *   directly; only an explicit import stores a copy with the conversation.
 *   `saveKey` is the author's own string, byte for byte: the computer matches
 *   the embedded URL exactly, so signed query strings, encoded paths, host case
 *   and fragments must not be normalised. It is null where the computer cannot
 *   save the address (anything not written as `https://`).
 * - `blocked`: nothing safe to load (script schemes, credentials in the URL, …).
 */
export type ImageSource =
  | { kind: "none" }
  | { kind: "inline"; src: string }
  | { kind: "blob"; hash: string }
  | { kind: "computer"; path: string }
  | { kind: "sandbox"; path: string }
  | { kind: "remote"; url: string; host: string; saveKey: string | null }
  | { kind: "blocked"; reason: "scheme" | "credentials" | "address" };

const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

export function classifyImageSrc(src: string | null | undefined): ImageSource {
  if (src == null) return { kind: "none" };
  const text = src.trim();
  if (text === "") return { kind: "blocked", reason: "address" };
  if (text.startsWith("blob:")) {
    const hash = text.slice(5).replace(/^sha256:/, "");
    // Any other `blob:` is a page-local object URL; only daemon hashes are ours.
    return /^[a-fA-F0-9]{8,128}$/.test(hash) ? { kind: "blob", hash } : { kind: "inline", src: text };
  }
  if (/^data:image\//i.test(text)) return { kind: "inline", src: text };
  // Checked before the generic scheme refusal; any other `sandbox:` stays blocked by it.
  if (isSandboxImagePath(text)) return { kind: "sandbox", path: text };
  if (/^[A-Za-z]:[\\/]/.test(text)) return { kind: "computer", path: text };
  if (/^file:/i.test(text)) {
    try {
      const url = new URL(text);
      if (url.host && url.host !== "localhost") return { kind: "blocked", reason: "address" };
      return { kind: "computer", path: decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, "$1") };
    } catch {
      return { kind: "blocked", reason: "address" };
    }
  }
  // Protocol-relative: the page's own scheme is not the author's intent, so the
  // address is always read as https.
  if (text.startsWith("///")) return { kind: "blocked", reason: "address" };
  if (text.startsWith("//")) return remote(`https:${text}`, null);
  if (text.startsWith("\\\\")) return { kind: "blocked", reason: "address" };
  if (/^https?:/i.test(text)) return remote(text, text.startsWith("https://") ? text : null);
  if (SCHEME.test(text)) return { kind: "blocked", reason: "scheme" };
  // Site paths this app serves itself are not computer files.
  if (text.startsWith("/")) return /^\/(?:api|app|assets)\//.test(text) ? { kind: "inline", src: text } : { kind: "computer", path: text };
  if (text.startsWith("#") || text.startsWith("?")) return { kind: "blocked", reason: "address" };
  // Relative to the conversation's project, never to this page. Sent verbatim:
  // the daemon resolves it and tries the percent-decoded form itself, so
  // decoding here as well would read `100%25.png` as `100%.png` twice over.
  return { kind: "computer", path: text };
}

function remote(address: string, saveKey: string | null): ImageSource {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return { kind: "blocked", reason: "address" };
  }
  if (!url.hostname) return { kind: "blocked", reason: "address" };
  if (url.username || url.password) return { kind: "blocked", reason: "credentials" };
  // `host` keeps the port and shows an internationalised name as punycode.
  return { kind: "remote", url: address, host: url.host, saveKey };
}

/** The daemon's exact-file route for the conversation embedding the path. */
export function localImageUrl(session: string, path: string): string {
  return `/api/image?${new URLSearchParams({ session, path })}`;
}

/** Cached bytes only: 404 until the image has been imported. */
export function savedImageUrl(session: string, url: string): string {
  return `/api/saved-image?${new URLSearchParams({ session, url })}`;
}

/** A width from `<img width>` the page may use; anything else is ignored. */
export function safeImageWidth(width: unknown): number | null {
  return typeof width === "number" && Number.isInteger(width) && width >= 1 && width <= 4096 ? width : null;
}

type DeviceRole = "admin" | "control" | "read";
const ROLE_TTL_MS = 30_000;
let roleCache: { token: string; at: number; role: Promise<DeviceRole | null> } | null = null;

/**
 * Whether this device may save images: admin and control only. Unknown (the
 * daemon could not be asked) reads as "no", so a read-only device never sees a
 * control that would mutate the conversation.
 */
export function canSaveImages(): Promise<boolean> {
  const token = readPairingToken();
  const now = Date.now();
  if (!roleCache || roleCache.token !== token || now - roleCache.at > ROLE_TTL_MS) {
    const entry: NonNullable<typeof roleCache> = {
      token,
      at: now,
      role: readRole(token).catch(() => {
        // A failed read is not remembered: the next image asks again.
        if (roleCache === entry) roleCache = null;
        return null;
      }),
    };
    roleCache = entry;
  }
  return roleCache.role.then((role) => role === "admin" || role === "control");
}

/** The daemon refused a save as read-only: believe it over the cached role. */
export function noteImageSaveRefused(): void {
  roleCache = { token: readPairingToken(), at: Date.now(), role: Promise.resolve("read") };
}

async function readRole(token: string): Promise<DeviceRole | null> {
  const response = await fetchWithDeadline("/api/device", { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (!response.ok) return null;
  const body = (await readJsonResponse(response)) as { device?: { role?: unknown } } | null;
  const role = body?.device?.role;
  return role === "admin" || role === "control" || role === "read" ? role : null;
}

/** Longer than a read: the computer downloads the image before it answers. */
const IMPORT_TIMEOUT_MS = 60_000;

export class SaveImageError extends Error {
  /**
   * `code` is the save handler's own reason. A 403 without one is the access
   * layer refusing a read-only device, true of every image; the handler's
   * refusals (an unapproved host, an image the conversation does not embed)
   * concern this one image only.
   */
  constructor(message: string, readonly status: number | null, readonly code: string | null = null) {
    super(message);
    this.name = "SaveImageError";
  }
  get deviceReadOnly(): boolean {
    return this.status === 403 && this.code === null;
  }
}

/**
 * Explicit import of a remote image into the conversation. The Pulse pairing
 * token goes only to this app's own daemon; the remote address travels in the
 * body for the computer to fetch.
 */
export async function importSavedImage(session: string, url: string, host: string, signal: AbortSignal): Promise<void> {
  const token = readPairingToken();
  let response: Response;
  try {
    response = await fetchWithDeadline("/api/saved-image", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ session, url }),
      signal: readRequestSignal(signal, IMPORT_TIMEOUT_MS),
    });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new SaveImageError(
      typeof navigator !== "undefined" && navigator.onLine === false
        ? "You're offline. Reconnect, then try saving again."
        : "Couldn't reach the computer. Check the connection and try again.",
      null,
    );
  }
  let body = null as { ok?: unknown; code?: unknown } | null;
  try {
    body = (await readJsonResponse(response)) as typeof body;
  } catch (error) {
    if (signal.aborted) throw error;
  }
  if (!response.ok) {
    // The access layer's own refusal of a read-only device carries no code;
    // the save handler's refusals do.
    const code = typeof body?.code === "string" ? body.code : null;
    throw new SaveImageError(saveFailureMessage(response.status, code, host), response.status, code);
  }
  if (body?.ok !== true) throw new SaveImageError("The computer didn't confirm the save. Try again.", response.status);
}

function saveFailureMessage(status: number, code: string | null, host: string): string {
  switch (code) {
    case "origin_not_allowed":
      return `${host} isn't approved for saving. Add it to this computer's saved-image allow-list, then try again.`;
    case "not_embedded":
      return "This conversation doesn't contain that image address, so it can't be saved.";
    case "invalid_url":
      return "Only plain https image links can be saved.";
    case "import_busy":
      return "The computer is saving another image. Try again in a moment.";
    case "too_large":
      return "That image is too large to save.";
    case "unsupported_type":
      return "Only PNG, JPEG, GIF, WebP and AVIF images can be saved.";
    case "store_full":
      return "The computer's saved-image storage is full.";
    case "fetch_timeout":
      return `${host} didn't answer in time. Try again.`;
    case "fetch_failed":
      return `The computer couldn't download the image from ${host}. Try again.`;
    case "no_session":
      return "The computer no longer has this conversation.";
    default:
  }
  switch (status) {
    case 401:
      return "This device is no longer signed in. Pair it again to save images.";
    case 403:
      return "This device has read-only access, so it can't save images.";
    case 404:
      return "The computer no longer has this conversation.";
    case 413:
      return "That image is too large to save.";
    case 502:
    case 504:
      return `The computer couldn't download the image from ${host}. Try again.`;
    case 415:
    case 422:
      return `${host} didn't send an image the computer can save.`;
    default:
      return "Couldn't save the image. Try again.";
  }
}
