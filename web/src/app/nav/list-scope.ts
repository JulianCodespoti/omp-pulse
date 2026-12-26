import { useSyncExternalStore } from "react";

import { onReturn, readShared, share } from "../../platform/shared";

/**
 * Whose chats the list holds: those of every computer, or of one.
 *
 * A computer is where a chat runs, not a place to be in. So opening a chat changes nothing here,
 * and the switcher over the list only narrows it. To show one computer's chats is to show that
 * computer's own page, whose list has everything about them (projects, older chats, search), and
 * nothing of the others.
 */
const listeners = new Set<() => void>();

// React checks this snapshot for the drawer, its switch and both counts,
// even on unrelated renders. Crossing to Android synchronously for each
// check blocked the first frame back on as many as 24 identical reads.
// Other pages can change the choice while this page is behind them.
let alone: boolean | undefined;
const read = (): boolean => (alone ??= typeof window !== "undefined" && readShared("computer") === window.location.origin);

function publish(next: boolean): void {
  if (next === alone) return;
  alone = next;
  for (const listener of listeners) listener();
}

/** Null: the chats of every computer. */
export function listOnly(url: string | null): void {
  share("computer", url === null ? "" : new URL(url).origin);
  publish(readShared("computer") === window.location.origin);
}

// Somebody who comes for a chat on this computer while the list is another's would not find the
// chat in it: a list never hides the chat that is open.
if (typeof document !== "undefined") onReturn(() => {
  const choice = readShared("computer");
  const here = choice === window.location.origin;
  if (choice && !here) share("computer", "");
  publish(here);
});

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** Whether the list is narrowed to this page's computer. */
export function useListedAlone(): boolean {
  return useSyncExternalStore(subscribe, read, () => false);
}
