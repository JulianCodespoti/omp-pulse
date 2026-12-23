import { entriesToUiMessages, type UiMessage } from "@/domain/messages";
import { readPairingToken } from "@/platform/browser-storage";
import { DaemonApi } from "./rpc-client";

export interface TurnWork {
  /** The turn's assistant messages, with little of each call's output. */
  turn: UiMessage[];
  startedAt?: number;
}

/** A turn is read again only after this many others: its rows come and go with the window of messages in memory. */
const MAX = 20;
const read = new Map<string, Promise<TurnWork | null>>();

/** The whole turn that `reply` ends, for one whose beginning is not on this phone; null when it is too long to read. */
export function readTurnWork(session: string, reply: string): Promise<TurnWork | null> {
  const key = `${session}\n${reply}`;
  const known = read.get(key);
  if (known) return known;
  const asked = new DaemonApi(readPairingToken()).turnWork(session, reply).then(({ entries, whole }) => {
    if (!whole) return null;
    const messages = entriesToUiMessages(entries);
    const asks = messages.findLastIndex((message) => message.role === "user");
    return { turn: messages.slice(asks + 1).filter((message) => message.role === "assistant"), startedAt: messages[asks]?.createdAt?.getTime() };
  });
  read.set(key, asked);
  asked.catch(() => read.delete(key));
  if (read.size > MAX) read.delete(read.keys().next().value!);
  return asked;
}
