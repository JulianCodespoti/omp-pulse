import { mayMakeFiles } from "@/domain/checks";
import { madeFileCandidates, madeFiles } from "@/domain/made-files";
import { slotOf, type UiMessage } from "@/domain/messages";
import { readPairingToken } from "@/platform/browser-storage";
import { readFileInfo } from "@/runtime/file-info";
import { DaemonApi } from "@/runtime/rpc-client";
import { madeKey, noteMade } from "./made-files-known";

/** `MAX_CALLS` in src/server/http/files/changed.rs. The last of a long turn are the likeliest to have made its results. */
const MAX_CALLS = 200;

/** The calls of `turn` that could have made a file no one names. */
export const makingCalls = (turn: readonly UiMessage[]): string[] =>
  turn.flatMap(({ parts }) => parts.flatMap((part) => part.kind === "tool" && mayMakeFiles(part) ? part.callId : [])).slice(-MAX_CALLS);

/** Look up what `reply`'s turn made before it is drawn, so that `MadeFiles` has it from the first frame. */
export async function findMadeFiles(session: string, reply: UiMessage, turn: readonly UiMessage[], startedAt?: number): Promise<void> {
  const candidates = madeFileCandidates(reply.text, turn);
  const paths = [...new Set([...candidates.named, ...candidates.written])];
  const calls = makingCalls(turn);
  const [info, changed] = await Promise.all([
    paths.length ? readFileInfo(session, paths) : [],
    calls.length && reply.sourceEntryId ? new DaemonApi(readPairingToken()).changedFiles(session, reply.sourceEntryId, calls) : [],
  ]);
  const files = madeFiles(candidates, info, startedAt, changed);
  noteMade(madeKey(session, slotOf(reply)), files);
  noteMade(madeKey(session, reply.id), files);
}
