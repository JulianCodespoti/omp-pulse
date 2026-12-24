import { getOmpLocal } from "./local-mode";

/**
 * Somebody comes to this page from that of another computer. The app leaves the other one on
 * screen until this one shows what they came for, and says so (`OmpLocal.settled`): a chat's
 * newest messages, not a page being put together. What it shows then is at rest, so nothing slides
 * in while they arrive.
 */
let expected = false;

export function arriving(): void {
  expected = true;
}

export function isArriving(): boolean {
  return expected;
}

/** What this page was opened for is rendered. */
export function arrived(): void {
  if (!expected) return;
  requestAnimationFrame(() => {
    if (!expected) return;
    expected = false;
    getOmpLocal()?.settled?.();
  });
}
