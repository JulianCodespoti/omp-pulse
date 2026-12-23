/** The chat's claim on the focus as it opens. */
import { useCallback, useRef } from "react";

export function useShellFocus(sessionPath: string | null) {
  // Android WebView scrolls the whole document when a node inside an overflow
  // container takes focus, so the shell claims focus once when a session
  // opens. It MUST NOT claim it back afterwards: doing so ripped focus out of
  // the command palette and the composer, closing the keyboard mid-tap and
  // making commands unusable on a phone.
  const shellFocusedFor = useRef<string | null>(null);
  const shellRef = useCallback(
    (node: HTMLElement | null) => {
      if (!node || !sessionPath) return;
      if (shellFocusedFor.current === sessionPath) return;
      const active = document.activeElement;
      const typing =
        active instanceof HTMLElement &&
        (active.tagName === "INPUT" ||
          active.tagName === "TEXTAREA" ||
          active.isContentEditable ||
          active.closest("[role='dialog']") !== null);
      if (typing) return;
      shellFocusedFor.current = sessionPath;
      node.focus({ preventScroll: true });
    },
    [sessionPath],
  );
  return shellRef;
}
