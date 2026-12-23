import { useMemo } from "react";

import { toCheck, type InboxItem } from "@/domain/notification-inbox";
import type { OmpSessionController } from "@/runtime/omp-session-controller";
import { isDirectorSessionPath } from "../director/director-state";
import { useInbox } from "../inbox/use-inbox";
import { useApprovedIds, useDeletedPaths } from "../sessions/pending-delete";
import { sessionStatus } from "../session-status";
import { useStoreValue } from "../store-hooks";

/**
 * Finished work nobody has approved yet, newest first. A chat whose agent works
 * again has nothing finished: the daemon tells of that only with the turn's end.
 * Director only answers, so it is never on the list.
 */
export function useToCheck(controller: OmpSessionController): InboxItem[] {
  const { state } = useInbox(controller);
  const approved = useApprovedIds();
  const deleted = useDeletedPaths();
  // A string, so that a listing that changes nothing here draws nothing.
  const working = useStoreValue(controller.getStore(), (store) => store.sessions.filter((row) => sessionStatus(row) === "working").map((row) => row.path).join("\n"));
  return useMemo(() => {
    const busy = new Set(working.split("\n"));
    return toCheck(state.items, state.pending, approved)
      .filter(({ sessionPath }) => !isDirectorSessionPath(sessionPath) && !deleted.has(sessionPath) && !busy.has(sessionPath));
  }, [state.items, state.pending, approved, deleted, working]);
}
