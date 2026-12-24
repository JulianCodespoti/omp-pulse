import type { OmpSessionSummary } from "../../domain/protocol";
import { isPendingIntent } from "../../runtime/browser-pending-presentation";
import type { QueuedPrompt } from "../../runtime/offline-queue";
import { isUnsentChat } from "../session-format";

/** A name is given to a new chat while its first message is written. */
const NAMED_BEFORE_MS = 24 * 60 * 60_000;

/** When the daemon named a chat: the time that its file name starts with. */
function namedAt(path: string): number {
  const [, day, hour, minute, second] = /(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-\d{3}Z_[^/\\]+$/.exec(path) ?? [];
  return Date.parse(`${day}T${hour}:${minute}:${second}Z`);
}

/**
 * The listing, with the new chats whose first message no agent has yet.
 *
 * That message is on this device and in no session file. For the computer such a
 * chat is one that nobody wrote in, which no list shows, or it has not heard of
 * it. Whoever left the chat could not find the message again until an agent had it.
 */
export function withWaitingChats(listed: OmpSessionSummary[], outbox: readonly QueuedPrompt[]): OmpSessionSummary[] {
  const waiting = new Map<string, QueuedPrompt>();
  for (const entry of outbox) {
    const isWaiting = isPendingIntent(entry) || entry.state === "accepted" || entry.state === "failed";
    if (isWaiting && !waiting.has(entry.sessionPath)) waiting.set(entry.sessionPath, entry);
  }
  if (waiting.size === 0) return listed;
  const title = ({ text }: QueuedPrompt) => text.trim().split("\n", 1)[0] || "New chat";
  const known = listed.map((session) => {
    const entry = waiting.get(session.path);
    waiting.delete(session.path);
    return entry && isUnsentChat(session) ? { ...session, title: title(entry) } : session;
  });
  // Any other chat with a message that waits is on a page that is not loaded.
  const unheardOf = [...waiting.values()].filter((entry) => entry.createdAt - namedAt(entry.sessionPath) < NAMED_BEFORE_MS)
    .map((entry) => ({ path: entry.sessionPath, title: title(entry), activeAt: entry.createdAt }));
  return [...unheardOf, ...known];
}
