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

const read = (): boolean => typeof window !== "undefined" && readShared("computer") === window.location.origin;

/** Null: the chats of every computer. */
export function listOnly(url: string | null): void {
  share("computer", url === null ? "" : new URL(url).origin);
  for (const listener of listeners) listener();
}

// Somebody who comes for a chat on this computer while the list is another's would not find the
// chat in it: a list never hides the chat that is open.
if (typeof document !== "undefined") onReturn(() => {
  if (!read() && readShared("computer")) listOnly(null);
  else for (const listener of listeners) listener();
});

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** Whether the list is narrowed to this page's computer. */
export function useListedAlone(): boolean {
  return useSyncExternalStore(subscribe, read, () => false);
}
