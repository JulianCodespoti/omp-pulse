import { isJsonObject } from "../domain/protocol";

/**
 * The live summary a narrator extension publishes for the chat. It rides the
 * ordinary extension widget channel (so live frames, reconnect snapshots and
 * replay already work) as one JSON line under this key. Anything that does not
 * parse falls back to the generic widget row.
 */
export const NARRATION_WIDGET_KEY = "plain-english";

export type NarrationState = "working" | "stuck" | "waiting" | "done";

export interface NarrationEntry {
  at: number;
  state: NarrationState;
  now: string;
  steps: string[];
  decided: string[];
  checked: string | null;
  watch: string | null;
  final: boolean;
}

export interface NarrationAsk { at: number; question: string; text: string }

export interface Narration {
  project: string;
  entries: NarrationEntry[];
  ask: NarrationAsk | null;
}

const STATES: readonly NarrationState[] = ["working", "stuck", "waiting", "done"];
const MAX_ENTRIES = 40;
const MAX_LIST = 6;
const MAX_TEXT = 1_200;

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, MAX_TEXT) : null;
}

function list(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(text).filter((item): item is string => item !== null).slice(0, MAX_LIST);
}

function entry(value: unknown): NarrationEntry | null {
  if (!isJsonObject(value)) return null;
  const now = text(value.now);
  const at = typeof value.at === "number" && Number.isFinite(value.at) ? value.at : null;
  if (!now || at === null) return null;
  const state = STATES.find(candidate => candidate === value.state) ?? "working";
  return { at, state, now, steps: list(value.steps), decided: list(value.decided), checked: text(value.checked), watch: text(value.watch), final: value.final === true };
}

/** Parse the widget's lines; null when they are not a narration payload. */
export function parseNarration(lines: readonly string[]): Narration | null {
  if (lines.length !== 1) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(lines[0]!);
  } catch {
    return null;
  }
  if (!isJsonObject(raw) || raw.v !== 1 || !Array.isArray(raw.entries)) return null;
  const entries = raw.entries.slice(-MAX_ENTRIES).map(entry).filter((item): item is NarrationEntry => item !== null);
  if (entries.length === 0) return null;
  const ask = isJsonObject(raw.ask) ? raw.ask : null;
  const question = ask ? text(ask.question) : null;
  const answer = ask ? text(ask.text) : null;
  return {
    project: text(raw.project) ?? "",
    entries,
    ask: ask && question && answer && typeof ask.at === "number" ? { at: ask.at, question, text: answer } : null,
  };
}
