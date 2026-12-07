import { XIcon } from "lucide-react";
import { useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { JSX } from "react";

import { StatusDot } from "../ui/Status";
import { dueSeenRows, kindLabel, unreadForChat, type InboxItem } from "../../domain/notification-inbox";
import type { OmpSessionController } from "../../runtime/omp-session-controller";
import { ScreenActivityContext } from "../nav/screen-activity";
import { useStoreValue } from "../store-hooks";
import { questionState, useInbox } from "./use-inbox";

const subscribeVisibility = (listener: () => void) => {
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
};

/**
 * Marks exactly the rows `shownIds` once each has been on screen long enough.
 * The evidence is the row on screen in a visible app, never the session path,
 * the transcript or the notification text, so a reply that reaches this device
 * while the chat is open stays unread until its own row has been seen.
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
    for (const id of ids) if (!seen.has(id)) seen.set(id, Date.now());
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

/**
 * Notifications for this conversation that this device has not marked read:
 * the rows themselves, in the chat, so reading them is a thing that happened
 * on screen. A row stays until it is dismissed or the chat is left. A question
 * row says whether the question is still waiting; its own answer lives in the
 * chat, not here.
 */
export function ChatInboxStrip({ controller, sessionPath }: { controller: OmpSessionController; sessionPath: string | null }): JSX.Element | null {
  const { inbox, state, visible } = useInbox(controller);
  const sessions = useStoreValue(controller.getStore(), (s) => s.sessions);
  const screenActive = useContext(ScreenActivityContext);
  const appVisible = useSyncExternalStore(subscribeVisibility, () => document.visibilityState === "visible", () => true);
  const [kept, setKept] = useState<readonly string[]>([]);
  const unread = useMemo(() => unreadForChat(visible, sessionPath), [visible, sessionPath]);
  // Rows already shown stay (read, muted) until dismissed; a newly arrived one joins them.
  const rows = useMemo(() => {
    const ids = [...kept];
    for (const item of unread) if (!ids.includes(item.notificationId)) ids.push(item.notificationId);
    return ids
      .map((id) => visible.find((item) => item.notificationId === id))
      .filter((item): item is InboxItem => item !== undefined && item.sessionPath === sessionPath)
      .slice(0, 3);
  }, [kept, unread, visible, sessionPath]);
  const shownIds = useMemo(() => rows.map((row) => row.notificationId), [rows]);
  useEffect(() => {
    setKept((previous) => (previous.join("\n") === shownIds.join("\n") ? previous : shownIds));
  }, [shownIds]);
  useEffect(() => setKept([]), [sessionPath]);
  useSeenRows(inbox, shownIds, appVisible && screenActive, state.canMutate);
  if (rows.length === 0) return null;
  return (
    <ul aria-label="Notifications for this chat" data-testid="chat-inbox-strip" className="mx-3 mb-1 flex shrink-0 list-none flex-col gap-1 p-0">
      {rows.map((row) => {
        const question = questionState(row, sessions);
        return (
          <li
            key={row.notificationId}
            data-testid="chat-inbox-row"
            data-id={row.notificationId}
            data-read={row.read}
            className="flex min-h-11 items-center gap-2 rounded-xl border border-hairline bg-surface-2 py-1 pl-3.5 pr-1 text-meta text-foreground"
          >
            <StatusDot tone={row.kind === "needs_input" ? "warning" : "unread"} size={8} />
            <span className="min-w-0 flex-1">
              <span className="font-medium">{kindLabel(row.kind)}</span>
              {row.body ? <span className="text-muted-foreground"> · {row.body}</span> : null}
              {question === "open" ? <span className="sr-only">. Still waiting for your answer</span> : null}
              {row.read ? <span className="sr-only">. Read</span> : null}
            </span>
            {state.canMutate === true ? (
              <button
                type="button"
                aria-label={`Dismiss ${kindLabel(row.kind).toLowerCase()} notification`}
                data-testid="chat-inbox-dismiss"
                onClick={() => inbox.dismiss([row.notificationId])}
                className="relative flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground after:absolute after:-inset-1.5 after:content-[''] active:bg-surface-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
