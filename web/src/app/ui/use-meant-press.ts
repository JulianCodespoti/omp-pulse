import { useCallback, useEffect, useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";

import { CONTROL, Press } from "@/lib/press";

/**
 * An answer has to be meant. The browser clicks what is there when the finger lifts, and by then that can be another button:
 * a sheet comes up under a thumb on the composer, the next question takes the place of the one that was just answered on the
 * computer, or a line is added above the choices. A tap that began on anything else answers nothing.
 *
 * Returns the `onClickCapture` of whatever holds the answers. Give each question's buttons a key of their own: a button that
 * React keeps for the next question is the same button to the finger.
 */
export function useMeantPress(): (event: ReactMouseEvent) => void {
  // Heard for the whole page: the finger may come down before there is a question.
  const [press] = useState(() => new Press());
  useEffect(() => {
    const down = (event: TouchEvent): void => press.down(event);
    document.addEventListener("touchstart", down, { capture: true, passive: true });
    return () => document.removeEventListener("touchstart", down, { capture: true });
  }, [press]);
  return useCallback((event) => {
    const pressed = press.missed(event);
    const clicked = event.target instanceof Element ? event.target.closest(CONTROL) : null;
    if (!pressed || !clicked || (pressed.isConnected && pressed.closest(CONTROL) === clicked)) return;
    event.preventDefault();
    event.stopPropagation();
  }, [press]);
}
