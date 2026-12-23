/** Stopping the turn, and what a screen reader is told when one ends. */
import { useCallback, useEffect, useRef, useState } from "react";

import { haptic } from "../../platform/haptic";
import type { OmpSessionController } from "../../runtime/omp-session-controller";
import type { OmpStoreApi } from "../../runtime/omp-store";
import { getDraftNamespace } from "../composer/use-draft";
import { restoreWithdrawnDraft } from "../composer/withdrawn-draft";
import { isDirectorSessionPath } from "../director/director-state";
import { showToast } from "../Notices";

export type TurnStop = ReturnType<typeof useTurnStop>;

export function useTurnStop(
  controller: OmpSessionController,
  store: OmpStoreApi,
  sessionPath: string | null,
  agentWorking: boolean,
  refreshDirector: (() => Promise<void>) | undefined,
) {
  // The composer's Stop, also offered by a running agent command (BashTool):
  // queued messages omp withdraws come back to this chat's composer.
  const [stopping, setStopping] = useState(false);
  const stopTurn = useCallback(async () => {
    if (!sessionPath) return;
    haptic("medium");
    stoppedByUser.current = true;
    setStopping(true);
    try {
      await controller.abortTurn(sessionPath, async (withdrawn, destination) => {
        const notice = await restoreWithdrawnDraft(destination.sessionPath, withdrawn, destination.namespace);
        if (notice && controller.getStore().getState().sessionPath === destination.sessionPath
          && getDraftNamespace() === destination.namespace) showToast(notice);
      });
    } catch (error) {
      setStopping(false);
      throw error;
    }
  }, [controller, sessionPath]);
  // The composer's Stop owns a `stopping` state: a tap used to give only a
  // haptic, the button looked unchanged until the turn ended, and a failed
  // stop was swallowed.
  const runStopRef = useRef<() => void>(() => undefined);
  const runStop = useCallback(() => {
    if (stopping) return;
    stopTurn().catch(() => {
      showToast("Couldn’t stop the agent.", "error", { label: "Try again", onClick: () => runStopRef.current() });
    });
  }, [stopTurn, stopping]);
  runStopRef.current = runStop;
  useEffect(() => {
    if (!agentWorking) setStopping(false);
  }, [agentWorking]);
  useEffect(() => setStopping(false), [sessionPath]);
  // Screen-reader turn announcement. The store has no aborted flag, so Stop (this
  // callback) is the source for "stopped". Only a running->idle edge on the SAME
  // session announces, so opening or switching a chat stays silent.
  const [turnAnnouncement, setTurnAnnouncement] = useState("");
  const stoppedByUser = useRef(false);
  const turnSeen = useRef({ path: sessionPath, working: agentWorking });
  useEffect(() => {
    const prev = turnSeen.current;
    turnSeen.current = { path: sessionPath, working: agentWorking };
    if (prev.path !== sessionPath || (!prev.working && agentWorking)) {
      stoppedByUser.current = false;
      setTurnAnnouncement("");
    } else if (prev.working && !agentWorking) {
      setTurnAnnouncement(stoppedByUser.current ? "Response stopped" : "Response complete");
      stoppedByUser.current = false;
      // Refresh on the turn edge, not on every Director context update.
      // Each response replaces the fleet object and used to start another GET.
      if (isDirectorSessionPath(sessionPath)) void refreshDirector?.();
    }
  }, [sessionPath, agentWorking, refreshDirector]);
  // Between repeats there is no turn whose end would clear the Stop button.
  const pauseLoop = useCallback(async () => {
    await stopTurn();
    if (!store.getState().agentWorking) setStopping(false);
  }, [stopTurn, store]);
  return { stopping, setStopping, stoppedByUser, stopTurn, run: runStop, pauseLoop, announcement: turnAnnouncement };
}
