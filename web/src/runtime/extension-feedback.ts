import { isJsonObject } from "../domain/protocol";

export interface ExtensionEditorDraft { id: string; text: string }
export interface ExtensionNotice {
  id: string;
  message: string;
  severity: "info" | "warning" | "error";
  receivedAt: number;
  commandOutput?: boolean;
}
export interface ExtensionWidget { key: string; lines: string[]; placement: "aboveEditor" | "belowEditor" }
export interface ExtensionFeedback {
  notices: ExtensionNotice[];
  statuses: { key: string; text: string }[];
  widgets: ExtensionWidget[];
  editorDraft: ExtensionEditorDraft | null;
  /** Notice IDs explicitly dismissed or expired; suppressed on snapshot replay. */
  dismissedNoticeIds?: readonly string[];
  /** Status key -> exact text when dismissed; suppressed until text changes or clears. */
  dismissedStatuses?: Readonly<Record<string, string>>;
  /** Widget key -> joined lines when dismissed; suppressed until lines change or clear. */
  dismissedWidgets?: Readonly<Record<string, string>>;
}
export const EMPTY_EXTENSION_FEEDBACK: ExtensionFeedback = {
  notices: [],
  statuses: [],
  widgets: [],
  editorDraft: null,
  dismissedNoticeIds: [],
  dismissedStatuses: {},
  dismissedWidgets: {},
};
export const EXTENSION_INFO_NOTICE_TTL_MS = 6_000;
export const EXTENSION_NOTICE_TTL_MS = 10_000;
const INTERNAL = /^(?:omp-pulse:|omp-pulse-out:)/;
const MAX_TEXT = 32_768;
const MAX_NOTICES = 24;

// Enforce the budget at ingestion AND catch-up, before display sorting. An
// informational burst must not push a pending error out of the reader.
function boundedNotices(items: ExtensionNotice[]): ExtensionNotice[] {
  while (items.length > MAX_NOTICES) {
    let i = items.findIndex(item => item.severity === "info");
    if (i < 0) i = items.findIndex(item => item.severity === "warning");
    items.splice(Math.max(i, 0), 1);
  }
  return items;
}
const MAX_DISMISSED_NOTICES = 128;
const MAX_DRAFT = 65_536;
const STORAGE_PREFIX = "omp-extension-drafts:";
type DraftInbox = { path: string; pending: ExtensionEditorDraft | null; seen: string[] };
// A single bounded record per credential, including consumed IDs. Keeping the
// latest consumed ID prevents an authoritative replay resurrecting sent text.
const memory = new Map<string, DraftInbox[]>();
function inboxes(namespace: string): DraftInbox[] {
  const cached = memory.get(namespace);
  if (cached) return cached;
  let rows: DraftInbox[] = [];
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(STORAGE_PREFIX + namespace) ?? "[]");
    if (Array.isArray(raw)) rows = raw.filter(isJsonObject).filter(row => typeof row.path === "string").slice(-32).map(row => ({
      path: String(row.path),
      pending: isJsonObject(row.pending) && typeof row.pending.id === "string" && typeof row.pending.text === "string" && row.pending.text.length <= MAX_DRAFT
        ? { id: row.pending.id, text: row.pending.text } : null,
      seen: Array.isArray(row.seen) ? row.seen.filter((id): id is string => typeof id === "string").slice(-128) : [],
    }));
  } catch { /* storage can be unavailable; retain this view's inbox */ }
  memory.set(namespace, rows);
  if (memory.size > 4) {
    const oldest = memory.keys().next().value;
    if (oldest !== undefined) memory.delete(oldest);
  }
  return rows;
}
function save(namespace: string, row: DraftInbox, durable = false): void {
  const rows = [...inboxes(namespace).filter(item => item.path !== row.path), row].slice(-32);
  try { localStorage.setItem(STORAGE_PREFIX + namespace, JSON.stringify(rows)); }
  catch (error) { if (durable) throw error; }
  memory.set(namespace, rows);
}
export function readExtensionDraft(namespace: string, path: string): ExtensionEditorDraft | null {
  return inboxes(namespace).find(row => row.path === path)?.pending ?? null;
}
/** Repair exports content only, never editor IDs or consumed/replay authority. */
export function readExtensionDraftsForPairingRepair(namespace: string): { path: string; text: string }[] {
  const cached = memory.get(namespace);
  const rows: unknown = cached ?? JSON.parse(localStorage.getItem(STORAGE_PREFIX + namespace) ?? "[]");
  if (!Array.isArray(rows)) throw new Error("Saved prepared drafts couldn't be read. Try again.");
  const drafts: { path: string; text: string }[] = [];
  for (const row of rows) {
    if (!isJsonObject(row) || typeof row.path !== "string") {
      throw new Error("Saved prepared drafts couldn't be read. Try again.");
    }
    if (row.pending === null) continue;
    if (!isJsonObject(row.pending) || typeof row.pending.text !== "string") {
      throw new Error("Saved prepared drafts couldn't be read. Try again.");
    }
    drafts.push({ path: row.path, text: row.pending.text });
  }
  return drafts;
}
export function consumeExtensionDraft(namespace: string, path: string, id: string): void {
  const row = inboxes(namespace).find(item => item.path === path);
  if (row?.pending?.id === id) save(namespace, { ...row, pending: null }, true);
}
export function clearExtensionDrafts(namespace: string): void {
  memory.delete(namespace);
  localStorage.removeItem(STORAGE_PREFIX + namespace);
}
function receiveDraft(namespace: string, path: string, draft: ExtensionEditorDraft, durable = false): ExtensionEditorDraft | null {
  const row = inboxes(namespace).find(item => item.path === path) ?? { path, pending: null, seen: [] };
  if (row.seen.includes(draft.id)) return row.pending;
  save(namespace, { path, pending: draft, seen: [...row.seen, draft.id].slice(-128) }, durable);
  return draft;
}
/** Explicit local preparation must not claim success after a failed durable write. */
export function prepareExtensionDraft(namespace: string, path: string, text: string): ExtensionEditorDraft {
  if (text.length > MAX_DRAFT) throw new Error("Prepared text is too large. Use fewer notes.");
  const draft = { id: crypto.randomUUID(), text };
  receiveDraft(namespace, path, draft, true);
  return draft;
}
function plain(text: string): string {
  return text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").slice(0, MAX_TEXT);
}

function rememberDismissedNotice(ids: readonly string[] | undefined, id: string): readonly string[] {
  const current = ids ?? [];
  if (current.includes(id)) return current;
  return [...current, id].slice(-MAX_DISMISSED_NOTICES);
}

/** Dismiss one extension notice and remember its ID across snapshot replays. */
export function dismissExtensionNotice(state: ExtensionFeedback, id: string): ExtensionFeedback {
  const notices = state.notices.filter(item => item.id !== id);
  const dismissedNoticeIds = rememberDismissedNotice(state.dismissedNoticeIds, id);
  if (notices.length === state.notices.length && dismissedNoticeIds === state.dismissedNoticeIds) return state;
  return { ...state, notices, dismissedNoticeIds };
}

/** Dismiss all currently shown extension notices (e.g. "Clear earlier notices"). */
export function dismissAllExtensionNotices(state: ExtensionFeedback): ExtensionFeedback {
  if (!state.notices.length) return state;
  let dismissedNoticeIds = state.dismissedNoticeIds ?? [];
  for (const notice of state.notices) dismissedNoticeIds = rememberDismissedNotice(dismissedNoticeIds, notice.id);
  return { ...state, notices: [], dismissedNoticeIds };
}

/** Dismiss an extension status item until the extension publishes different text for that key. */
export function dismissExtensionStatus(state: ExtensionFeedback, key: string): ExtensionFeedback {
  const target = state.statuses.find(item => item.key === key);
  if (!target) return state;
  return {
    ...state,
    statuses: state.statuses.filter(item => item.key !== key),
    dismissedStatuses: { ...(state.dismissedStatuses ?? {}), [key]: target.text },
  };
}

/** Dismiss an extension widget until the extension publishes different lines for that key. */
export function dismissExtensionWidget(state: ExtensionFeedback, key: string): ExtensionFeedback {
  const target = state.widgets.find(item => item.key === key);
  if (!target) return state;
  return {
    ...state,
    widgets: state.widgets.filter(item => item.key !== key),
    dismissedWidgets: { ...(state.dismissedWidgets ?? {}), [key]: target.lines.join("\n") },
  };
}

/**
 * Expire informational and advisory warning hook notices automatically so noisy
 * hooks (`before_agent_start`, `session_stop`) never claim permanent bottom-of-chat
 * space; only hard `error` notices remain until dismissed.
 */
export function expireExtensionNotices(state: ExtensionFeedback, now = Date.now()): ExtensionFeedback {
  const expired = state.notices.filter((n) => {
    if (n.severity === "error") return false;
    const ttl = n.severity === "info" ? EXTENSION_INFO_NOTICE_TTL_MS : EXTENSION_NOTICE_TTL_MS;
    return now - n.receivedAt >= ttl;
  });
  if (!expired.length) return state;
  let dismissedNoticeIds = state.dismissedNoticeIds ?? [];
  for (const notice of expired) dismissedNoticeIds = rememberDismissedNotice(dismissedNoticeIds, notice.id);
  const expiredSet = new Set(expired.map(n => n.id));
  return {
    ...state,
    notices: state.notices.filter(n => !expiredSet.has(n.id)),
    dismissedNoticeIds,
  };
}

export function reduceExtensionFeedback(
  state: ExtensionFeedback,
  raw: unknown,
  namespace: string,
  path: string,
  now = Date.now(),
): ExtensionFeedback {
  if (!isJsonObject(raw)) return state;
  if (raw.type === "extension_error" || raw.type === "command_output") {
    // New daemons retain the same notice for reconnect/catch-up. Old ones
    // still report the native fields; rendering them must not stop the turn.
    const message = raw.type === "command_output" ? raw.text
      : typeof raw.extensionPath === "string" && typeof raw.error === "string"
        ? `Extension ${raw.extensionPath}${typeof raw.event === "string" && raw.event ? ` (${raw.event})` : ""}: ${raw.error}`
        : undefined;
    if (typeof message !== "string") return state;
    return reduceExtensionFeedback(state, {
      type: "extension_ui_request", method: "notify", id: typeof raw.feedbackId === "string" ? raw.feedbackId : crypto.randomUUID(),
      message, commandOutput: raw.type === "command_output", notifyType: raw.type === "extension_error" ? "error" : "info",
    }, namespace, path, now);
  }
  if (raw.type === "extension_ui_snapshot") {
    if (!Array.isArray(raw.requests)) return state;
    // An empty snapshot (`session_binding_retired` or session switch) resets dismissal memory too;
    // a catch-up snapshot preserves dismissals whose key/text has not changed.
    const empty = raw.requests.length === 0;
    const base: ExtensionFeedback = {
      ...EMPTY_EXTENSION_FEEDBACK,
      editorDraft: readExtensionDraft(namespace, path),
      dismissedNoticeIds: empty ? [] : (state.dismissedNoticeIds ?? []),
      dismissedStatuses: empty ? {} : (state.dismissedStatuses ?? {}),
      dismissedWidgets: empty ? {} : (state.dismissedWidgets ?? {}),
    };
    const existingTimes = new Map(state.notices.map(n => [n.id, n.receivedAt]));
    const next = raw.requests.slice(-128).reduce<ExtensionFeedback>((acc, request) => {
      const id = isJsonObject(request) && (typeof request.id === "string" || typeof request.id === "number")
        ? String(request.id) : "";
      return reduceExtensionFeedback(acc, request, namespace, path, existingTimes.get(id) ?? now);
    }, base);
    return next;
  }
  if (raw.type !== "extension_ui_request") return state;
  const id = typeof raw.id === "string" ? raw.id : typeof raw.id === "number" ? String(raw.id) : "";
  switch (raw.method) {
    case "notify": {
      if (!id || typeof raw.message !== "string" || INTERNAL.test(raw.message)) return state;
      if (state.dismissedNoticeIds?.includes(id)) return state;
      const notice: ExtensionNotice = {
        id,
        message: plain(raw.message),
        severity: raw.notifyType === "warning" || raw.notifyType === "error" ? raw.notifyType : "info",
        receivedAt: now,
        ...(raw.commandOutput === true ? { commandOutput: true } : {}),
      };
      return { ...state, notices: boundedNotices([...state.notices.filter(item => item.id !== id), notice]) };
    }
    case "setStatus": {
      if (typeof raw.statusKey !== "string" || INTERNAL.test(raw.statusKey)) return state;
      const key = raw.statusKey;
      const statuses = state.statuses.filter(item => item.key !== key);
      const nextDismissed = { ...(state.dismissedStatuses ?? {}) };
      if (typeof raw.statusText === "string" && raw.statusText) {
        const text = plain(raw.statusText);
        if (nextDismissed[key] === text) {
          return { ...state, statuses: statuses.slice(-24), dismissedStatuses: nextDismissed };
        }
        delete nextDismissed[key];
        statuses.push({ key, text });
      } else {
        delete nextDismissed[key];
      }
      return { ...state, statuses: statuses.slice(-24), dismissedStatuses: nextDismissed };
    }
    case "setWidget": {
      if (typeof raw.widgetKey !== "string" || INTERNAL.test(raw.widgetKey)) return state;
      const key = raw.widgetKey;
      const widgets = state.widgets.filter(item => item.key !== key);
      const nextDismissed = { ...(state.dismissedWidgets ?? {}) };
      if (Array.isArray(raw.widgetLines) && raw.widgetLines.every(line => typeof line === "string")) {
        const lines: string[] = [];
        let remaining = MAX_TEXT;
        for (const line of raw.widgetLines.slice(0, 256)) {
          const text = plain(String(line)).slice(0, remaining);
          lines.push(text); remaining -= text.length;
          if (remaining <= 0) break;
        }
        if (lines.length) {
          const sig = lines.join("\n");
          if (nextDismissed[key] === sig) {
            return { ...state, widgets: widgets.slice(-16), dismissedWidgets: nextDismissed };
          }
          delete nextDismissed[key];
          widgets.push({ key, lines, placement: raw.widgetPlacement === "belowEditor" ? "belowEditor" : "aboveEditor" });
        } else {
          delete nextDismissed[key];
        }
      } else {
        delete nextDismissed[key];
      }
      return { ...state, widgets: widgets.slice(-16), dismissedWidgets: nextDismissed };
    }
    case "set_editor_text":
      if (!id || typeof raw.text !== "string" || raw.text.length > MAX_DRAFT) return state;
      return { ...state, editorDraft: receiveDraft(namespace, path, { id, text: raw.text }) };
    default: return state;
  }
}

/** Recover missed immutable notices without rolling back newer live surfaces. */
export function recoverExtensionNotices(state: ExtensionFeedback, raw: unknown, before: ExtensionFeedback, namespace: string, path: string): ExtensionFeedback {
  if (!isJsonObject(raw) || raw.type !== "extension_ui_snapshot" || !Array.isArray(raw.requests)) return state;
  const previous = new Map(before.notices.map(notice => [notice.id, notice]));
  const currentIds = new Set(state.notices.map(notice => notice.id));
  const newer = state.notices.filter(notice => previous.get(notice.id) !== notice);
  const protectedIds = new Set([...newer.map(notice => notice.id), ...(state.dismissedNoticeIds ?? [])]);
  // Preserve both live arrivals and removals made while the snapshot waited.
  for (const notice of before.notices) if (!currentIds.has(notice.id)) protectedIds.add(notice.id);
  const requests = raw.requests.slice(-128).filter(request => isJsonObject(request)
    && request.type === "extension_ui_request" && request.method === "notify"
    && (typeof request.id === "string" || typeof request.id === "number")
    && !protectedIds.has(String(request.id)));
  const recovered = reduceExtensionFeedback({ ...EMPTY_EXTENSION_FEEDBACK, notices: before.notices }, { type: "extension_ui_snapshot", requests }, namespace, path);
  // Snapshot order precedes concurrent arrivals. Prepending only missed IDs
  // would discard the recovered failure whenever the old inbox was already full.
  return { ...state, notices: boundedNotices([...recovered.notices, ...newer]) };
}
