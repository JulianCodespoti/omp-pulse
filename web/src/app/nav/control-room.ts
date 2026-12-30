import type { OmpSessionSummary } from "../../domain/protocol";
import { chatElsewhere, type DirectorComputer } from "../director/computers";
import type { DirectorDraft } from "../director/knowledge";
import { sessionInterruption } from "../session-format";
import type { SessionState } from "../session-status";

/** Local comparison only. Never address a chat by this value: only a live listing supplies a destination. */
export function fingerprint(...parts: string[]): string {
  let hash = 2166136261;
  for (const part of parts) {
    hash = Math.imul(hash ^ part.length, 16777619);
    for (let i = 0; i < part.length; i++) hash = Math.imul(hash ^ part.charCodeAt(i), 16777619);
  }
  return (hash >>> 0).toString(36);
}

export type Checkpoint = { phase: string; step: string; answer: string };

/** A step can span hundreds of tool calls. Compare the task, not the file offset or running clock. */
export function checkpoint(row: OmpSessionSummary, state: SessionState): Checkpoint {
  const { now, snippet, sessionState } = row;
  const failed = row.lastTurnOutcome === "failed" || row.lastTurnOutcome === "interrupted" || sessionInterruption(row);
  const phase = state === "needs-you" ? "ask" : state === "working" ? "working" : failed ? "stopped" : "idle";
  const task = now?.todo;
  const step = phase === "ask"
    ? fingerprint(JSON.stringify([sessionState?.pendingApproval, sessionState?.pendingInput, row.pendingAsk]))
    : phase === "working" ? fingerprint(task ? `${task.at}:${task.total}:${task.text}` : now?.step ?? "") : "";
  const answer = snippet?.role === "assistant" ? fingerprint(snippet.text || snippet.gist || "", row.latestEntryId ?? "") : "";
  return { phase, step, answer };
}

/** Do not describe the previous turn's result as the one that has just ended. */
export function difference(row: OmpSessionSummary, state: SessionState, before?: Checkpoint) {
  const { listedState, sessionState } = row;
  if (row.activityStale || (listedState && sessionState && state !== "needs-you" && state !== "working" &&
    (listedState.daemonInstanceId !== sessionState.daemonInstanceId || listedState.revision < sessionState.revision))) return "stale";
  const { phase, step, answer } = checkpoint(row, state);
  // Looking at an error never clears it. Otherwise a failed turn with no
  // answer loses both its warning and its inspection control after one look.
  if (phase === "stopped") return "stopped";
  if (phase === "ask") {
    if (phase === before?.phase && step === before.step && answer === before.answer) return "same";
    return "ask";
  }
  if (!before) return state === "unread" && answer ? "reply" : "first";
  if (phase === "working") {
    if (answer && answer !== before.answer) return "update";
    return before.phase !== phase || before.step !== step ? "step" : "same";
  }
  if (answer && answer !== before.answer) return "reply";
  return before.phase !== phase ? "ended" : "same";
}

export function visit(recent: readonly string[], id: string): string[] {
  return [id, ...recent.filter(item => item !== id)].slice(0, 12);
}

/** The first three fit on a phone. Fill empty slots even on a cold start. */
export function workingSet<T extends { id: string; state: SessionState }>(rows: T[], recent: readonly string[], current: string | null): T[] {
  const available = recent.filter(id => id !== current && rows.some(item => item.id === id));
  const rank = (item: T) => {
    const index = available.indexOf(item.id);
    if (index >= 0 && index < 3) return index;
    if (item.state === "needs-you") return 4;
    if (item.state === "working") return 5;
    if (item.state === "unread") return 6;
    return index < 0 ? 20 : 7 + index;
  };
  return rows.filter(item => item.id !== current).sort((a, b) => rank(a) - rank(b)).slice(0, 12);
}

/** An identical path on the wrong computer must never gain a Send button. */
export function draftOn(draft: DirectorDraft, path: string, origin: string | null, computers: readonly DirectorComputer[]): boolean {
  if (!draft.open) return false;
  if (!origin) return draft.session === path && !chatElsewhere(path);
  const address = chatElsewhere(draft.session);
  if (!address || address.path !== path) return false;
  const computer = computers.find(item => item.id === address.computer);
  try { return Boolean(computer && new URL(computer.url).origin === origin); } catch { return false; }
}
