/** Answering the newest prompt again, with the same model or with one picked for it. The chat's model picker is here for that. */
import { useCallback, useMemo, useRef } from "react";

import type { UiMessage } from "../../domain/messages";
import { planRedo } from "../../domain/turn-redo";
import { readPairingToken } from "../../platform/browser-storage";
import { haptic } from "../../platform/haptic";
import type { LinkIndicator } from "../../runtime/link-indicator";
import { loadMessageImages } from "../../runtime/message-images";
import { selectCanRetryInPlace } from "../../runtime/omp-store";
import { DaemonApi } from "../../runtime/rpc-client";
import { redoTurn } from "../../runtime/turn-redo";
import { showErrorToast, showToast } from "../Notices";
import { ModelPicker } from "../sessions/ModelPicker";
import { useStoreValue } from "../store-hooks";
import { LazyMount } from "../ui/LazyMount";
import type { ContextFigures } from "./context-figures";
import type { OpenChat } from "./open-chat";

export type TurnRedo = ReturnType<typeof useTurnRedo>;

export function useTurnRedo(
  { controller, store, sessionPath, summary, sendAllowed, captureVisit }: OpenChat,
  shownMessages: UiMessage[],
  atHead: boolean,
  liveEdge: boolean,
  link: LinkIndicator,
  pickerModelHint: ContextFigures["pickerHint"],
  modelPickerOpen: boolean,
  setModelPickerOpen: (open: boolean) => void,
) {
  const canWriteInPlace = useStoreValue(store, selectCanRetryInPlace);
  const redoPlan = useMemo(
    () => planRedo(shownMessages, { atHead, running: liveEdge, sendAllowed, offline: link.kind !== "ok", canWriteInPlace }),
    [shownMessages, atHead, liveEdge, sendAllowed, link.kind, canWriteInPlace],
  );
  const redoBusy = useRef(false);
  const tryAgain = useCallback(async () => {
    if (!redoPlan || redoPlan.disabled || !sessionPath || redoBusy.current) return;
    redoBusy.current = true;
    const current = captureVisit();
    haptic("light");
    try {
      const authed = readPairingToken() ?? "";
      // Recover the photos before cutting anything: a missing one must abort, not lose the turn.
      const images = await loadMessageImages(redoPlan.prompt, (path) => fetch(path, { headers: authed ? { Authorization: `Bearer ${authed}` } : {} }));
      const state = store.getState();
      if (!current() || state.evictedBottom || state.isOpening || state.staleHistory || state.agentWorking) return;
      const latest = state.messages.findLast(message => message.role === "user");
      if (latest?.sourceEntryId !== redoPlan.entryId || (redoPlan.kind === "in-place" && !selectCanRetryInPlace(state))) return;
      const branch = await redoTurn(new DaemonApi(authed), controller, {
        current,
        kind: redoPlan.kind,
        entryId: redoPlan.entryId,
        sessionPath,
        text: redoPlan.prompt.text,
        images,
      });
      if (branch) showToast("Opened a branch to try again");
    } catch (e) {
      if (current()) showErrorToast(e);
    } finally {
      redoBusy.current = false;
    }
  }, [captureVisit, controller, redoPlan, sessionPath, store]);
  // "Try with another model…": the picker's next successful switch runs the redo.
  const redoAfterModel = useRef<string | null>(null);
  const tryWithAnotherModel = useCallback(() => {
    if (!redoPlan || redoPlan.disabled) return;
    redoAfterModel.current = redoPlan.entryId;
    setModelPickerOpen(true);
  }, [redoPlan, setModelPickerOpen]);
  const sheet = (
    <LazyMount open={modelPickerOpen} onClose={() => setModelPickerOpen(false)}>
      <ModelPicker
        sessionModelHint={pickerModelHint}
        onStateChanged={store.getState().setSessionModel}
        open={modelPickerOpen}
        onOpenChange={(open) => {
          // Dismissing the picker abandons a pending "try with another model".
          if (!open) redoAfterModel.current = null;
          setModelPickerOpen(open);
        }}
        sessionPath={sessionPath}
        currentModelHint={
          typeof summary?.model === "string" ? summary.model : null
        }
        onChanged={() => {
          if (!redoAfterModel.current || redoAfterModel.current !== redoPlan?.entryId) {
            redoAfterModel.current = null;
            void controller.reloadHistory("changed");
            return;
          }
          // The redo reloads the branch itself, so it replaces the plain reload.
          redoAfterModel.current = null;
          setModelPickerOpen(false);
          void tryAgain();
        }}
      />
    </LazyMount>
  );
  return { redoPlan, tryAgain, tryWithAnotherModel, sheet };
}
