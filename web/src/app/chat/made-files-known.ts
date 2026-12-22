/**
 * What each reply's turn made, once the computer has said so. The list comes in under a reply that is already being read, so
 * the next time it has to be there from the first frame: after every restart it pushed the end of each chat up by 200 px.
 */
import type { MadeFile } from "@/domain/made-files";
import { readBrowserPreference, writeBrowserPreference } from "@/platform/browser-storage";

const KEY = "omp-made-files";
/** The replies seen longest ago go first. */
const MAX = 200;

let replies: Map<string, MadeFile[]> | null = null;
/** Answered since the app started. An older answer is shown too, and asked for once more: a file may be gone by now. */
const fresh = new Set<string>();
let writing = false;

function known(): Map<string, MadeFile[]> {
  if (replies) return replies;
  try {
    replies = new Map(JSON.parse(readBrowserPreference(KEY) ?? "[]"));
  } catch {
    replies = new Map();
  }
  return replies;
}

/** A turn that is cut in two by a page names more files once the rest of it is here. */
export const madeKey = (session: string, reply: string, candidates: number): string => `${session}\n${reply}\n${candidates}`;

export const madeBefore = (key: string): MadeFile[] | undefined => known().get(key);
export const isFresh = (key: string): boolean => fresh.has(key);

export function noteMade(key: string, files: MadeFile[]): void {
  const all = known();
  fresh.add(key);
  if (JSON.stringify(all.get(key)) === JSON.stringify(files)) return;
  all.delete(key);
  all.set(key, files);
  for (const oldest of all.keys()) {
    if (all.size <= MAX) break;
    all.delete(oldest);
  }
  if (writing) return;
  // The replies of a chat that opens are all answered in the same moment.
  writing = true;
  queueMicrotask(() => {
    writing = false;
    if (replies) writeBrowserPreference(KEY, JSON.stringify([...replies]));
  });
}

/** This phone is no longer paired with the computer the files are on. */
export function forgetMadeFiles(): void {
  replies = null;
  fresh.clear();
  writeBrowserPreference(KEY, null);
}
