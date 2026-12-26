import { useLayoutEffect, useSyncExternalStore } from "react";
import { COMPOSER_INPUT_SELECTOR } from "../composer/blur-on-scroll";

// Browser chrome can move by tens of pixels. Only a keyboard-sized reduction
// followed by a return to full height counts as Back without a blur.
const KEYBOARD_PX = 100;

type Editing = {
  width: number;
  height: number;
  phase: "focused" | "open" | "dismissed";
};

// The first full-height frame after Android Back must include the tabs.
// A state update in App waited for a later task, redrawing the entire chat
// and moving the editor up 55px. Only the bars and watch card need a render.
const listeners = new Set<() => void>();
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useTabsHidden(): boolean {
  return useSyncExternalStore(subscribe, () => document.documentElement.hasAttribute("data-tabs-hidden"), () => false);
}

/** Mount once in App. Android already subtracts the keyboard from 100dvh;
 * only the part covering the layout viewport belongs in the shared --kb.
 * Focus hides the tabs even when that inset stays zero throughout typing. */
export function useKeyboardInset(): void {
  useLayoutEffect(() => {
    const vv = window.visualViewport;
    const style = document.documentElement.style;
    let editing: Editing | null = null;
    // Model borrows focus, then gives it back after its exit animation.
    // Keep the measured keyboard for that editor only. Treating those
    // two focus changes as separate edits bounced the draft by a tab bar
    // in both directions before Android had even resized the viewport.
    const suspended = new WeakMap<Element, Editing>();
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
      const active = document.activeElement;
      if (!active?.matches(COMPOSER_INPUT_SELECTOR)) {
        const closingKeyboard = editing?.phase === "open" && editing.width === window.innerWidth
          && active?.closest("[data-sheet-panel]");
        if (!closingKeyboard) editing = null;
      }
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
        document.documentElement.toggleAttribute("data-tabs-hidden", hide);
        for (const notify of listeners) notify();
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
      const field = document.activeElement;
      if (!field?.matches(COMPOSER_INPUT_SELECTOR)) return;
      editing = suspended.get(field) ?? begin();
      suspended.delete(field);
      schedule();
    };
    const blur = (event: FocusEvent) => {
      if (editing && event.target instanceof Element && event.target.matches(COMPOSER_INPUT_SELECTOR)
        && event.relatedTarget instanceof Element && event.relatedTarget.closest("[data-sheet-panel]")) {
        suspended.set(event.target, editing);
      }
      schedule();
    };
    // Tapping the still-focused field after Android Back sends no focusin.
    const reopen = (event: MouseEvent) => {
      if (editing?.phase === "dismissed" && event.target === document.activeElement) focus();
    };
    if (document.activeElement?.matches(COMPOSER_INPUT_SELECTOR)) editing = begin();
    measure();
    document.addEventListener("focusin", focus);
    document.addEventListener("focusout", blur);
    document.addEventListener("click", reopen, true);
    window.addEventListener("resize", resize);
    vv?.addEventListener("resize", schedule);
    vv?.addEventListener("scroll", schedule);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("focusin", focus);
      document.removeEventListener("focusout", blur);
      document.removeEventListener("click", reopen, true);
      window.removeEventListener("resize", resize);
      vv?.removeEventListener("resize", schedule);
      vv?.removeEventListener("scroll", schedule);
      style.removeProperty("--kb");
      document.documentElement.removeAttribute("data-tabs-hidden");
    };
  }, []);
}
