/**
 * omp loop mode as the phone shows it (omp 19.8.7). `get_state.loop` and the
 * `loop_updated` event carry the same `LoopState | null` (wire/state.ts). The
 * prompt itself is not on the wire. Only Pulse-hosted chats report it: a
 * terminal's own `/loop` never reaches the desktop link.
 */
export type LoopLimit =
  | { readonly kind: "iterations"; readonly initial: number; readonly remaining: number }
  | { readonly kind: "duration"; readonly deadlineMs: number };

export interface LoopSnapshot {
  readonly state: "waiting" | "running" | "paused";
  readonly limit?: LoopLimit;
  readonly condition?: { readonly command: string; readonly until: boolean };
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function parseLimit(raw: unknown): LoopLimit | undefined {
  const limit = record(raw);
  if (limit?.kind === "iterations" && finite(limit.initial) && finite(limit.remaining))
    return { kind: "iterations", initial: limit.initial, remaining: limit.remaining };
  if (limit?.kind === "duration" && finite(limit.deadlineMs)) return { kind: "duration", deadlineMs: limit.deadlineMs };
  return undefined;
}

/**
 * The loop in `get_state` data or a `loop_updated` frame. undefined when the
 * report does not speak for loops (an older omp, a file-only peek, a desktop
 * link) or is malformed, so the caller keeps what it knew.
 */
export function loopFromReport(data: unknown): LoopSnapshot | null | undefined {
  const report = record(data);
  if (!report || !("loop" in report)) return undefined;
  if (report.loop === null) return null;
  const loop = record(report.loop);
  if (loop?.state !== "waiting" && loop?.state !== "running" && loop?.state !== "paused") return undefined;
  const limit = parseLimit(loop.limit);
  const condition = record(loop.condition);
  return {
    state: loop.state,
    ...(limit ? { limit } : {}),
    ...(typeof condition?.command === "string" ? { condition: { command: condition.command, until: condition.until === true } } : {}),
  };
}

export const LOOP_STATE_LABEL: Readonly<Record<LoopSnapshot["state"], string>> = {
  waiting: "Waiting for a message",
  running: "Repeating",
  paused: "Paused",
};

/** "3 of 5 left" / "until 14:05"; empty for an unlimited loop. */
export function loopLimitLabel(loop: LoopSnapshot): string {
  if (!loop.limit) return "";
  if (loop.limit.kind === "iterations") return `${loop.limit.remaining} of ${loop.limit.initial} left`;
  return `until ${new Date(loop.limit.deadlineMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}
