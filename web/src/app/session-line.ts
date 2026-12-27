import type { OmpSessionSummary } from "../domain/protocol";
import type { SendNote } from "../platform/chat-directory";
import { replyPreview } from "./reply-ready";
import { activityText, agentsOnlyActivityText, sessionInterruption } from "./session-format";
import type { SessionState } from "./session-status";

export interface SessionLine {
  text: string;
  /** Stays when the text is cut short: which task of how many. */
  count?: string;
  tone: "muted" | "warning" | "danger";
}

/**
 * What a chat has to tell in one line, or null: most have nothing, and stay one line high.
 *
 * WHY: in 302 of 492 looks into a chat its agent was at work, and 166 of those were over within
 * ten seconds (one phone, 42 hours; `scripts/telemetry/report.mjs` counts them). The list knew
 * what they opened the chat for.
 *
 * `isBrief`: the state alone, for whoever wants no words of a chat in the list.
 */
export function sessionLine(session: OmpSessionSummary, state: SessionState, isBrief = false, send?: SendNote): SessionLine | null {
  if (send === "review") return { text: "Chat changed. Not sent.", tone: "warning" };
  if (send === "saved" && state !== "needs-you") return { text: "Saved on this phone", tone: "muted" };
  if (state === "needs-you") {
    if (session.sessionState?.pendingApproval) return { text: "Needs approval", tone: "warning" };
    const dialog = session.sessionState?.pendingInput?.title;
    const question = isBrief ? "" : replyPreview(session.pendingAsk?.question ?? (typeof dialog === "string" ? dialog : ""));
    return { text: question || "Waiting for answer", tone: "warning" };
  }
  if (state === "working") {
    const agents = agentsOnlyActivityText(session);
    if (agents) return { text: agents, tone: "muted" };
    if (isBrief) return null;
    const todo = session.now?.todo;
    return todo
      ? { text: todo.text, tone: "muted", ...(todo.total > 1 ? { count: `${todo.at} of ${todo.total}` } : {}) }
      : { text: activityText(session), tone: "muted" };
  }
  if (sessionInterruption(session)) return { text: "Interrupted", tone: "danger" };
  if (state !== "unread" || isBrief) return null;
  // Its last words are from the middle of the work, and would read as a result.
  if (session.lastTurnOutcome === "failed" || session.lastTurnOutcome === "interrupted") return { text: "Stopped early", tone: "danger" };
  const gist = session.snippet?.role === "assistant" ? session.snippet.gist : undefined;
  return gist ? { text: gist, tone: "muted" } : null;
}
