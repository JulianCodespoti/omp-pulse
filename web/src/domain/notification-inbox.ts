/**
 * The notification inbox as the client sees it: one bounded list per daemon,
 * shared by every device paired with that daemon. Framework-free; the I/O is
 * in `runtime/notification-inbox.ts`.
 *
 * Three different things are kept apart on purpose:
 *   - delivered: a device was told (an OS notification, a toast). Local only.
 *   - read / dismissed: the shared inbox state, acknowledged by exact id.
 *   - resolved: the question behind a `needs_input` notification was answered.
 *     That is the conversation's own state (the session listing), never the
 *     notification's, so a dismissed question stays answerable.
 */

/** Newest entries listed. The daemon bounds its own inbox; this bounds the screen. */
export const INBOX_VISIBLE_LIMIT = 100;
/** Entries accepted from one snapshot, whatever the daemon sends. */
export const INBOX_SNAPSHOT_LIMIT = 200;
/** Ids per acknowledgement request. */
export const INBOX_ACK_BATCH = 50;
/** Unread rows the open chat shows at once; the rest wait in the inbox. */
export const INBOX_CHAT_ROWS = 3;
/**
 * How long a row must stay on screen, in a visible app, before it counts as
 * seen. The evidence is the row itself, or, for a finished reply, the open
 * chat whose transcript shows that reply (see `repliesSeenInChat`). Nothing is
 * inferred from the notification text.
 */
export const INBOX_SEEN_MS = 1200;

/** `checked`: the work of a finished turn was approved, which is more than having read its reply. */
export type InboxAckState = "read" | "dismissed" | "checked";

export interface InboxQuickAction {
  label: string;
  response: Record<string, unknown>;
}

export interface InboxQuickActions {
  requestId: string;
  actions?: InboxQuickAction[];
  replyInput?: boolean;
  replyKind?: string;
  questionId?: string;
}

/** A daemon notification (src/server/push) plus its inbox identity and shared state. */
export interface InboxNotification {
  daemonId: string;
  notificationId: string;
  kind: string;
  title: string;
  body: string;
  sessionPath: string;
  tag: string;
  reqId?: number | string;
  quickActions?: InboxQuickActions;
  read: boolean;
  dismissed: boolean;
  /** A finished turn whose work nobody has approved yet, the latest of its chat. */
  toCheck: boolean;
  /** When the daemon recorded it (epoch ms). */
  at: number;
}

/** A notification as held locally: when this device first learned of it, for read evidence. */
export interface InboxItem extends InboxNotification {
  arrivedAt: number;
}

export interface InboxSnapshot {
  daemonId: string;
  cursor: string;
  notifications: InboxNotification[];
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** One notification, or null when it is not a complete, well-typed entry. */
export function parseInboxNotification(raw: unknown): InboxNotification | null {
  if (raw === null || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const daemonId = text(value.daemonId);
  const notificationId = text(value.notificationId);
  const sessionPath = text(value.sessionPath);
  if (!daemonId || !notificationId || sessionPath === null) return null;
  const parsed: InboxNotification = {
    daemonId,
    notificationId,
    kind: text(value.kind) ?? "",
    title: text(value.title) ?? "",
    body: text(value.body) ?? "",
    sessionPath,
    tag: text(value.tag) ?? "",
    read: value.read === true,
    dismissed: value.dismissed === true,
    toCheck: value.toCheck === true,
    at: typeof value.at === "number" ? value.at : 0,
  };
  if (typeof value.reqId === "number" && Number.isFinite(value.reqId)) parsed.reqId = value.reqId;
  else if (typeof value.reqId === "string" && value.reqId) parsed.reqId = value.reqId;
  if (value.quickActions && typeof value.quickActions === "object" && !Array.isArray(value.quickActions)) {
    const qa = value.quickActions as Record<string, unknown>;
    const requestId = text(qa.requestId);
    if (requestId) {
      const quickActions: InboxQuickActions = { requestId };
      if (Array.isArray(qa.actions)) {
        const actions: InboxQuickAction[] = [];
        for (const entry of qa.actions) {
          if (!entry || typeof entry !== "object") continue;
          const obj = entry as Record<string, unknown>;
          const label = text(obj.label);
          if (label && obj.response && typeof obj.response === "object" && !Array.isArray(obj.response)) {
            actions.push({ label, response: obj.response as Record<string, unknown> });
          }
        }
        if (actions.length > 0) quickActions.actions = actions;
      }
      if (qa.replyInput === true) quickActions.replyInput = true;
      const replyKind = text(qa.replyKind);
      if (replyKind) quickActions.replyKind = replyKind;
      const questionId = text(qa.questionId);
      if (questionId) quickActions.questionId = questionId;
      parsed.quickActions = quickActions;
    }
  }
  return parsed;
}

/**
 * The daemon's snapshot, or null when it is not one. An entry from another
 * daemon (or a repeated id) is dropped rather than shown: a list is only ever
 * one daemon's, and ids are only meaningful inside it.
 */
export function parseInboxSnapshot(raw: unknown): InboxSnapshot | null {
  if (raw === null || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const daemonId = text(value.daemonId);
  const cursor = text(value.cursor);
  if (!daemonId || cursor === null || !Array.isArray(value.notifications)) return null;
  const seen = new Set<string>();
  const notifications: InboxNotification[] = [];
  for (const entry of value.notifications) {
    if (notifications.length >= INBOX_SNAPSHOT_LIMIT) break;
    const parsed = parseInboxNotification(entry);
    if (!parsed || parsed.daemonId !== daemonId || seen.has(parsed.notificationId)) continue;
    seen.add(parsed.notificationId);
    notifications.push(parsed);
  }
  return { daemonId, cursor, notifications };
}

/** The daemon's counter inside `<daemonId>-<n>`; NaN for an id of another shape. */
export function inboxOrdinal(notificationId: string): number {
  const match = /-(\d+)$/.exec(notificationId);
  return match ? Number(match[1]) : Number.NaN;
}

/** Read, dismissed and checked only ever advance: nothing becomes unread or comes back. */
export function withAckState<T extends InboxNotification>(item: T, state: InboxAckState | undefined): T {
  if (state === undefined) return item;
  if (state === "read") return item.read ? item : { ...item, read: true };
  if (state === "checked") return item.toCheck ? { ...item, toCheck: false, read: true } : item;
  return item.dismissed && item.read ? item : { ...item, dismissed: true, read: true };
}

/** `a` is older than `b`: lower daemon counter, else arrived earlier. */
function olderThan(a: InboxItem, b: InboxItem): boolean {
  const left = inboxOrdinal(a.notificationId);
  const right = inboxOrdinal(b.notificationId);
  if (Number.isFinite(left) && Number.isFinite(right) && left !== right) return left < right;
  return a.arrivedAt < b.arrivedAt;
}

/** What the inbox lists: undismissed, newest first, bounded. Pending local acknowledgements count as done. */
export function visibleInbox(
  items: readonly InboxItem[],
  pending: ReadonlyMap<string, InboxAckState>,
  limit = INBOX_VISIBLE_LIMIT,
): InboxItem[] {
  return items
    .map((item) => withAckState(item, pending.get(item.notificationId)))
    .filter((item) => !item.dismissed)
    .sort((a, b) => (olderThan(a, b) ? 1 : olderThan(b, a) ? -1 : 0))
    .slice(0, limit);
}

/**
 * The finished turns waiting for somebody to check their work, newest first. The
 * daemon marks one a chat, the latest. A notification swiped away is still to be
 * checked. `approved` holds ids that can still be taken back.
 */
export function toCheck(
  items: readonly InboxItem[],
  pending: ReadonlyMap<string, InboxAckState>,
  approved: ReadonlySet<string>,
): InboxItem[] {
  return items
    .filter((item) => withAckState(item, pending.get(item.notificationId)).toCheck && !approved.has(item.notificationId))
    .sort((a, b) => (olderThan(a, b) ? 1 : -1));
}

export function unreadCount(visible: readonly InboxNotification[]): number {
  let count = 0;
  for (const item of visible) if (!item.read) count++;
  return count;
}

export function kindLabel(kind: string): string {
  if (kind === "needs_input") return "Needs you";
  if (kind === "agent_end") return "Finished";
  if (kind === "prompt_failed") return "Reply failed";
  if (kind === "child_died") return "Agent stopped";
  if (kind === "link_lost") return "Connection lost";
  return "Update";
}

/**
 * The rows in `shownIds` that have now been on screen long enough to count as
 * read. `shownSince` maps an id to when it first appeared; the caller clears it
 * while the app is hidden, so a backgrounded chat reads nothing.
 */
export function dueSeenRows(
  shownIds: readonly string[],
  shownSince: ReadonlyMap<string, number>,
  now: number,
  seenMs = INBOX_SEEN_MS,
): { ids: string[]; waitMs: number | null } {
  const ids: string[] = [];
  let waitMs: number | null = null;
  for (const id of shownIds) {
    const since = shownSince.get(id);
    if (since === undefined) continue;
    const remaining = since + seenMs - now;
    if (remaining <= 0) ids.push(id);
    else waitMs = waitMs === null ? remaining : Math.min(waitMs, remaining);
  }
  return { ids, waitMs };
}

/**
 * A "finished" notification for the open chat says only what the transcript
 * already shows: the reply is right there under it. Rendered as a row it was
 * noise that could not be tapped and piled up three deep above the composer,
 * so the chat never draws it and reads it instead (`repliesSeenInChat`).
 */
export function shownInChat(item: InboxItem): boolean {
  return item.kind !== "agent_end";
}

/** The unread, undismissed rows of one conversation that its chat draws, newest first. */
export function unreadForChat(visible: readonly InboxItem[], sessionPath: string | null, limit = INBOX_CHAT_ROWS): InboxItem[] {
  if (!sessionPath) return [];
  return visible.filter((item) => !item.read && item.sessionPath === sessionPath && shownInChat(item)).slice(0, limit);
}

/**
 * The unread finished-reply notifications of one conversation. The chat does
 * not draw them; once the chat itself has been on screen in a visible app for
 * `INBOX_SEEN_MS`, its reply has been seen and they are marked read.
 */
export function repliesSeenInChat(visible: readonly InboxItem[], sessionPath: string | null): InboxItem[] {
  if (!sessionPath) return [];
  return visible.filter((item) => !item.read && item.sessionPath === sessionPath && !shownInChat(item));
}
