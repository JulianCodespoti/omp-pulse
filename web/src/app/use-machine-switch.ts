import { useCallback, useLayoutEffect, useRef } from "react";
import { currentDraftGeneration, getDraftNamespace } from "./composer/use-draft";
import { prepareForReload } from "../runtime/prepare-for-reload";

// All entry points restart the same WebView. Don't race another screen's
// switch, or let a late attachment write switch machines after cancellation.
let active: object | null = null;

export function useMachineSwitch() {
  const cancel = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => cancel.current?.(), []);

  return useCallback((switchNow: () => string | null | void, failed: (message: string) => void) => {
    if (cancel.current) return;
    if (active) {
      failed("Another switch is in progress.");
      return;
    }
    const ticket = {};
    active = ticket;
    const namespace = getDraftNamespace();
    const generation = currentDraftGeneration();
    const refuse = (message: string) => {
      if (active !== ticket) return;
      cancel.current?.();
      failed(message);
    };
    const timeout = window.setTimeout(() => {
      refuse("The switch hasn’t finished. Check your connection before trying again.");
    }, 8_000);
    cancel.current = () => {
      window.clearTimeout(timeout);
      active = null;
      cancel.current = null;
    };
    void prepareForReload().then(() => {
      if (active !== ticket) return;
      if (namespace !== getDraftNamespace() || generation !== currentDraftGeneration()) {
        refuse("The connection changed. Choose a machine again.");
        return;
      }
      try {
        const refusal = switchNow();
        if (refusal) refuse(refusal);
      } catch {
        refuse("Couldn’t switch. Reopen the app and try again.");
      }
    }, () => refuse("Couldn’t save a draft or attachment. Check your drafts before switching."));
  }, []);
}
