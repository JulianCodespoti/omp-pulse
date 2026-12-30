import { getOmpLocal } from "./local-mode";

/**
 * What the pages of all computers have in common.
 *
 * The Android app keeps a page for every computer, each with the storage of its own computer's
 * address. To the person who goes from one to the other they are one app: it looks one way, and
 * has one list. So that is kept by the app. In a browser there is one page, with nobody to share.
 *
 * Another page can have changed a value while this one was out of sight: `onReturn` is the moment
 * to look again.
 */
export type SharedName =
  /** How the app looks (appearance.ts). */
  | "appearance"
  /** The origin whose chats alone the list holds, or "" (nav/list-scope.ts). */
  | "computer"
  /** Pinned chats, by the origin they are on (session-format.ts). */
  | "pins"
  /** The text of a new chat on its way to another computer. */
  | "new-chat"
  /** What goes along to or from Director, on another computer (handover.ts). */
  | "handover"
  | "check-ins"
  | "transition";

/** "" when it is unset, or when there is nobody to share with. */
export function readShared(name: SharedName): string {
  try {
    return getOmpLocal()?.shared?.(name) ?? "";
  } catch {
    return "";
  }
}

export function share(name: SharedName, value: string): void {
  try {
    getOmpLocal()?.share?.(name, value);
  } catch {
    // The page keeps its own copy; the others follow with the next change.
  }
}

/** Calls `look` each time this page comes to the front. */
export function onReturn(look: () => void): () => void {
  const onVisible = () => { if (document.visibilityState === "visible") look(); };
  document.addEventListener("visibilitychange", onVisible);
  return () => document.removeEventListener("visibilitychange", onVisible);
}
