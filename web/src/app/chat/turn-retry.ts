/** Running a failed turn again, and giving up the retry omp makes by itself. */
import { useCallback, useMemo, useRef } from "react";

import { failedTurnToRetry } from "../../domain/failed-turn";
import type { UiMessage } from "../../domain/messages";
import { canCancelRetry } from "../../domain/run-status";
import { haptic } from "../../platform/haptic";
import type { OmpSessionController } from "../../runtime/omp-session-controller";
import { selectSessionAuthority, type OmpStoreApi } from "../../runtime/omp-store";
import { deliveryFailed } from "../../runtime/receipt-outcome";
import { showErrorToast, showToast } from "../Notices";
import { UNCERTAIN_SEND_TOAST } from "../send-copy";
import { useStoreValue } from "../store-hooks";

export type TurnRetry = ReturnType<typeof useTurnRetry>;

/**
 * @param atHead the newest rows are held, so the newest failure is known
 * @param capped a spending cap stopped the turn: running it again meets the same cap
 */
export function useTurnRetry(
  controller: OmpSessionController,
  store: OmpStoreApi,
  sessionPath: string | null,
  shownMessages: UiMessage[],
  atHead: boolean,
  capped: boolean,
) {
  const autoRetry = useStoreValue(store, (state) => state.autoRetry);
  const retryCancellable = useStoreValue(store, (state) => canCancelRetry(selectSessionAuthority(state, state.sessionPath ?? "")?.owner.kind));
  const cancelRetry = useCallback(async () => {
    try {
      const refusal = await controller.abortRetry();
      if (refusal) showToast(refusal, "error");
    } catch {
      showToast("Couldn't cancel the retry", "error");
    }
  }, [controller]);
  // Only the newest failed turn offers Retry, and only until something newer
  // (including the retry's own echo) lands after it.
  const failedTurn = useMemo(() => capped || !atHead ? null : failedTurnToRetry(shownMessages), [capped, atHead, shownMessages]);
  const retryingRef = useRef(false);
  const retryPrompt = useCallback(async (prompt: UiMessage) => {
    // One tap, one re-run: the echo removes the action, but not before the
    // durable save resolves, so a quick second tap must not send again.
    if (!sessionPath || retryingRef.current) return;
    retryingRef.current = true;
    haptic("light");
    try {
      const receipt = await controller.retryFailedTurn(prompt, sessionPath);
      if (receipt?.state === "uncertain") showToast(UNCERTAIN_SEND_TOAST, "warn");
      else if (receipt && deliveryFailed(receipt)) showErrorToast(receipt.error);
    } catch (e) {
      showErrorToast(e);
    } finally {
      retryingRef.current = false;
    }
  }, [controller, sessionPath]);
  const handleRetry = useCallback(() => {
    if (failedTurn) return retryPrompt(failedTurn.prompt);
  }, [failedTurn, retryPrompt]);
  return { failedTurn, retryPrompt, handleRetry, autoRetry, cancelRetry: retryCancellable ? cancelRetry : undefined };
}
