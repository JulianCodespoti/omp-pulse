/**
 * The recording's small, always-loaded half: whether it is on, and a bounded
 * buffer of rows. `telemetry-recorder.ts` watches the page and uploads; it is
 * only fetched while recording is on, so everyone else pays one boolean test.
 *
 * WHY: "it jumped" and "the chat didn't show up" could never be replayed. By
 * the time anyone looked, the phone had forgotten what it did.
 *
 * The switch belongs to the computer (`src/telemetry.rs`) and reaches the phone
 * on the chat socket. The phone keeps the last answer so that starting the app,
 * which happens before any answer, is recorded as well.
 *
 * INVARIANT: a row never holds what anyone wrote, what an agent replied, a
 * chat's title or a folder. Name chats with `chatId`, controls by their test
 * id. The rows are listed in docs/internals/telemetry.md.
 */
import type { OmpStoreApi } from "../runtime/omp-store";

export type Fields = Record<string, unknown>;
export interface Row extends Fields {
  /** This phone's clock. The daemon corrects it to its own. */
  t: number;
  /** Position in this run, so a row sent twice counts once. */
  n: number;
  k: string;
}

const FLAG_KEY = "omp-telemetry";
export const KEPT_KEY = "omp-telemetry-unsent";
/** A few minutes of heavy use with the computer out of reach. The oldest go first. */
export const MAX_ROWS = 5_000;

let on = false;
try { on = localStorage.getItem(FLAG_KEY) === "1"; } catch { /* storage refused: off until the computer says otherwise */ }

let rows: Row[] = [];
let next = 0;
let lost = 0;
let chat: string | null = null;
let tallies: Record<string, number> = {};
let store: OmpStoreApi | null = null;
let stop: ((keep: boolean) => void) | null = null;
let loading = false;

export const telemetryOn = (): boolean => on;

/** Add a row. `fields` may be a function when gathering them costs something. */
export function track(kind: string, fields?: Fields | (() => Fields), at = Date.now()): void {
  if (!on) return;
  if (rows.length >= MAX_ROWS) {
    // In blocks: shifting one row at a time moves the whole array for each.
    const cut = MAX_ROWS / 10;
    rows.splice(0, cut);
    lost += cut;
  }
  const row: Row = { t: Math.round(at), n: next++, k: kind };
  if (chat !== null) row.chat = chat;
  rows.push(Object.assign(row, typeof fields === "function" ? fields() : fields));
}

// React can commit after the click handler returns. Associate only changes in
// that task with the click, not a later Back or a programmatic open.
let click: number | undefined;
export function trackClick(fields: Fields): void {
  if (!on) return;
  const n = next;
  track("tap", fields);
  click = n;
  window.setTimeout(() => { if (click === n) click = undefined; }, 0);
}

export function currentClick(): number | undefined {
  return click;
}

/** Count something too frequent for a row each; the totals go out once a minute. */
export function tally(name: string): void {
  if (on) tallies[name] = (tallies[name] ?? 0) + 1;
}

export function takeTallies(): Record<string, number> {
  const taken = tallies;
  tallies = {};
  return taken;
}

/** The id a chat's file is named after, without the folder it sits in. */
export function chatId(path: string): string {
  const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1).replace(/\.jsonl$/, "");
  const id = name.slice(name.lastIndexOf("_") + 1);
  return /[%?#]/.test(id) ? "unknown" : id;
}

/** Wording Pulse or omp showed, as a row keeps it: a chat's file named by its id, without its folder, and no essay. */
export function noticeText(text: string): string {
  return text.replace(/[^\s"'“”]+/g, (word) => {
    if (/%(?:25)*(?:2f|5c)|[?#]s=|:\/\//i.test(word)) return "[path]";
    if (word.includes(".jsonl")) return word.replace(/^.*\.jsonl/, chatId);
    return /(?:^|[(:=])[\\/]/.test(word) ? "[path]" : word;
  }).slice(0, 300);
}

/** The chat rows belong to from here on. */
export function setTelemetryChat(path: string | null): void {
  chat = path === null ? null : chatId(path);
}

/** Every buffered row, and how many were lost before them. The caller owns them now. */
export function takeRows(): { rows: Row[]; lost: number } {
  const taken = { rows, lost };
  rows = [];
  lost = 0;
  return taken;
}

/** Rows that could not be sent go back in front, inside the same limit. */
export function returnRows(unsent: readonly Row[]): void {
  const room = Math.max(0, MAX_ROWS - rows.length);
  lost += Math.max(0, unsent.length - room);
  rows = [...unsent.slice(Math.max(0, unsent.length - room)), ...rows];
}

export function bufferedRows(): readonly Row[] {
  return rows;
}

/** The chat store to watch. A new pairing brings a new one. */
export function setTelemetryStore(watched: OmpStoreApi): void {
  store = watched;
  if (stop) restart();
}

export function telemetryStore(): OmpStoreApi | null {
  return store;
}

/** What the computer last said. Every heartbeat calls this. */
export function setTelemetry(enabled: boolean): void {
  if (enabled === on) return;
  on = enabled;
  try {
    if (enabled) localStorage.setItem(FLAG_KEY, "1");
    else {
      localStorage.removeItem(FLAG_KEY);
      localStorage.removeItem(KEPT_KEY);
    }
  } catch { /* asked again at the next heartbeat */ }
  if (enabled) {
    startTelemetry();
    // A new destination may paint before the daemon's first heartbeat.
    if (typeof window !== "undefined") window.dispatchEvent(new Event("pulse:recording-on"));
    return;
  }
  stop?.(false);
  stop = null;
  click = undefined;
  rows = [];
  tallies = {};
  lost = 0;
}

/** Start watching, if this phone was recording when it was last open. */
export function startTelemetry(): void {
  if (!on || stop || loading) return;
  loading = true;
  void import("./telemetry-recorder").then(
    (recorder) => { if (on && !stop) stop = recorder.startRecorder(); },
    // The page is older than the files on the computer. Reloading it, which the
    // app offers by itself, brings both back together.
    () => undefined,
  ).finally(() => { loading = false; });
}

function restart(): void {
  stop?.(true);
  stop = null;
  startTelemetry();
}
