import { slotOf, type UiMessage } from "../domain/messages";
import { ownsLocalSend } from "../domain/local-send-provenance";
import type { QueuedPrompt } from "./offline-queue";
import { NO_QUEUED_MESSAGES, type QueuedMessages } from "./omp-store";
import { turnOutcome } from "./receipt-outcome";

export function isPendingIntent(entry: QueuedPrompt): boolean {
  return entry.state === "saved" || entry.state === "dispatching" || entry.state === "uncertain";
}

const isEcho = (message: UiMessage) => message.role === "user" && !message.sourceEntryId && message.id.startsWith("local:");

function rowKey(text: string, images: number): string {
  return JSON.stringify([text.trim(), images]);
}

/** Phone clock minus computer clock can wobble by a drift step between two
 * frames; a row stamped this much "before" the send is still its echo. */
const CLOCK_SLACK_MS = 1_000;

/** Canonical rows consume reached intents newest-first, including successful
 * sends, so a repeated prompt's older receipt cannot claim its newer row.
 * Transcript rows carry the computer's clock and intents the phone's:
 * `clockShift` (phone minus computer) puts them on one clock before the
 * "older row never proves a newer send" comparison. A message this app still
 * shows as sent (`echoed`) is the transcript's to pair with its row.
 *
 * A send whose answer was lost is settled by its id: the daemon keeps every one
 * it ever took. Until it has been asked, a row with the same words is taken for
 * the message, which it nearly always is, and the words are on screen either
 * way. One the daemon does not know (`neverArrived`) is none of the rows,
 * whatever they say; "continue" sent twice used to lose the one that was lost. */
function canonicalIntents(
  messages: readonly UiMessage[], entries: readonly QueuedPrompt[], echoed: ReadonlySet<string>, clockShift: number,
  neverArrived: ReadonlySet<string>,
): Set<string> {
  const rows = new Map<string, UiMessage[]>(), matched = new Set<string>();
  const lost = new Set(entries.filter((entry) => entry.state === "uncertain" && neverArrived.has(entry.commandId)).map((entry) => `local:${entry.commandId}`));
  for (const message of messages) {
    if (message.role !== "user" || isEcho(message)) continue;
    const slot = slotOf(message);
    if (slot.startsWith("local:") && !lost.has(slot)) {
      matched.add(slot);
      continue;
    }
    const key = rowKey(message.text, message.parts.filter(part => part.kind === "image").length);
    const bucket = rows.get(key);
    if (bucket) bucket.push(message); else rows.set(key, [message]);
  }
  for (const entry of [...entries].sort((a, b) => b.createdAt - a.createdAt)) {
    if (echoed.has(`local:${entry.commandId}`) || matched.has(`local:${entry.commandId}`) || lost.has(`local:${entry.commandId}`) || entry.state === "saved" || entry.state === "dispatching"
      || (entry.state === "failed" && !turnOutcome(entry)) || entry.receipt?.code === "agents_busy") continue;
    const bucket = rows.get(rowKey(entry.text, entry.imageCount));
    const row = bucket?.at(-1);
    // A known older transcript row is never evidence for this newer intent.
    // Compared on the phone's clock: a computer running behind (WSL drifts)
    // stamped its row before the phone sent it, so the raw comparison never
    // matched and the delivered message sat in the bar for good.
    if (!row || (row.createdAt && row.createdAt.getTime() + clockShift + CLOCK_SLACK_MS < entry.createdAt)) continue;
    bucket!.pop();
    matched.add(`local:${entry.commandId}`);
  }
  return matched;
}

/** When the first and the last saved row, and the last row of any kind, were written, on the phone's clock. */
function windowSpan(messages: readonly UiMessage[], clockShift: number): { first: number; lastSaved: number; last: number } {
  let first = Infinity, lastSaved = -Infinity, last = -Infinity;
  for (const message of messages) {
    if (!message.createdAt || isEcho(message)) continue;
    const at = message.createdAt.getTime() + clockShift;
    if (message.sourceEntryId) {
      first = Math.min(first, at);
      lastSaved = Math.max(lastSaved, at);
    }
    last = Math.max(last, at);
  }
  return { first, lastSaved, last };
}

/** How many messages of each text omp's own queue still holds. */
export function heldQueueCounts(queued: QueuedMessages): Map<string, number> {
  const counts = new Map<string, number>();
  const count = (items: readonly string[], ids: readonly string[] | undefined, start: number) => {
    for (let index = start; index < items.length; index++) {
      if (ids?.[index]?.startsWith("taken-")) continue;
      const text = items[index]!.trim();
      counts.set(text, (counts.get(text) ?? 0) + 1);
    }
  };
  count(queued.steering, queued.steeringIds, queued.liveSteered ?? queued.steering.length);
  count(queued.followUp, queued.followUpIds, 0);
  return counts;
}

const NONE: readonly UiMessage[] = [], NO_SENDS: ReadonlySet<string> = new Set();

/** What else is known of the chat the intents are shown in. */
interface ChatView {
  queued?: QueuedMessages;
  /** When omp told of that queue, on the phone's clock. */
  queueHeardAt?: number;
  clockShift?: number;
  waiting?: readonly UiMessage[];
  busy?: boolean;
  hasEarlier?: boolean;
  neverArrived?: ReadonlySet<string>;
  /** The reader is further up, and the newest rows are not held. */
  hasLater?: boolean;
  /** omp went on in a copy of this chat: what it took of these messages stands there, and never here. */
  movedOn?: boolean;
}

/** Read-only projection of the active credential's retained intents. Native
 * persistence survives a WebView/controller; its rowless intents need no local
 * echo proof. Existing local echoes still require their exact live provenance.
 *
 * A message omp has not taken yet (`waiting`) is in exactly one place, and
 * never in none:
 *
 * - omp's own queue holds it: its chip is the message. The echo beside it read
 *   as sent (a plain bubble) and unsent (a chip offering to send it) at once.
 * - A turn that answers something else is running (`busy`), or the transcript
 *   goes on past the time it was sent: the queue bar, where that chip will
 *   appear. Above the running reply it read as what the reply answers; held
 *   back until the reply ended, it was nowhere at all.
 * - Otherwise the transcript, as what the next reply answers.
 *
 * Chips pair one-to-one with waiting messages of the same trimmed text, oldest
 * first. A failed send never reached omp, nor did one the computer says it does
 * not know, so neither stands behind a chip. */
export function projectPendingIntents(
  messages: UiMessage[], entries: readonly QueuedPrompt[], sessionPath: string | null, scope: string, controller: object,
  { queued, queueHeardAt = Infinity, clockShift = 0, waiting = NONE, busy = false, hasEarlier = true, hasLater = false, neverArrived = NO_SENDS, movedOn = false }: ChatView = {},
): { messages: UiMessage[]; pending: QueuedPrompt[]; localEntries: Map<UiMessage, QueuedPrompt> } {
  const localEntries = new Map<UiMessage, QueuedPrompt>();
  const scoped = scope && sessionPath ? entries.filter(entry => entry.sessionPath === sessionPath) : [];
  if (scoped.length === 0 && waiting.length === 0) return { messages, pending: [], localEntries };
  const sent = new Map(scoped.map(entry => [entry.commandId, entry]));
  const notTaken = new Set(waiting.map(message => message.id));
  // omp heard these and the file does not have them yet.
  const taken = new Set(messages.filter(message => isEcho(message) && !notTaken.has(message.id)).map(message => message.id));
  const canonical = canonicalIntents(messages, scoped, new Set([...notTaken, ...taken]), clockShift, neverArrived);
  // The transcript is a window on the end of the conversation. A delivered message sent before everything it
  // still shows has been consumed long since (a steer lands at the next step, a follow-up when the turn ends
  // and omp's own queue, below, still holds it until then). Its row is further up: waiting to match it left
  // "Queued" and "Delivered" rows in the bar for the rest of a long turn. A chat held from its first row has
  // nothing further up, so there the message is still to come.
  const { first, lastSaved, last } = windowSpan(messages, clockShift);
  // A send can take a while to get there: what counts is when the computer had it, and what omp told of its queue since.
  const reachedAtOf = ({ createdAt, receipt }: QueuedPrompt) => receipt ? receipt.createdAt + clockShift : createdAt;
  const isQueueKnown = (entry: QueuedPrompt) => queued !== undefined && queued !== NO_QUEUED_MESSAGES && queueHeardAt > reachedAtOf(entry);
  const passed = (entry: QueuedPrompt) => {
    const { state } = entry, reachedAt = reachedAtOf(entry), queueKnown = isQueueKnown(entry);
    const reached = state === "received" || state === "running" || state === "completed";
    if (movedOn) return reached || turnOutcome(entry) !== null;
    // What omp has taken has its row, below the ones held. Of a message that it took on the way the computer says
    // no more than that omp received it, until the turn ends: it is taken once omp's queue is without it.
    if (hasLater && reached && (state !== "received" || queueKnown)) return true;
    return (reached || state === "accepted") && queueKnown && hasEarlier && first !== Infinity && reachedAt + CLOCK_SLACK_MS < first;
  };
  const held = queued ? heldQueueCounts(queued) : new Map<string, number>();
  const heldIds = new Set<string>();
  const inQueue = (commandId: string, text: string): boolean => {
    const count = held.get(text.trim()) ?? 0;
    if (count > 0) {
      heldIds.add(commandId);
      held.set(text.trim(), count - 1);
    }
    return count > 0;
  };
  const inBar = new Set<string>(), consumed = new Set<string>();
  for (const message of waiting) {
    const commandId = message.id.slice(6), entry = sent.get(commandId);
    const isKnown = !(entry?.state === "failed" && !turnOutcome(entry) || entry?.state === "uncertain" && neverArrived.has(commandId));
    if (isKnown && inQueue(commandId, message.text)) continue;
    if (!entry) continue;
    const sentAt = entry.createdAt + CLOCK_SLACK_MS;
    // A command can have run in other words than the ones sent (a prompt template), or leave no row. Once
    // it is done, whatever the file gained since is what it had to show. Of one handed to a desktop nobody says
    // that it is done, but it no longer waits when omp's queue is without it, or when nothing runs.
    const isDone = entry.state === "completed" || entry.state === "forwarded" && entry.text.startsWith("/") && (!busy || isQueueKnown(entry));
    if (passed(entry) || isDone && sentAt < lastSaved) consumed.add(commandId);
    else if ((busy || sentAt < last) && entry.state !== "forwarded" && !turnOutcome(entry)) inBar.add(commandId);
  }
  // The app restarts and forgets its echoes; what it saved of a delivered message is all there is until the row comes.
  for (const entry of scoped) {
    if (movedOn && passed(entry)) consumed.add(entry.commandId);
    if (entry.state !== "accepted" && entry.state !== "received" && entry.state !== "running") continue;
    if (canonical.has(`local:${entry.commandId}`) || heldIds.has(entry.commandId) || taken.has(`local:${entry.commandId}`)) continue;
    if (!inQueue(entry.commandId, entry.text) && passed(entry)) consumed.add(entry.commandId);
  }
  const intents = new Map(scoped.filter(entry => isPendingIntent(entry)
    || entry.state === "accepted" || entry.state === "received" || entry.state === "running"
    || entry.state === "failed" || turnOutcome(entry) === "refused")
    .map(entry => [entry.commandId, entry]));
  const owned = new Set<string>();
  let filtered: UiMessage[] | null = null;
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    const commandId = isEcho(message) ? message.id.slice(6) : "";
    const entry = commandId ? sent.get(commandId) : undefined;
    if (notTaken.has(message.id) && (heldIds.has(commandId) || inBar.has(commandId) || consumed.has(commandId))
      || entry && (heldIds.has(commandId)
        || !ownsLocalSend(message, entry, scope, controller) || owned.has(commandId))) {
      filtered ??= messages.slice(0, index);
      continue;
    }
    if (entry && intents.has(entry.commandId)) { owned.add(entry.commandId); localEntries.set(message, entry); }
    filtered?.push(message);
  }
  const pending = scoped.filter(entry => inBar.has(entry.commandId) || intents.has(entry.commandId) && !owned.has(entry.commandId)
    && !canonical.has(`local:${entry.commandId}`) && !heldIds.has(entry.commandId) && !consumed.has(entry.commandId))
    .sort((a, b) => a.createdAt - b.createdAt || a.commandId.localeCompare(b.commandId));
  return { messages: filtered ?? messages, pending, localEntries };
}
