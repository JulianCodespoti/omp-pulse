import { entriesToUiMessages } from "@/domain/messages";
import type { OmpEntry } from "@/domain/protocol";
import { buildTimeline } from "@/domain/timeline";
import { DaemonApi } from "@/runtime/rpc-client";
import { readPairingToken } from "@/platform/browser-storage";
import { summarizeTurns, TIMELINE_NAMES, type TurnSummary } from "../chat/TranscriptRows";

/** Pages read to reach where a turn began. A longer turn is shown from there on. */
const MAX_PAGES = 4;

export interface LastTurn extends TurnSummary {
  /** What the user asked for; empty when the turn began before what was read. */
  asked: string;
}

/** The newest finished turn of a chat, as the chat itself sums it up. Null when it holds none. */
export async function readLastTurn(session: string, signal: AbortSignal): Promise<LastTurn | null> {
  const api = new DaemonApi(readPairingToken());
  let entries: OmpEntry[] = [];
  let before: number | undefined;
  for (let page = 1; ; page++) {
    const part = await api.historyPage(session, before, signal);
    entries = [...part.entries, ...entries];
    const messages = entriesToUiMessages(entries);
    const asked = messages.findLast((message) => message.role === "user")?.text ?? "";
    if (asked || part.before === null || page === MAX_PAGES) {
      const turn = [...summarizeTurns(buildTimeline(messages, [], TIMELINE_NAMES, [])).values()].at(-1);
      return turn ? { ...turn, asked } : null;
    }
    before = part.before;
  }
}
