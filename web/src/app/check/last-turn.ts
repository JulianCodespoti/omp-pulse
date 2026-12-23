import { entriesToUiMessages } from "@/domain/messages";
import type { OmpEntry } from "@/domain/protocol";
import { buildTimeline } from "@/domain/timeline";
import { DaemonApi } from "@/runtime/rpc-client";
import { readTurnWork } from "@/runtime/turn-work";
import { readPairingToken } from "@/platform/browser-storage";
import { findMadeFiles } from "../chat/find-made-files";
import { summarizeTurns, TIMELINE_NAMES, type TurnSummary } from "../chat/TranscriptRows";

/** Pages read to reach what was asked. The steps of a longer turn come as one read (`readTurnWork`). */
const MAX_PAGES = 4;

export interface LastTurn extends TurnSummary {
  /** What the user asked for; empty when the turn began before what was read. */
  asked: string;
}

/**
 * The newest finished turn of a chat, as the chat itself sums it up. Null when it
 * holds none. What stands under its reply is known when this is: a card that
 * filled in bit by bit moved its buttons from under the thumb.
 */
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
      if (!turn) return null;
      const work = !turn.whole && turn.reply?.sourceEntryId ? await readTurnWork(session, turn.reply.sourceEntryId).catch(() => null) : null;
      const last = work ? { ...turn, ...work, whole: true } : turn;
      // Not known: `MadeFiles` asks again once it is on screen.
      if (last.reply) await findMadeFiles(session, last.reply, last.turn, last.startedAt).catch(() => undefined);
      return { ...last, asked };
    }
    before = part.before;
  }
}
