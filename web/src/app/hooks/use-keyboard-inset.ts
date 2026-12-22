import { useLayoutEffect, useState } from "react";
import { COMPOSER_INPUT_SELECTOR } from "../composer/blur-on-scroll";

// Browser chrome can move by tens of pixels. Only a keyboard-sized reduction
// followed by a return to full height counts as Back without a blur.
const KEYBOARD_PX = 100;

type Editing = {
  width: number;
  height: number;
  phase: "focused" | "open" | "dismissed";
};

/** Mount once in App. Android already subtracts the keyboard from 100dvh;
 * only the part covering the layout viewport belongs in the shared --kb.
 * Focus hides the tabs even when that inset stays zero throughout typing. */
export function useKeyboardInset(): { hideTabs: boolean } {
  const [hideTabs, setHideTabs] = useState(false);

  useLayoutEffect(() => {
    const vv = window.visualViewport;
    const style = document.documentElement.style;
    let editing: Editing | null = null;
    let frame = 0;
    let inset = 0;
    let hidden = false;

    const begin = (): Editing => ({ width: window.innerWidth, height: window.innerHeight, phase: "focused" });
    const measure = () => {
      frame = 0;
      // Fractional CSS pixels used to toggle the entire 55px tab bar. Pinch
      // zoom also shortens the visual viewport without opening a keyboard.
      const zoomed = vv && Math.abs(vv.scale - 1) > 0.01;
      const gap = vv && !zoomed ? window.innerHeight - vv.height - vv.offsetTop : 0;
      const next = gap > 1 ? Math.round(gap) : 0;
      if (!document.activeElement?.matches(COMPOSER_INPUT_SELECTOR)) editing = null;
      if (editing && !zoomed) {
        if (editing.width !== window.innerWidth) editing = begin();
        const lost = editing.height - window.innerHeight + next;
        if (lost >= KEYBOARD_PX) editing.phase = "open";
        else if (editing.phase === "open" && lost <= 1) editing.phase = "dismissed";
      }
      if (next !== inset) {
        inset = next;
        style.setProperty("--kb", `${inset}px`);
      }
      const hide = inset > 0 || (editing !== null && editing.phase !== "dismissed");
      if (hidden !== hide) {
        hidden = hide;
        setHideTabs(hide);
      }
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    // A fast Back can restore the layout before the next animation frame.
    // Remember the resize now, but only update the UI with the final size.
    const resize = () => {
      if (editing && editing.width === window.innerWidth && editing.height - window.innerHeight >= KEYBOARD_PX) {
        editing.phase = "open";
      }
      schedule();
    };
    const focus = () => {
      if (!document.activeElement?.matches(COMPOSER_INPUT_SELECTOR)) return;
      editing = begin();
      schedule();
    };
    // Tapping the still-focused field after Android Back sends no focusin.
    const reopen = (event: MouseEvent) => {
      if (editing?.phase === "dismissed" && event.target === document.activeElement) focus();
    };
    if (document.activeElement?.matches(COMPOSER_INPUT_SELECTOR)) editing = begin();
    measure();
    document.addEventListener("focusin", focus);
    document.addEventListener("focusout", schedule);
    document.addEventListener("click", reopen, true);
    window.addEventListener("resize", resize);
    vv?.addEventListener("resize", schedule);
    vv?.addEventListener("scroll", schedule);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("focusin", focus);
      document.removeEventListener("focusout", schedule);
      document.removeEventListener("click", reopen, true);
      window.removeEventListener("resize", resize);
      vv?.removeEventListener("resize", schedule);
      vv?.removeEventListener("scroll", schedule);
      style.removeProperty("--kb");
    };
  }, []);

  return { hideTabs };
}
