import { useEffect, useState } from "react";

import { readPairingToken } from "@/platform/browser-storage";
import type { PreviewServer } from "@/runtime/api-types";
import { DaemonApi } from "@/runtime/rpc-client";
import { selectActivity, selectSessionTurn, type OmpStoreApi } from "@/runtime/omp-store";
import { useStoreValue } from "@/app/store-hooks";

/**
 * A server that was just started needs a moment until it listens, and a slow one some more.
 * One on a port that the system picked is offered the second time (`STAYS` in servers.rs).
 */
const ASK_AFTER_MS = [500, 5000];
const AT_ONCE = [0];

/**
 * The pages that dev servers on the computer show, this chat's own first. Asked
 * for when `when` changes, and never on a clock: a phone at rest is silent.
 */
export function usePreviewServers(session: string | null, when: unknown, after = AT_ONCE): readonly PreviewServer[] {
  const [found, setFound] = useState<{ session: string; servers: readonly PreviewServer[] } | null>(null);
  useEffect(() => {
    if (!session) return;
    const abort = new AbortController();
    const ask = async () => {
      try {
        const servers = await new DaemonApi(readPairingToken()).previewServers(session, abort.signal);
        if (!abort.signal.aborted) setFound({ session, servers: servers.filter((server) => server.page) });
      } catch {
        // Asked again at the next step. What was there stays offered: opening it says what is wrong.
      }
    };
    const timers = after.map((ms) => window.setTimeout(() => void ask(), ms));
    return () => {
      abort.abort();
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [session, when, after]);
  return found && found.session === session ? found.servers : [];
}

/** The dev servers of the open chat, looked for again after each command of its agent and at the end of a turn. */
export function useChatPreviews(store: OmpStoreApi, session: string | null): readonly PreviewServer[] {
  const step = useStoreValue(store, (state) => {
    if (!session) return "";
    const now = selectActivity(state, session);
    return now?.tool === "bash" ? `command ${now.tools}` : selectSessionTurn(state, session);
  });
  const servers = usePreviewServers(session, step, ASK_AFTER_MS);
  return servers.filter((server) => server.mine);
}
