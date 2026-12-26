/** What was sent from here and where it stands: the outbox laid over the transcript, and the status each of the reader's own rows wears. */
import { useCallback, useMemo, useSyncExternalStore } from "react";

import { projectPendingIntents } from "../../runtime/browser-pending-presentation";
import { usesNativeOutbox } from "../../runtime/native-outbox";
import { getServerSnapshot as getEmptyOutboxSnapshot, subscribe as subscribeOutbox } from "../../runtime/offline-queue";
import { selectIsStale } from "../../runtime/omp-store";
import { writtenAt } from "../../runtime/transcript-record";
import { bindUserRowStatus } from "../../runtime/user-row-status";
import { useStoreValue } from "../store-hooks";
import type { OpenChat } from "./open-chat";

export type PendingSends = ReturnType<typeof usePendingSends>;

export function usePendingSends({ controller, store, sessionPath, messages, turn, bottomDropped, summary }: OpenChat) {
  const readOutboxScope = useCallback(() => controller.getReceiptScope(), [controller]);
  const outboxScope = useSyncExternalStore(subscribeOutbox, readOutboxScope, () => "");
  const readOutbox = useCallback(() => controller.getReceiptScope()
    ? controller.getSavedPrompts() : getEmptyOutboxSnapshot(), [controller]);
  const outbox = useSyncExternalStore(subscribeOutbox, readOutbox, getEmptyOutboxSnapshot);
  const browserPending = !usesNativeOutbox();
  // Held follow-ups belong to their queued chip, including native outbox rows.
  const queuedMessages = useStoreValue(store, (s) => s.queuedMessages);
  // Transcript rows are stamped by the computer's clock, retained sends by
  // this device's; the shift lets the projection compare them.
  const clockShift = outbox.length > 0 ? controller.getClockShift() : 0;
  const queueHeardAt = useStoreValue(store, (s) => outbox.length > 0 ? s.queueHeardAt : 0);
  // Both change when omp takes a message or a turn begins or ends, never with a reply's tokens.
  const waitingSends = useStoreValue(store, (s) => s.transcript.waiting);
  const leftBehind = useStoreValue(store, (s) => s.transcript.left);
  const fileWrittenAt = useStoreValue(store, (s) => outbox.length > 0 ? writtenAt(s.transcript) : 0);
  const busyElsewhere = useStoreValue(store, (s) => s.transcript.asked || s.transcript.live !== null || s.evictedBottom > 0);
  const hasEarlier = useStoreValue(store, (s) => s.historyCursor !== null);
  const isStale = useStoreValue(store, selectIsStale);
  const neverArrived = useStoreValue(store, (s) => s.neverArrived);
  const movedOn = summary?.continuedIn !== undefined;
  const pendingPresentation = useMemo(() => projectPendingIntents(messages, outbox, sessionPath, outboxScope, controller, {
    queued: queuedMessages, queueHeardAt, clockShift, writtenAt: fileWrittenAt, isStale, waiting: waitingSends, left: leftBehind, busy: busyElsewhere, isIdle: turn === "idle", hasEarlier, hasLater: bottomDropped, neverArrived, movedOn,
  }), [messages, outbox, sessionPath, outboxScope, controller, queuedMessages, queueHeardAt, clockShift, fileWrittenAt, isStale, waitingSends, leftBehind, busyElsewhere, turn, hasEarlier, bottomDropped, neverArrived, movedOn]);
  // Outbox status binds to user rows by command id where the row is our own
  // echo, and pairs newest-first by text (or image count) otherwise.
  const userRowStatus = useMemo(
    () => bindUserRowStatus(messages, outbox, sessionPath, browserPending, queuedMessages),
    [messages, outbox, sessionPath, browserPending, queuedMessages],
  );
  return {
    outbox,
    queued: queuedMessages,
    shownMessages: pendingPresentation.messages,
    pending: pendingPresentation.pending,
    localEntries: pendingPresentation.localEntries,
    userRowStatus,
  };
}
