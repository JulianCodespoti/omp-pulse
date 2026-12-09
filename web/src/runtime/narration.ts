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

export type NarrationStageStatus = "done" | "active" | "todo" | "dropped";
export interface NarrationStage { text: string; status: NarrationStageStatus }
export interface NarrationDecision { at: number; chose: string; over: string | null }
export type NarrationCheckResult = "pass" | "fail" | "partial";
export interface NarrationCheck { at: number; what: string; result: NarrationCheckResult; detail: string | null }

/**
 * The standing picture of one job: what the reader asked for, how the agent
 * is going about it, where it is, and two ledgers (choices it made without
 * the reader, checks it has run). The narrator rewrites it as work moves.
 */
export interface NarrationBrief {
  goal: string;
  approach: string;
  stages: NarrationStage[];
  now: string;
  state: NarrationState;
  needsYou: string | null;
  drift: string | null;
  /** Oldest first. */
  decisions: NarrationDecision[];
  /** Oldest first; one per check, latest result. */
  checks: NarrationCheck[];
  updatedAt: number;
}

export interface Narration {
  project: string;
  entries: NarrationEntry[];
  ask: NarrationAsk | null;
  /** Present when the narrator sends a brief (newer extensions); older ones send entries only. */
  brief: NarrationBrief | null;
  /** The run has ended and the brief is its final word. */
  final: boolean;
  /** Narrator paused (call cap, no key); the brief is the last one it wrote. */
  paused: string | null;
  /** The session file the narrator watches, for steering actions on the right session. */
  session: string | null;
}

const STATES: readonly NarrationState[] = ["working", "stuck", "waiting", "done"];
const STAGE_STATUSES: readonly NarrationStageStatus[] = ["done", "active", "todo", "dropped"];
const RESULTS: readonly NarrationCheckResult[] = ["pass", "fail", "partial"];
const MAX_ENTRIES = 40;
const MAX_LIST = 6;
const MAX_STAGES = 8;
const MAX_LEDGER = 60;
const MAX_TEXT = 1_200;

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, MAX_TEXT) : null;
}

function list(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(text).filter((item): item is string => item !== null).slice(0, MAX_LIST);
}

function time(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function entry(value: unknown): NarrationEntry | null {
  if (!isJsonObject(value)) return null;
  const now = text(value.now);
  const at = time(value.at);
  if (!now || at === null) return null;
  const state = STATES.find(candidate => candidate === value.state) ?? "working";
  return { at, state, now, steps: list(value.steps), decided: list(value.decided), checked: text(value.checked), watch: text(value.watch), final: value.final === true };
}

function items<T>(value: unknown, read: (item: unknown) => T | null, max: number): T[] {
  if (!Array.isArray(value)) return [];
  return value.slice(-max).map(read).filter((item): item is T => item !== null);
}

function stage(value: unknown): NarrationStage | null {
  if (!isJsonObject(value)) return null;
  const t = text(value.text);
  const status = STAGE_STATUSES.find(candidate => candidate === value.status);
  return t && status ? { text: t, status } : null;
}

function decision(value: unknown): NarrationDecision | null {
  if (!isJsonObject(value)) return null;
  const chose = text(value.chose);
  const at = time(value.at);
  return chose && at !== null ? { at, chose, over: text(value.over) } : null;
}

function check(value: unknown): NarrationCheck | null {
  if (!isJsonObject(value)) return null;
  const what = text(value.what);
  const at = time(value.at);
  const result = RESULTS.find(candidate => candidate === value.result);
  return what && at !== null && result ? { at, what, result, detail: text(value.detail) } : null;
}

function brief(value: unknown): NarrationBrief | null {
  if (!isJsonObject(value)) return null;
  const goal = text(value.goal);
  const now = text(value.now);
  const updatedAt = time(value.updatedAt);
  if (!goal || !now || updatedAt === null) return null;
  return {
    goal,
    approach: text(value.approach) ?? "",
    stages: items(value.stages, stage, MAX_STAGES),
    now,
    state: STATES.find(candidate => candidate === value.state) ?? "working",
    needsYou: text(value.needsYou),
    drift: text(value.drift),
    decisions: items(value.decisions, decision, MAX_LEDGER),
    checks: items(value.checks, check, MAX_LEDGER),
    updatedAt,
  };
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
    brief: brief(raw.brief),
    final: raw.final === true || entries.at(-1)!.final,
    paused: text(raw.paused),
    session: text(raw.session),
  };
}

/** Where the work stands: the active stage and its place in the list, dropped stages not counted. */
export function narrationProgress(b: NarrationBrief): { index: number; total: number; active: NarrationStage | null; done: number } {
  const live = b.stages.filter(s => s.status !== "dropped");
  const index = live.findIndex(s => s.status === "active");
  return { index, total: live.length, active: index >= 0 ? live[index]! : null, done: live.filter(s => s.status === "done").length };
}

/** What changed in the ledgers after a moment the reader last looked. */
export function narrationSince(b: NarrationBrief, seenAt: number): { decisions: number; checks: number; failed: number } {
  const checks = b.checks.filter(c => c.at > seenAt);
  return { decisions: b.decisions.filter(d => d.at > seenAt).length, checks: checks.length, failed: checks.filter(c => c.result === "fail").length };
}
