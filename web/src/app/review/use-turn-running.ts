import { useSyncExternalStore } from "react";

import type { CommentHost } from "@/app/comments/comment-host";
import { selectSessionTurn } from "@/runtime/omp-store";

const silent = () => () => undefined;

/** Whether omp works in the chat that comments go to, for a viewer that stays open after it has sent. */
export function useTurnRunning(host: CommentHost | null): boolean {
  const store = host?.controller?.getStore();
  const read = () => (host && store ? selectSessionTurn(store.getState(), host.session) === "running" : false);
  return useSyncExternalStore(store?.subscribe ?? silent, read, read);
}
