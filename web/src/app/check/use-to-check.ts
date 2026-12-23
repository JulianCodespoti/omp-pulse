import { useMemo } from "react";

import { toCheck, type InboxItem } from "@/domain/notification-inbox";
import type { OmpSessionController } from "@/runtime/omp-session-controller";
import { isDirectorSessionPath } from "../director/director-state";
import { useInbox } from "../inbox/use-inbox";
import { useApprovedIds, useDeletedPaths } from "../sessions/pending-delete";

/** Finished work nobody has approved yet, newest first. Director only answers, so it is never on the list. */
export function useToCheck(controller: OmpSessionController): InboxItem[] {
  const { state } = useInbox(controller);
  const approved = useApprovedIds();
  const deleted = useDeletedPaths();
  return useMemo(
    () => toCheck(state.items, state.pending, approved).filter((item) => !isDirectorSessionPath(item.sessionPath) && !deleted.has(item.sessionPath)),
    [state.items, state.pending, approved, deleted],
  );
}
