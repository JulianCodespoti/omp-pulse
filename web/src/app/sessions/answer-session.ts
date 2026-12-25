import type { OmpSessionSummary } from "@/domain/protocol";

// A selected object is only a fallback for catalogue pagination. Its stable
// path, not the captured pendingAsk object, identifies the current question.
export function resolveAnswerSession(selected: OmpSessionSummary | null, sessions: readonly OmpSessionSummary[]): OmpSessionSummary | null {
  return selected ? sessions.find(session => session.path === selected.path) ?? selected : null;
}
