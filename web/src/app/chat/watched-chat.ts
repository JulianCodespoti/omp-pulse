import { useSyncExternalStore } from "react";

import { readBrowserPreference } from "@/platform/browser-storage";

export type Corner = "top-left" | "top-right" | "bottom-left" | "bottom-right";
const CORNERS: readonly Corner[] = ["top-left", "top-right", "bottom-left", "bottom-right"];

export interface WatchedChat {
  path: string;
  corner: Corner;
}

/**
 * The one chat kept on screen over the others. One, not several: a phone has
 * room for one card, and a second would hide the chat being read. It outlives
 * a reload, because Android restarts the app behind a long turn, which is just
 * when a chat is being watched.
 */
const KEY = "omp-pulse-watched-chat";
/** The toast that says a chat is being watched. The card takes it down: both sit at the top, and it covered the card. */
export const WATCH_TOAST = "watch";
const listeners = new Set<() => void>();
let current: WatchedChat | null | undefined;

function read(): WatchedChat | null {
  if (current !== undefined) return current;
  current = null;
  try {
    const saved: unknown = JSON.parse(readBrowserPreference(KEY) ?? "null");
    if (saved && typeof saved === "object" && "path" in saved && typeof saved.path === "string" && "corner" in saved) {
      current = { path: saved.path, corner: CORNERS.find((corner) => corner === saved.corner) ?? "top-right" };
    }
  } catch {
    // Not ours, or damaged: nothing is being watched.
  }
  return current;
}

function write(next: WatchedChat | null): void {
  current = next;
  try {
    if (next) localStorage.setItem(KEY, JSON.stringify(next));
    else localStorage.removeItem(KEY);
  } catch {
    // Storage is full or off; the card still works until the app closes.
  }
  for (const listener of listeners) listener();
}

export function watchedChat(): WatchedChat | null {
  return read();
}

export function watchChat(path: string): void {
  write({ path, corner: read()?.corner ?? "top-right" });
}

export function stopWatching(): void {
  write(null);
}

export function moveWatched(corner: Corner): void {
  const watched = read();
  if (watched && watched.corner !== corner) write({ ...watched, corner });
}

export function useWatchedChat(): WatchedChat | null {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, read, () => null);
}
