import type { OmpStore } from "./omp-store";
import { getLinkState } from "./link-state";

/** Which saved reply the person is looking at. Never use the listing's
 * revision: the computer can have finished a turn the phone hasn't read. */
export function offlineReply(state: OmpStore | undefined, path: string): string | undefined {
  if (navigator.onLine !== false && !state?.offline && getLinkState().kind === "live"
    && !(state?.awaitsComputer && state.transcript.saved.length)) return undefined;
  if (!state || state.sessionPath !== path || state.agentWorking) return "unknown";
  const { live, behind, below, unsaved, lines, saved } = state.transcript;
  if (live || behind || below || unsaved.length) return "unknown";
  const last = saved.at(-1);
  const line = lines.findLast(item => item.type === "message");
  if (!last?.sourceEntryId || last.sourceEntryId !== line?.id) return "unknown";
  return line.replyRevision ?? "unknown";
}
