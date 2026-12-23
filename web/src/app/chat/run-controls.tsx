/**
 * What can be done to the run of the open chat besides sending and stopping: going on where it stopped, sending omp's own queue
 * now, and picking up (or letting go of) a turn that something cut off.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { TimelineItem } from "../../domain/timeline";
import { readPairingToken } from "../../platform/browser-storage";
import { selectSessionAuthority, type OmpStore } from "../../runtime/omp-store";
import { DaemonApi, type RunControls as DaemonRunControls } from "../../runtime/rpc-client";
import { showErrorToast, showToast } from "../Notices";
import { UNCERTAIN_SEND_TOAST } from "../send-copy";
import { markInterruptionHandled, sessionInterruption } from "../session-format";
import { useStoreValue } from "../store-hooks";
import { InterruptedBanner } from "./InterruptedBanner";
import type { OpenChat } from "./open-chat";
import type { TurnStop } from "./turn-stop";

export type RunControls = ReturnType<typeof useRunControls>;

export function useRunControls(
  {
    controller, store, sessionPath, summary, messages, turn, agentWorking, sendAllowed, stopAllowed, canQueue, connection,
    ownerKind, openGeneration, captureVisit,
  }: OpenChat,
  { stopping, stoppedByUser }: TurnStop,
  timeline: TimelineItem[],
  queuedMessages: OmpStore["queuedMessages"],
  unreachable: boolean,
  hasExtensionDialog: boolean,
  compacting: boolean,
) {
  // A turn a kill cut off: offered back (Continue) until the user acts on it
  // or a new turn starts. Acting is remembered locally so the cached list
  // cannot bring the notice back for a few seconds.
  const [, setInterruptionHandledTick] = useState(0);
  const interruption = sessionInterruption(summary);
  const runOwnerEpoch = useStoreValue(store, (state) => {
    const owner = selectSessionAuthority(state, state.sessionPath ?? "");
    return owner?.confidence === "confirmed" && owner.connection === "connected" ? owner.bindingEpoch : null;
  });
  const runOwner = connection === "open" && !unreachable && runOwnerEpoch !== null &&
    (ownerKind === "child" || ownerKind === "bridge") ? ownerKind : null;
  const runDaemon = useStoreValue(store, (state) =>
    selectSessionAuthority(state, state.sessionPath ?? "")?.daemonInstanceId);
  const runToken = readPairingToken();
  const runVisit = useMemo(
    () => ({ sessionPath, owner: runOwner, token: runToken }),
    [sessionPath, runOwner, runToken, runOwnerEpoch, runDaemon, openGeneration],
  );
  const currentRunVisit = useRef(runVisit);
  currentRunVisit.current = runVisit;
  const [runState, setRunState] = useState<{ visit: typeof runVisit; controls: DaemonRunControls | null }>();
  const runControls = runState?.visit === runVisit ? runState.controls : null;
  useEffect(() => {
    const { sessionPath, owner, token } = runVisit;
    if (!sessionPath || !owner) return;
    const request = new AbortController();
    void new DaemonApi(token).getRunControls(sessionPath, owner, request.signal).then(
      (controls) => {
        if (!request.signal.aborted) setRunState({ visit: runVisit, controls });
      },
      () => {
        if (!request.signal.aborted) setRunState({ visit: runVisit, controls: null });
      },
    );
    // Whether there is anything to resume can change when the first turn ends.
    return () => request.abort();
  }, [runVisit, turn]);
  // Child RPC reports a message count, not resumability. An injected-only
  // transcript can have a count without a conversation for omp to continue.
  const childResumeContext = useMemo(() =>
    runOwner === "child" && runControls?.resume === true && (
      messages.some((message) => message.role === "user" && Boolean(message.sourceEntryId)) ||
      timeline.some((item) => item.kind === "marker" &&
        (item.key.startsWith("marker:compaction:") || item.key.startsWith("marker:branch:")))
    ), [runOwner, runControls?.resume, messages, timeline]);
  const canResume = runControls?.resume === true && (runOwner === "bridge" || childResumeContext) &&
    turn === "idle" && sendAllowed && !hasExtensionDialog && !compacting;
  const canDeliverQueue = runControls?.deliverQueue === true && agentWorking &&
    stopAllowed && !hasExtensionDialog && canQueue !== false &&
    (queuedMessages.steering.length > 0 || queuedMessages.followUp.length > 0);
  const [runPending, setRunPending] = useState<typeof runVisit | null>(null);
  const runRequest = useRef<{ visit: typeof runVisit } | null>(null);
  const runNativeControl = useCallback(async (action: "continue" | "deliverQueue"): Promise<boolean> => {
    if (!runVisit.sessionPath || runRequest.current?.visit === runVisit) return false;
    if (action === "continue" ? !canResume : !canDeliverQueue || stopping) return false;
    const request = { visit: runVisit };
    runRequest.current = request;
    const current = () => currentRunVisit.current === runVisit && runVisit.token === readPairingToken();
    setRunPending(runVisit);
    try {
      const api = new DaemonApi(runVisit.token);
      if (action === "continue") await api.resume(runVisit.sessionPath);
      else {
        stoppedByUser.current = true;
        if (!await api.abortAndDeliverQueue(runVisit.sessionPath)) {
          if (current()) {
            stoppedByUser.current = false;
            showToast("There is no longer a queued message waiting to run.");
          }
          return false;
        }
      }
      return current();
    } catch (error) {
      if (current()) {
        if (action === "deliverQueue") stoppedByUser.current = false;
        showErrorToast(error);
      }
      return false;
    } finally {
      if (runRequest.current === request) {
        runRequest.current = null;
        setRunPending(null);
      }
    }
  }, [runVisit, canResume, canDeliverQueue, stopping]);
  const canContinueInterrupted = sendAllowed && !compacting && !hasExtensionDialog &&
    runPending !== runVisit && (runOwner === null || (turn === "idle" && runState?.visit === runVisit));
  const continueInterrupted = useCallback(async () => {
    if (!sessionPath || !interruption || !canContinueInterrupted) return;
    const current = captureVisit();
    try {
      if (canResume) {
        if (!await runNativeControl("continue")) return;
      } else {
        // Older or cold owners cannot advertise resume; keep the explicit
        // recovery prompt, never retry with text after a native dispatch.
        const receipt = await controller.sendPrompt("Continue", [], sessionPath);
        if (!current()) return;
        if (receipt?.state === "failed") {
          showErrorToast(receipt.error);
          return;
        }
        if (receipt?.state === "uncertain") showToast(UNCERTAIN_SEND_TOAST, "warn");
      }
      markInterruptionHandled(sessionPath, interruption);
      setInterruptionHandledTick((n) => n + 1);
    } catch (e) {
      if (current()) showErrorToast(e);
    }
  }, [controller, interruption, sessionPath, canResume, canContinueInterrupted, runNativeControl, captureVisit]);
  const dismissInterrupted = useCallback(async () => {
    if (!sessionPath || !interruption) return;
    try {
      await controller.dismissInterruption(sessionPath);
      markInterruptionHandled(sessionPath, interruption);
      setInterruptionHandledTick((n) => n + 1);
    } catch (e) {
      showErrorToast(e);
    }
  }, [controller, interruption, sessionPath]);
  const runBusy = runPending === runVisit;
  return {
    interruption,
    runOwner,
    runVisit,
    runBusy,
    /** The composer's button for the run, when it has one. */
    runAction: canDeliverQueue && !stopping ? {
      kind: "deliverQueue" as const,
      onClick: () => void runNativeControl("deliverQueue"),
      pending: runBusy,
    } : canResume && !interruption ? {
      kind: "continue" as const,
      onClick: () => void runNativeControl("continue"),
      pending: runBusy,
    } : undefined,
    banner: interruption ? (
      <InterruptedBanner
        interruption={interruption}
        canSend={canContinueInterrupted}
        onContinue={continueInterrupted}
        onDismiss={dismissInterrupted}
      />
    ) : null,
  };
}
