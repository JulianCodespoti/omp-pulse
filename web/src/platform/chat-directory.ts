import type { OmpSessionSummary } from "../domain/protocol";
import type { QueuedPrompt } from "../runtime/offline-queue";
import type { OmpLocalBridge } from "./local-mode";

// keepSeen is the installed app's per-origin directory. Android stores it
// verbatim and removes it on Forget. A session path is never empty. Keep
// the extra information there, so a page that reads only the old path keys
// still gets exactly the same unread markers.
const MAX_CHARS = 64 * 1024;
let seen: Record<string, string> = {};
let saved: { until: number; chats: OmpSessionSummary[] } | null = null;
let told = "";

function publish(bridge: OmpLocalBridge): void {
  const fields: Record<string, unknown> = saved ? { "": saved } : {};
  let size = JSON.stringify(fields).length;
  for (const [path, marker] of Object.entries(seen)) {
    if (!path) continue;
    const cost = JSON.stringify({ [path]: marker }).length;
    if (size + cost > MAX_CHARS) continue;
    fields[path] = marker;
    size += cost;
  }
  const value = JSON.stringify(fields);
  if (value === told) return;
  try {
    bridge.keepSeen(value);
    told = value;
  } catch {
    // Losing the directory must not lose the chat on its own computer.
  }
}

export function shareReadMarkers(bridge: OmpLocalBridge, markers: Record<string, string>): void {
  seen = markers;
  publish(bridge);
}

export type SendNote = "review" | "saved";

/** A later message must not hide one that still needs checking. */
export function sendNotes(entries: readonly QueuedPrompt[]): ReadonlyMap<string, SendNote> {
  const notes = new Map<string, SendNote>();
  for (const { sessionPath, state, receipt, editToken, commandId } of entries) {
    if (state === "failed" && receipt?.code === "chat_changed") notes.set(sessionPath, "review");
    else if (state === "saved" && !editToken && commandId.startsWith("after1-") && !notes.has(sessionPath)) notes.set(sessionPath, "saved");
  }
  return notes;
}

export function shareCopies(bridge: OmpLocalBridge, rows: readonly OmpSessionSummary[], until: number, entries: readonly QueuedPrompt[] = []): void {
  // Same titles as the online list. No transcript, owner, credential or
  // command data. Leave room for unread markers even with very long paths.
  const notes = sendNotes(entries);
  const chats: OmpSessionSummary[] = [];
  let left = MAX_CHARS * 3 / 4;
  for (const { path, title, activeAt } of rows) {
    const row = { path, title: title?.slice(0, 240), activeAt, send: notes.get(path) };
    const size = JSON.stringify(row).length + 1;
    if (size > left) continue;
    left -= size;
    chats.push(row);
  }
  saved = chats.length ? { until, chats } : null;
  publish(bridge);
}

/** Old pages wrote the path keys alone. A refusal beats even a fresh copy. */
export function readDirectory(value: unknown, refused: boolean): { seen: Record<string, string>; copies: OmpSessionSummary[]; sends: ReadonlyMap<string, SendNote>; until: number } {
  const seen: Record<string, string> = Object.create(null);
  const copies: OmpSessionSummary[] = [];
  const sends = new Map<string, SendNote>();
  let until = Infinity;
  if (!refused && value && typeof value === "object" && !Array.isArray(value)) {
    for (const [path, field] of Object.entries(value)) {
      if (path && typeof field === "string") seen[path] = field;
      if (path || !Number.isFinite(field?.until) || field.until <= Date.now() || !Array.isArray(field.chats)) continue;
      until = field.until;
      for (const row of field.chats) {
        if (typeof row?.path !== "string" || !row.path) continue;
        if (row.send === "review" || row.send === "saved") sends.set(row.path, row.send);
        copies.push({ path: row.path, title: typeof row.title === "string" ? row.title : undefined,
          activeAt: Number.isFinite(row.activeAt) ? row.activeAt : undefined });
      }
    }
  }
  return { seen, copies, sends, until };
}
