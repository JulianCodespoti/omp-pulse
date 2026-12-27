import { useSyncExternalStore } from "react";
import { sendNotes } from "../../platform/chat-directory";
import { getSnapshot, subscribe } from "../../runtime/offline-queue";
import type { OmpSessionController } from "../../runtime/omp-session-controller";
import { sessionStatus } from "../session-status";
import { useStoreValue } from "../store-hooks";
import { useListedAlone } from "./list-scope";
import { statusOn, useKnownComputers } from "./other-chats";

/** The chats of the other computers in this state, where the list holds those as well. */
function useOnOthers(status: "needs-you" | "working"): number {
  const computers = useKnownComputers();
  if (useListedAlone()) return 0;
  return computers.reduce((n, computer) => computer.state === "online" || computer.state === "checking"
    ? n + computer.chats.filter((chat) => statusOn(chat, computer, undefined) === status).length : n, 0);
}

/**
 * How many chats other than the open one are waiting on the user. Counted from
 * the store's session listing with the same status the drawer rows and the
 * Sessions list use, so the ≡ badge and the drawer's "Needs you" never disagree.
 * Returns a number so the selector is a stable primitive for the subscription.
 */
export function useNeedsYouElsewhere(controller: OmpSessionController, currentPath: string | null): number {
  const notes = sendNotes(useSyncExternalStore(subscribe, getSnapshot));
  return useOnOthers("needs-you") + useStoreValue(controller.getStore(), (state) =>
    state.sessions.reduce((n, session) => n + (session.path !== currentPath && (notes.get(session.path) === "review" || sessionStatus(session) === "needs-you") ? 1 : 0), 0));
}

/** How many chats other than the open one are actively working right now. */
export function useWorkingElsewhere(controller: OmpSessionController, currentPath: string | null): number {
  return useOnOthers("working") + useStoreValue(controller.getStore(), (state) =>
    state.sessions.reduce((n, session) => n + (session.path !== currentPath && sessionStatus(session) === "working" ? 1 : 0), 0));
}
