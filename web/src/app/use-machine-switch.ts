import { departing, type Trip } from "./nav/transition";
import { track } from "../platform/telemetry";
import { useCallback, useLayoutEffect, useRef } from "react";
import { currentDraftGeneration, getDraftNamespace } from "./composer/use-draft";
import { prepareForReload } from "../runtime/prepare-for-reload";

// Every entry point leaves this page, for that of another computer or as the app
// starts again. Don't race another screen's switch, or let a late attachment
// write switch machines after cancellation.
let active: object | null = null;

/**
 * `left`: the other computer is on screen, and this page stays behind it. What said that a switch
 * was under way has to be gone by the time somebody comes back.
 */
export function useMachineSwitch() {
  const cancel = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => cancel.current?.(), []);

  return useCallback((switchNow: () => string | null | void, failed: (message: string) => void, left?: () => void, trip?: Trip) => {
    if (cancel.current) {
      track("transition.repeat");
      return;
    }
    if (active) {
      failed("Another switch is in progress.");
      return;
    }
    const ticket = {};
    active = ticket;
    const abandon = trip && departing(trip);
    const namespace = getDraftNamespace();
    const generation = currentDraftGeneration();
    const refuse = (message: string) => {
      if (active !== ticket) return;
      cancel.current?.();
      abandon?.();
      failed(message);
    };
    const timeout = window.setTimeout(() => {
      refuse("The switch hasn’t finished. Check your connection before trying again.");
    }, 8_000);
    const onHidden = () => {
      if (document.visibilityState !== "hidden") return;
      cancel.current?.();
      left?.();
    };
    document.addEventListener("visibilitychange", onHidden);
    cancel.current = () => {
      document.removeEventListener("visibilitychange", onHidden);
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
