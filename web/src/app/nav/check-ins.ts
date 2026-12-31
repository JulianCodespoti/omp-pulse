import { useEffect, useSyncExternalStore } from "react";
import { readBrowserPreference, writeBrowserPreference } from "../../platform/browser-storage";
import { onReturn, readShared, share } from "../../platform/shared";
import { isDirectorSessionPath } from "../director/director-state";
import { fingerprint, visit, type Checkpoint } from "./control-room";
import { parseIcons, rememberIcons, type IconBook, type IconName } from "./chat-icons";

interface Book {
  icons: IconBook;
  recent: string[];
  seen: Record<string, Checkpoint>;
}

const key = "pulse-check-ins-v1";
const empty: Book = { icons: {}, recent: [], seen: {} };
const listeners = new Set<() => void>();
let book: Book | undefined;

function load(): Book {
  const source = readShared("check-ins") || readBrowserPreference(key);
  if (!source) return empty;
  try {
    const { recent, seen, icons } = JSON.parse(source);
    const valid = (value: unknown) => typeof value === "string" && /^[0-9a-z]{1,7}$/.test(value);
    if (!Array.isArray(recent) || !recent.every(valid) || !seen || typeof seen !== "object") return empty;
    const clean: Book = { icons: parseIcons(icons), recent: recent.slice(0, 12), seen: {} };
    for (const id of Object.keys(seen).slice(-128)) {
      const { phase, step, answer } = seen[id] ?? {};
      if (valid(id) && valid(phase) && (step === "" || valid(step)) && (answer === "" || valid(answer))) {
        clean.seen[id] = { phase, step, answer };
      }
    }
    return clean;
  } catch { return empty; }
}

const current = () => book ??= load();
function publish(next: Book) {
  book = next;
  for (const fn of listeners) fn();
}
function save(next: Book) {
  publish(next);
  const encoded = JSON.stringify(next);
  writeBrowserPreference(key, encoded);
  share("check-ins", encoded);
}

// Another page owns the book while this one is hidden. No paths, titles or
// snippets in it, and no bridge calls during rendering after the first read.
if (typeof window !== "undefined" && typeof document !== "undefined") {
  onReturn(() => publish(load()));
  window.addEventListener("storage", event => { if (event.key === key) publish(load()); });
  window.addEventListener("app:drafts-cleared", () => save(empty));
}
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
};
export const useCheckIns = () => useSyncExternalStore(subscribe, current, () => empty);

/** Resetting deletes the preference; the visible chat is then assigned afresh. */
export function setChatIcon(id: string, name: IconName | null) {
  const previous = current();
  const icons = name ? rememberIcons(previous.icons, [{ id, icon: { name, custom: name } }]) : { ...previous.icons };
  if (!name) delete icons[id];
  save({ ...previous, icons });
}

/** A preview is a checkpoint, never a read receipt or a visit. */
export function inspected(id: string, mark: Checkpoint) {
  if (document.visibilityState !== "visible") return;
  const previous = current(), old = previous.seen[id];
  if (old?.phase === mark.phase && old.step === mark.step && old.answer === mark.answer) return;
  const entries = Object.entries(previous.seen).filter(([key]) => key !== id).slice(-127);
  save({ ...previous, seen: { ...Object.fromEntries(entries), [id]: mark } });
}

/** Keep recency even when the keyboard hides the bar. Director has its own permanent slot. */
export function useVisit(path: string | null) {
  useEffect(() => {
    if (!path || isDirectorSessionPath(path)) return;
    const id = fingerprint(window.location.origin, path);
    const record = () => {
      if (document.visibilityState !== "visible" || current().recent[0] === id) return;
      save({ ...current(), recent: visit(current().recent, id) });
    };
    record();
    return onReturn(record);
  }, [path]);
}
