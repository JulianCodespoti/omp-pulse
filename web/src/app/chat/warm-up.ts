/** What is fetched ahead while the open chat is idle, so that the next tap does not wait for it. */
import { useEffect } from "react";
import { preloadCodePlugin } from "@/components/markdown";
import { getPerformance, usePerformance } from "@/platform/performance";

import { readPairingToken } from "../../platform/browser-storage";
import { peekResource, resourceKeys, seedResource } from "../../runtime/resource-cache";
import { DaemonApi } from "../../runtime/rpc-client";
import { LazySessionSettingsSheet } from "./SessionControls";

export function useChunkWarmUp(): void {
  // Pre-warm the Shiki syntax-highlighting chunk during idle time once the chat
  // has painted (skipped in Data Saver so metered links never fetch it early).
  useEffect(() => {
    if (!getPerformance().profile.preloadChunks) return;
    const win = window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void };
    const warm = () => {
      preloadCodePlugin();
      void LazySessionSettingsSheet.preload().catch(() => undefined);
    };
    if (typeof win.requestIdleCallback === "function") {
      const id = win.requestIdleCallback(warm, { timeout: 2500 });
      return () => win.cancelIdleCallback?.(id);
    }
    const timer = window.setTimeout(warm, 1200);
    return () => window.clearTimeout(timer);
  }, []);
}

/** The reads the workspace and the model picker start with. */
export function useWarmUpReads(sessionPath: string | null): void {
  // Require dwell time *before* asking for idle time. An idle callback can
  // otherwise fire between rapid swipes, launching reads for every chat.
  const warmupLevel = usePerformance().level;
  useEffect(() => {
    if (!sessionPath) return;
    if (warmupLevel === "saver") return;
    const token = readPairingToken();
    if (!token) return;
    const controller = new AbortController();
    const run = () => {
      if (controller.signal.aborted || document.hidden || readPairingToken() !== token) return;
      const api = new DaemonApi(token);
      if (!peekResource(token, resourceKeys.files(sessionPath, ""))) {
        const qs = new URLSearchParams({ session: sessionPath });
        void api
          .fetchJson<{ ok: boolean; cwd?: string; entries?: unknown[] }>(`/api/files?${qs}`, {
            signal: controller.signal,
          })
          .then((body) => {
            if (!controller.signal.aborted && Array.isArray(body.entries)) {
              seedResource(token, resourceKeys.files(sessionPath, ""), {
                cwd: typeof body.cwd === "string" ? body.cwd : "",
                entries: body.entries,
              });
            }
          })
          .catch(() => undefined);
      }
      if (warmupLevel === "max" && !peekResource(token, resourceKeys.changes(sessionPath))) {
        void api
          .getChanges(sessionPath, controller.signal)
          .then((data) => {
            if (!controller.signal.aborted) {
              seedResource(token, resourceKeys.changes(sessionPath), data);
            }
          })
          .catch(() => undefined);
      }
      if (!peekResource(token, resourceKeys.models())) {
        void api
          .getAvailableModels(sessionPath, controller.signal, true)
          .then((models) => {
            if (!controller.signal.aborted && models.length > 0) {
              seedResource(token, resourceKeys.models(), models, { persist: true });
            }
          })
          .catch(() => undefined);
      }
    };
    let idle: number | undefined;
    const timer = window.setTimeout(() => {
      if (typeof window.requestIdleCallback === "function") idle = window.requestIdleCallback(run, { timeout: 2500 });
      else run();
    }, 800);
    return () => {
      window.clearTimeout(timer);
      if (idle !== undefined) window.cancelIdleCallback(idle);
      controller.abort();
    };
  }, [sessionPath, warmupLevel]);
}
