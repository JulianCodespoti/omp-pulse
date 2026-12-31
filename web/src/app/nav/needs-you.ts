import { useMemo, useSyncExternalStore } from "react";

import type { OmpSessionSummary } from "../../domain/protocol";
import { sendNotes } from "../../platform/chat-directory";
import { getServerSnapshot, getSnapshot, subscribe } from "../../runtime/offline-queue";
import type { OmpSessionController } from "../../runtime/omp-session-controller";
import { sessionStatus } from "../session-status";
import { useStoreValue } from "../store-hooks";
import { useListedAlone } from "./list-scope";
import { useKnownComputers } from "./other-chats";

/** Count both badges together. A new token in the open chat wakes the store
 * subscription too, but it doesn't usually change the listing. */
export function useActivityElsewhere(controller: OmpSessionController, currentPath: string | null) {
  const computers = useKnownComputers();
  const alone = useListedAlone();
  const outbox = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const select = useMemo(() => {
    const notes = sendNotes(outbox);
    let previous: readonly OmpSessionSummary[] | undefined;
    let counts = { needYou: 0, running: 0 };
    return ({ sessions }: { sessions: readonly OmpSessionSummary[] }) => {
      if (sessions === previous) return counts;
      let needYou = 0, running = 0;
      function count(chat: OmpSessionSummary, awaiting?: ReadonlySet<string>, sends = notes) {
        // Both badges outrank unread. Explicitly pass no seen marker so idle
        // rows don't read localStorage, even when the drawer is closed.
        const status = sends.get(chat.path) === "review" ? "needs-you" : sessionStatus(chat, awaiting, null);
        if (status === "needs-you") needYou++;
        if (status === "working") running++;
      }
      for (const chat of sessions) if (chat.path !== currentPath) count(chat);
      if (!alone) {
        for (const computer of computers) {
          if (computer.state !== "online" && computer.state !== "checking") continue;
          for (const chat of computer.chats) count(chat, computer.awaiting, computer.sends);
        }
      }
      previous = sessions;
      // useSyncExternalStore needs the same snapshot while both totals stand.
      if (needYou !== counts.needYou || running !== counts.running) counts = { needYou, running };
      return counts;
    };
  }, [currentPath, computers, alone, outbox]);
  return useStoreValue(controller.getStore(), select);
}
