/** The sheets for a side question, a goal and a loop. */
import { useCallback, useState } from "react";

import { readPairingToken } from "../../platform/browser-storage";
import type { OmpSessionController } from "../../runtime/omp-session-controller";
import type { OmpStoreApi } from "../../runtime/omp-store";
import { DaemonApi } from "../../runtime/rpc-client";
import { LazyMount } from "../ui/LazyMount";
import { retryableLazy as lazy } from "../ui/retryable-lazy";

// Dynamic on purpose: a static import would put the sheet in the chat's first load (scripts/deploy/verify-perf.mjs).
const LazyBtwSheet = lazy(async () => {
  const module = await import("./BtwSheet");
  return { default: module.BtwSheet };
});
const LazyLoopSheet = lazy(async () => ({ default: (await import("./LoopSheet")).LoopSheet }));
const LazyGoalSheet = lazy(async () => {
  const module = await import("./GoalSheet");
  return { default: module.GoalSheet };
});

export type SideSheets = ReturnType<typeof useSideSheets>;

export function useSideSheets(controller: OmpSessionController, store: OmpStoreApi, sessionPath: string | null, pauseLoop: () => Promise<void>) {
  // Side question sheet; `question` prefills (and asks) a typed `/btw …`.
  const [btwSeed, setBtwSeed] = useState<{ question: string } | null>(null);
  // Goal sheet; `objective` prefills from a typed `/goal …`.
  const [goalSeed, setGoalSeed] = useState<{ objective: string } | null>(null);
  const [loopOpen, setLoopOpen] = useState(false);
  // `/loop off` ends a loop in any state; a bare `/loop` would start one when none is on.
  const endLoop = useCallback(async () => {
    if (!sessionPath) return;
    await new DaemonApi(readPairingToken() ?? "").runCommand(sessionPath, "/loop off");
    setLoopOpen(false);
  }, [sessionPath]);
  const sheets = (
    <>
      <LazyMount open={btwSeed !== null} onClose={() => setBtwSeed(null)}>
        <LazyBtwSheet
          open={btwSeed !== null}
          onOpenChange={(v) => {
            if (!v) setBtwSeed(null);
          }}
          seed={btwSeed}
          sessionPath={sessionPath}
          controller={controller}
        />
      </LazyMount>
      <LazyMount open={loopOpen} onClose={() => setLoopOpen(false)}>
        <LazyLoopSheet open={loopOpen} onOpenChange={setLoopOpen} store={store} onPause={pauseLoop} onEnd={endLoop} />
      </LazyMount>
      <LazyMount open={goalSeed !== null} onClose={() => setGoalSeed(null)}>
        <LazyGoalSheet
          open={goalSeed !== null}
          onOpenChange={(v) => {
            if (!v) setGoalSeed(null);
          }}
          controller={controller}
          seed={goalSeed?.objective ?? ""}
        />
      </LazyMount>
    </>
  );
  return { setBtwSeed, setGoalSeed, setLoopOpen, sheets };
}
