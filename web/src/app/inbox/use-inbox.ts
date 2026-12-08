import { useMemo, useSyncExternalStore } from "react";

import type { InboxItem } from "../../domain/notification-inbox";
import type { OmpSessionSummary } from "../../domain/protocol";
import type { OmpSessionController } from "../../runtime/omp-session-controller";
import type { InboxSnapshotState, NotificationInbox } from "../../runtime/notification-inbox";
import { sessionStatus } from "../session-status";

export interface InboxView {
  inbox: NotificationInbox;
  state: InboxSnapshotState;
  /** Undismissed, newest first, bounded. Owed acknowledgements already applied. */
  visible: InboxItem[];
  unread: number;
}

/** This computer's inbox for the open credential. Re-renders only when it changes. */
export function useInbox(controller: OmpSessionController): InboxView {
  const inbox = controller.notificationInbox;
  const state = useSyncExternalStore(inbox.subscribe, inbox.getSnapshot, inbox.getSnapshot);
  const view = useMemo(() => inbox.view(), [inbox, state]);
  return { inbox, state, visible: view.visible, unread: view.unread };
}

/**
 * Whether the question behind a `needs_input` notification is still waiting,
 * from the conversation's own listing row and never from the notification:
 * reading or dismissing it does not answer it, and answering it elsewhere
 * does not read it. `unknown` when the listing does not hold the chat.
 */
export function questionState(
  item: Pick<InboxItem, "kind" | "sessionPath">,
  sessions: readonly OmpSessionSummary[],
): "open" | "closed" | "unknown" | null {
  if (item.kind !== "needs_input") return null;
  const session = sessions.find((row) => row.path === item.sessionPath);
  if (!session) return "unknown";
  return session.pendingAsk || sessionStatus(session) === "needs-you" ? "open" : "closed";
}
