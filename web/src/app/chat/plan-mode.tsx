/** Plan mode of the open chat: reading it, switching it, and asking which way when the phone does not know. */
import { useCallback, useState } from "react";
import { Button } from "@/components/ui/button";

import { readPairingToken } from "../../platform/browser-storage";
import type { OmpSessionController } from "../../runtime/omp-session-controller";
import type { OmpStoreApi } from "../../runtime/omp-store";
import { planToggleTarget, type PlanModeState } from "../../runtime/plan-state";
import { DaemonApi } from "../../runtime/rpc-client";
import { showErrorToast, showToast } from "../Notices";
import { useStoreValue } from "../store-hooks";
import { BottomSheet, SheetFooter } from "../ui/Sheet";

export type PlanMode = ReturnType<typeof usePlanMode>;

export function usePlanMode(controller: OmpSessionController, store: OmpStoreApi, sessionPath: string | null) {
  // `/plan`, its palette row and the settings switch all land here: plan mode
  // toggles through the daemon's `plan_mode`, never as text the model reads.
  // The tap-time session is captured so a reply cannot land on another chat.
  const setPlanMode = useCallback(async (enabled: boolean): Promise<PlanModeState> => {
    if (!sessionPath) throw new Error("Open the conversation first.");
    const target = sessionPath;
    const state = await new DaemonApi(readPairingToken() ?? "").setPlanMode(target, enabled);
    controller.applyPlanModeReply(target, state);
    return state;
  }, [controller, sessionPath]);
  // The session a bare `/plan` is asking about, while plan mode is unknown.
  const [planAskPath, setPlanAskPath] = useState<string | null>(null);
  const togglePlanMode = useCallback(async (enabled?: boolean): Promise<void> => {
    if (!sessionPath) {
      showToast("No session open", "error");
      return;
    }
    const target = planToggleTarget(store.getState().planMode, enabled);
    if (target === null) {
      setPlanAskPath(sessionPath);
      return;
    }
    try {
      const state = await setPlanMode(target);
      showToast(state.enabled ? "Plan mode on" : "Plan mode off");
    } catch (e) {
      showErrorToast(e);
    }
  }, [sessionPath, setPlanMode, store]);
  const planOn = useStoreValue(store, (s) => s.planMode?.enabled === true);
  const sheet = (
    <BottomSheet
      open={planAskPath !== null && planAskPath === sessionPath}
      onOpenChange={(open) => { if (!open) setPlanAskPath(null); }}
      title="Plan mode"
      hideClose
      footer={
        <SheetFooter>
          <Button variant="primary" data-testid="plan-ask-on" onClick={() => { setPlanAskPath(null); void togglePlanMode(true); }}>
            Turn plan mode on
          </Button>
          <Button variant="secondary" data-testid="plan-ask-off" onClick={() => { setPlanAskPath(null); void togglePlanMode(false); }}>
            Turn plan mode off
          </Button>
          <Button variant="ghost" onClick={() => setPlanAskPath(null)}>
            Cancel
          </Button>
        </SheetFooter>
      }
    >
      <p className="pb-2 text-ui text-muted-foreground">
        The phone hasn't read far enough back in this conversation to know whether plan mode is on.
      </p>
    </BottomSheet>
  );
  return { on: planOn, set: setPlanMode, toggle: togglePlanMode, sheet };
}
