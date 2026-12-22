import { ChevronDownIcon, XIcon } from "lucide-react";
import { useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { JSX } from "react";

import { StatusDot } from "../ui/Status";
import { dueSeenRows, INBOX_CHAT_ROWS, kindLabel, repliesSeenInChat, shownInChat, unreadForChat } from "../../domain/notification-inbox";
import type { OmpSessionController } from "../../runtime/omp-session-controller";
import { ScreenActivityContext } from "../nav/screen-activity";
import { useStoreValue } from "../store-hooks";
import { useOpenChatReadState } from "../read-state";
import { questionState, useInbox } from "./use-inbox";

const subscribeVisibility = (listener: () => void) => {
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
};

/**
 * Marks exactly `shownIds` read once each has been on screen long enough in a
 * visible app. The evidence is what is on screen: a row the strip draws, or
 * the open chat itself for a finished reply, whose transcript is the reply.
 * Never the notification text, and never a chat that is hidden or behind
 * another screen.
 */
function useSeenRows(
  inbox: ReturnType<typeof useInbox>["inbox"],
  shownIds: readonly string[],
  active: boolean,
  canMutate: boolean | null,
): void {
  const since = useRef(new Map<string, number>());
  const key = shownIds.join("\n");
  useEffect(() => {
    const ids = key ? key.split("\n") : [];
    if (!active) {
      since.current.clear();
      return undefined;
    }
    const seen = since.current;
    for (const id of [...seen.keys()]) if (!ids.includes(id)) seen.delete(id);
    // One paint, one timestamp. Reading the clock per row sometimes split
    // the same frame across two deadlines and sent two acknowledgements.
    const appearedAt = Date.now();
    for (const id of ids) if (!seen.has(id)) seen.set(id, appearedAt);
    if (canMutate !== true) return undefined;
    let timer: number | null = null;
    const check = () => {
      const { ids: due, waitMs } = dueSeenRows(ids, seen, Date.now());
      if (due.length > 0) inbox.markRead(due);
      timer = waitMs === null ? null : window.setTimeout(check, waitMs);
    };
    check();
    return () => {
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [inbox, key, active, canMutate]);
}

/** Reading a reply requires the visible live edge, not opening Activity. */
export function ChatReadObserver({ controller, sessionPath, atLatest }: {
  controller: OmpSessionController; sessionPath: string | null; atLatest: boolean;
}) {
  const { inbox, state, visible } = useInbox(controller);
  const active = useContext(ScreenActivityContext);
  const foreground = useSyncExternalStore(subscribeVisibility, () => document.visibilityState === "visible", () => true);
  useOpenChatReadState(controller.getStore(), active && atLatest);
  const replies = useMemo(() => repliesSeenInChat(visible, sessionPath).map(item => item.notificationId), [visible, sessionPath]);
  useSeenRows(inbox, replies, active && foreground && atLatest, state.canMutate);
  return null;
}

/**
 * Notifications for this conversation that this device has not marked read:
 * the rows themselves, in the chat, so reading them is a thing that happened
 * on screen. A row stays until it is dismissed or the chat is left. A question
 * row says whether the question is still waiting; its own answer lives in the
 * chat, not here. A finished reply gets no row: the reply is in the
 * transcript, so the chat being seen reads it.
 */
export function ChatInboxStrip({ controller, sessionPath, atLatest }: { controller: OmpSessionController; sessionPath: string | null; atLatest: boolean }): JSX.Element | null {
  const { inbox, state, visible } = useInbox(controller);
  const sessions = useStoreValue(controller.getStore(), (s) => s.sessions);
  const screenActive = useContext(ScreenActivityContext);
  const appVisible = useSyncExternalStore(subscribeVisibility, () => document.visibilityState === "visible", () => true);
  const [expanded, setExpanded] = useState(false);
  const [kept, setKept] = useState<readonly string[]>([]);
  const unread = useMemo(() => unreadForChat(visible, sessionPath), [visible, sessionPath]);
  // Rows already shown stay (read, muted) until dismissed; a newly arrived one joins them.
  const rows = useMemo(() => {
    // Keep inbox order: a new failure must displace the older, already-read
    // first row even if there are already three retained notifications.
    const ids = new Set(kept);
    for (const item of unread) ids.add(item.notificationId);
    return visible
      .filter(item => ids.has(item.notificationId) && item.sessionPath === sessionPath && shownInChat(item))
      .slice(0, INBOX_CHAT_ROWS);
  }, [kept, unread, visible, sessionPath]);
  // Retain the group after an acknowledgement, but only acknowledge what
  // the reader opened. A count is not evidence that the other rows were seen.
  const groupIds = useMemo(() => rows.map(row => row.notificationId), [rows]);
  const shown = useMemo(() => expanded ? rows : rows.slice(0, 1), [rows, expanded]);
  const shownIds = useMemo(() => shown.map(row => row.notificationId), [shown]);
  const seenIds = useMemo(
    () => atLatest ? [...shownIds, ...repliesSeenInChat(visible, sessionPath).map((item) => item.notificationId)] : shownIds,
    [atLatest, shownIds, visible, sessionPath],
  );
  useEffect(() => {
    setKept(previous => previous.join("\n") === groupIds.join("\n") ? previous : groupIds);
    if (groupIds.length < 2) setExpanded(false);
  }, [groupIds]);
  useEffect(() => {
    setKept([]);
    setExpanded(false);
  }, [sessionPath]);
  useSeenRows(inbox, seenIds, appVisible && screenActive, state.canMutate);
  if (rows.length === 0) return null;
  return (
    <ul aria-label="Notifications for this chat" data-testid="chat-inbox-strip" className="flex shrink-0 list-none flex-col pl-4 pr-2">
      {shown.map((row, index) => {
        const question = questionState(row, sessions);
        return (
          <li
            key={row.notificationId}
            data-testid="chat-inbox-row"
            data-id={row.notificationId}
            data-read={row.read}
            className="flex min-h-11 items-center gap-1.5 text-meta text-foreground"
          >
            <StatusDot tone={row.kind === "needs_input" ? "warning" : "unread"} size={8} />
            <span className="min-w-0 flex-1">
              <span className="font-medium">{question === "closed" ? "Earlier question" : kindLabel(row.kind)}</span>
              {row.body ? <span className="text-muted-foreground"> · {row.body}</span> : null}
              {question === "open" ? <span className="sr-only">. Still waiting for your answer</span> : null}
              {row.read ? <span className="sr-only">. Read</span> : null}
            </span>
            {index === 0 && rows.length > 1 ? (
              <button
                type="button"
                data-testid="chat-inbox-more"
                aria-expanded={expanded}
                aria-label={expanded ? "Collapse notifications" : `Show ${rows.length - 1} more ${rows.length === 2 ? "notification" : "notifications"}`}
                onClick={() => setExpanded(!expanded)}
                className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground active:bg-surface-3 focus-visible:ring-2 focus-visible:ring-ring"
              >
                {!expanded ? `+${rows.length - 1}` : null}
                <ChevronDownIcon aria-hidden className={expanded ? "size-4 rotate-180" : "size-4"} />
              </button>
            ) : null}
            {state.canMutate === true ? (
              <button
                type="button"
                aria-label={`Dismiss ${kindLabel(row.kind).toLowerCase()} notification`}
                data-testid="chat-inbox-dismiss"
                onClick={() => inbox.dismiss([row.notificationId])}
                className="flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground active:bg-surface-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <XIcon aria-hidden className="size-4" />
              </button>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
