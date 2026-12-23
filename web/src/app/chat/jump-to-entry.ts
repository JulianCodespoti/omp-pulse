/** Going to one message of the open chat: from a tab of the workspace, or from a search hit the chat was opened at. */
import { useCallback, useEffect, useRef, type RefObject } from "react";
import type { TranscriptViewport } from "@/components/ai-elements/transcript-viewport";

import { slotOf } from "../../domain/messages";
import { closePanels } from "../nav/panels";
import { showToast } from "../Notices";
import { flashTarget, readTargets, scrollToTarget } from "./message-navigation";
import type { OpenChat } from "./open-chat";

/** @param showStep opens the fold a step is behind; false when it is behind none */
export function useJumpToEntry(
  { controller, store, sessionPath, messages, isOpening, captureVisit }: OpenChat,
  viewportRef: RefObject<TranscriptViewport | null>,
  showStep: (slot: string) => boolean,
) {
  const jumpRequest = useRef(0);
  const handleJump = useCallback((entryId: string) => {
    closePanels();
    const request = ++jumpRequest.current;
    const currentVisit = captureVisit();
    const isCurrent = () => currentVisit() && request === jumpRequest.current;
    // Keep the target protected until React lays it out and scrolling settles.
    window.setTimeout(async () => {
      if (!isCurrent()) return;
      const viewport = viewportRef.current;
      const scroller = viewport?.scrollRef.current;
      if (!viewport || !scroller) return;
      // Two frames: React commits the rows, then they lay out.
      const drawn = () => new Promise<void>((resolve) => {
        window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve()));
      });
      try {
        let [target] = readTargets(scroller, [entryId]);
        if (!target) {
          const revealed = await controller.revealEntry(entryId, isCurrent);
          if (!isCurrent()) return;
          if (revealed !== "revealed") {
            showToast(revealed === "off-branch"
              ? "That turn is on another branch. Use ⋯ → Go here to continue from it."
              : "That turn is too far back to load here");
            return;
          }
          await drawn();
          if (!isCurrent()) return;
          [target] = readTargets(scroller, [entryId]);
          // Behind "N earlier steps" there is no row to go to: a search hit on such a step left the chat at its end.
          const hit = target ? undefined : store.getState().messages.find((message) => message.sourceEntryId === entryId);
          if (hit && showStep(slotOf(hit))) {
            await drawn();
            if (!isCurrent()) return;
            [target] = readTargets(scroller, [entryId]);
          }
          if (!target) return;
        }
        const { element } = target;
        await scrollToTarget(viewport, element);
        if (isCurrent()) flashTarget(element);
      } finally {
        controller.releaseRevealedEntry(entryId, isCurrent);
      }
    }, 200);
  }, [controller, captureVisit, showStep, store]);

  // A Messages search hit opens the chat AT the matched message: App leaves
  // its entry id in the history entry, consumed once the first page lands.
  const jumpedTo = useRef<string | null>(null);
  useEffect(() => {
    if (isOpening || !sessionPath || messages.length === 0) return;
    const state = window.history.state as Record<string, unknown> | null;
    const entryId = state?.jumpToEntry;
    if (typeof entryId !== "string" || state?.path !== sessionPath) return;
    const key = `${sessionPath}\u0000${entryId}`;
    if (jumpedTo.current === key) return;
    jumpedTo.current = key;
    try {
      const nextState = { ...state };
      delete nextState.jumpToEntry;
      window.history.replaceState(nextState, "", window.location.href);
    } catch { }
    handleJump(entryId);
  }, [isOpening, sessionPath, messages.length, handleJump]);
  return handleJump;
}
