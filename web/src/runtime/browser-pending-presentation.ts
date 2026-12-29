import { slotOf, typedText, type UiMessage } from "../domain/messages";
import { bySendOrder, ownsLocalSend } from "../domain/local-send-provenance";
import type { QueuedPrompt } from "./offline-queue";
import { NO_QUEUED_MESSAGES, type QueuedMessages } from "./omp-store";
import { turnOutcome } from "./receipt-outcome";

export function isPendingIntent(entry: QueuedPrompt): boolean {
  return entry.state === "saved" || entry.state === "dispatching" || entry.state === "uncertain";
}

/** A saved send hasn't left this device. Once a POST is on its way a
 * matching row could be ours, but a missing or uncertain receipt for this
 * very id takes precedence, even if the row inherited our local slot. A
 * later positive answer wins: an absence check can overtake the POST. */
export function needsOwnStatus(entry: QueuedPrompt, neverArrived?: ReadonlySet<string>): boolean {
  if (entry.state === "saved") return true;
  if (entry.state === "uncertain" && entry.receiptBinding != null) return true;
  return isPendingIntent(entry) && neverArrived?.has(entry.commandId) === true;
}

/** A withdrawal may reach us before the receipt, or the receipt after
 * the owner has gone. Neither another chip leaving nor matching text is
 * enough. Never hide a local send that has not been acknowledged. */
export function wasWithdrawn(entry: QueuedPrompt, queued?: QueuedMessages): boolean {
  if (entry.state === "completed" && (entry.receipt?.code ?? entry.error) === "queued_message_removed") return true;
  return (entry.state === "received" || entry.state === "forwarded" || entry.state === "running" || entry.state === "completed")
    && queued?.withdrawnCommandIds?.includes(entry.commandId) === true;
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
 * way. Once asked, only a later receipt can confirm that send. */
function canonicalIntents(
  messages: readonly UiMessage[], entries: readonly QueuedPrompt[], { taken, notTaken }: Record<"taken" | "notTaken", ReadonlySet<string>>,
  clockShift: number, neverArrived: ReadonlySet<string>,
): Map<string, UiMessage | undefined> {
  const rows = new Map<string, UiMessage[]>(), matched = new Map<string, UiMessage | undefined>();
  /** The rows that are none of these messages, by their words. */
  const others = new Set<UiMessage>();
  const lost = new Set(entries.filter((entry) => needsOwnStatus(entry, neverArrived)).map((entry) => `local:${entry.commandId}`));
  const byId = new Map(entries.map((entry) => [`local:${entry.commandId}`, entry]));
  // A prompt shown on an earlier visit can now be outside the window.
  // Reserve just its row: it must not take a second equal prompt as well.
  const used = new Set<string>();
  for (const [id, entry] of byId) {
    const { shownRow, receipt } = entry;
    if (shownRow && receipt && turnOutcome(entry) === "interrupted" && receipt.commandId === entry.commandId
      && receipt.createdAt <= shownRow.at && shownRow.at <= receipt.updatedAt) {
      matched.set(id, undefined);
      used.add(shownRow.id);
    }
  }
  for (const message of messages) {
    if (message.sourceEntryId && used.has(message.sourceEntryId)) continue;
    const words = typedText(message);
    if (words === null || isEcho(message)) continue;
    const slot = slotOf(message);
    if (slot.startsWith("local:") && !matched.has(slot) && !lost.has(slot) && !outsideLifetime(message, byId.get(slot))) {
      matched.set(slot, message);
      continue;
    }
    others.add(message);
    const key = rowKey(words, message.parts.filter(part => part.kind === "image").length);
    const bucket = rows.get(key);
    if (bucket) bucket.push(message); else rows.set(key, [message]);
  }
  const isOpen = (id: string) => !taken.has(id) && !matched.has(id) && !lost.has(id);
  const newestFirst = [...entries].sort((a, b) => bySendOrder(b, a));
  for (const entry of newestFirst) {
    const id = `local:${entry.commandId}`;
    if (!isOpen(id) || notTaken.has(id) || entry.state === "saved" || entry.state === "dispatching"
      || (entry.state === "failed" && !turnOutcome(entry)) || entry.receipt?.code === "agents_busy") continue;
    const bucket = rows.get(rowKey(entry.text, entry.imageCount));
    const row = bucket?.findLast((other) => isMade(other, madeBetween(entry))) ?? bucket?.findLast((other) => !outsideLifetime(other, entry));
    // A known older transcript row is never evidence for this newer intent.
    // Compared on the phone's clock: a computer running behind (WSL drifts)
    // stamped its row before the phone sent it, so the raw comparison never
    // matched and the delivered message sat in the bar for good.
    if (!row || (row.createdAt && row.createdAt.getTime() + clockShift + CLOCK_SLACK_MS < entry.createdAt)) continue;
    bucket!.splice(bucket!.indexOf(row), 1);
    others.delete(row);
    matched.set(id, row);
  }
  const claim = (spanOf: (entry: QueuedPrompt) => Span | undefined) => {
    for (const entry of newestFirst) {
      const id = `local:${entry.commandId}`, span = isOpen(id) && isCommand(entry) ? spanOf(entry) : undefined;
      const row = span && [...others].findLast((other) => isMade(other, span));
      if (!row) continue;
      others.delete(row);
      matched.set(id, row);
    }
  };
  claim(madeBetween);
  // An agent can take long to start. The command it died over has run if the file gained a message until then that is nobody
  // else's, and sent again it would run twice.
  claim((entry) => turnOutcome(entry) === "interrupted" && entry.receipt ? [entry.receipt.createdAt, entry.receipt.updatedAt] : undefined);
  return matched;
}

/** Pair only actual file rows, in the same order as the Outbox. A local echo, a live frame and a receipt alone do not count. */
export function shownPrompts(
  saved: readonly UiMessage[], entries: readonly QueuedPrompt[], waiting: readonly UiMessage[], clockShift: number,
): Map<QueuedPrompt, NonNullable<QueuedPrompt["shownRow"]>> {
  const shown = new Map<QueuedPrompt, NonNullable<QueuedPrompt["shownRow"]>>();
  const candidates = entries.filter(entry => !entry.shownRow && (entry.state === "running" || entry.state === "received"
    || turnOutcome(entry) === "interrupted" || isPendingIntent(entry)));
  if (!candidates.length) return shown;
  const notTaken = new Set(waiting.map(row => row.id));
  const pairs = canonicalIntents(saved, entries, { taken: NO_SENDS, notTaken }, clockShift, NO_SENDS);
  for (const entry of candidates) {
    const id = `local:${entry.commandId}`, row = pairs.get(id);
    if (!row?.sourceEntryId || notTaken.has(id)) continue;
    const at = row.startedAt ?? row.createdAt?.getTime();
    if (at === undefined || !Number.isFinite(at) || entry.receipt && at < entry.receipt.createdAt) continue;
    // A file update can beat the acknowledgement. In that case remember
    // only a row that actually replaced this echo, not a same-text guess.
    if (isPendingIntent(entry) && row.slotKey !== id) continue;
    const exact = typedText(row)?.trim() === entry.text.trim() && row.parts.filter(part => part.kind === "image").length === entry.imageCount;
    if (exact || isCommand(entry) && !isPendingIntent(entry)) shown.set(entry, { id: row.sourceEntryId, at });
  }
  return shown;
}

/** omp can say a command in other words than it was sent in (a prompt template stands for more), or run it and say nothing. */
const isCommand = ({ text }: QueuedPrompt) => text.startsWith("/");

/** How long omp takes at most to make a message of a prompt once it has it, and an agent to start for one. */
const MADE_WITHIN_MS = 2_000, SLOWEST_START_MS = 30_000;
type Span = readonly [from: number, to: number];
/**
 * When omp made this prompt into a message, on the computer's clock. It does that as it gets the prompt, whatever the message
 * waits for then, so this names a message whose words do not.
 */
export function madeBetween(entry: QueuedPrompt): Span | undefined {
  const { receipt, state } = entry;
  if (!receipt || isPendingIntent(entry) || state === "failed" && !turnOutcome(entry)) return undefined;
  const { createdAt, updatedAt } = receipt;
  // Until the turn ends, the last change was omp having it, however long it was held before that for want of a free agent.
  // How a turn ended says nothing of how long the prompt was on its way.
  const had = state === "received" || state === "running" ? updatedAt : turnOutcome(entry) ? createdAt : Math.min(updatedAt, createdAt + SLOWEST_START_MS);
  // No row made by the next process can be a command the last one was holding.
  return [createdAt, turnOutcome(entry) === "interrupted" ? Math.min(updatedAt, had + MADE_WITHIN_MS) : had + MADE_WITHIN_MS];
}
/** Even matching words (or a slot inherited on those words) can be another phone's send, before ours or after omp died. */
function outsideLifetime({ startedAt, createdAt }: UiMessage, entry: QueuedPrompt | undefined): boolean {
  if (!entry?.receipt) return false;
  const had = madeBetween(entry)?.[0];
  if (startedAt !== undefined && had !== undefined && startedAt < had) return true;
  const at = startedAt ?? createdAt?.getTime();
  return at !== undefined && turnOutcome(entry) === "interrupted" && at > entry.receipt.updatedAt;
}
function isMade({ startedAt, createdAt }: UiMessage, span: Span | undefined): boolean {
  const at = startedAt ?? createdAt?.getTime();
  return span !== undefined && at !== undefined && span[0] <= at && at <= span[1];
}

/** Row times on the phone's clock. A reply start and a receipt already
 * share the computer's clock, so keep those times as they are. */
function windowSpan(messages: readonly UiMessage[], clockShift: number) {
  let first = Infinity, lastSaved = -Infinity, lastPrompt = -Infinity, last = -Infinity;
  let openingReply = -Infinity, latestReply = -Infinity;
  for (const message of messages) {
    if (!message.createdAt || isEcho(message)) continue;
    const at = message.createdAt.getTime() + clockShift;
    const reply = message.role === "assistant" ? message.startedAt ?? -Infinity : -Infinity;
    if (message.sourceEntryId) {
      if (first === Infinity) openingReply = reply;
      first = Math.min(first, at);
      lastSaved = Math.max(lastSaved, at);
      if (typedText(message) !== null) lastPrompt = Math.max(lastPrompt, (message.startedAt ?? message.createdAt.getTime()) + clockShift);
    }
    latestReply = Math.max(latestReply, reply);
    last = Math.max(last, at);
  }
  return { first, lastSaved, lastPrompt, last, openingReply, latestReply };
}

/**
 * Which of the messages sent from here one in omp's queue is. A command stands there written out, so in nobody's words. Of
 * several it can be, omp holds the last ones in the order they were sent: it takes the first ones first. `had`: whether the
 * computer had a message when omp told of that queue, as far as is known. One it got since is not in it.
 */
export function sentBehind(queued: QueuedMessages, waiting: readonly UiMessage[], itemId: string, had: ReadonlyMap<string, boolean>): string | undefined {
  const chips = [...queued.steering.map((text, index) => ({ text: text.trim(), id: queued.steeringIds?.[index] })), ...queued.followUp.map((text, index) => ({ text: text.trim(), id: queued.followUpIds?.[index] }))];
  const item = chips.find(({ id }) => id === itemId);
  if (!item) return undefined;
  const sent = waiting.filter(({ id }) => had.get(id) !== false).map(({ id, text }) => ({ id, text: text.trim() }));
  const texts = new Set(chips.map(({ text }) => text)), mine = new Set(waiting.map(({ text }) => text.trim())), isWrittenOut = !mine.has(item.text);
  const alike = chips.filter(({ text }) => isWrittenOut ? !mine.has(text) : text === item.text);
  const all = sent.filter(({ text }) => isWrittenOut ? text.startsWith("/") && !texts.has(text) : text === item.text);
  const known = all.filter(({ id }) => had.get(id));
  const last = (known.length < alike.length ? all : known).slice(-alike.length);
  return last[Math.min(alike.indexOf(item), last.length - 1)]?.id;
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
  /** When the file's newest message was written, on the computer's clock: it need not be on the branch shown. */
  writtenAt?: number;
  /** What is held need not reach the end of the file as it is now. */
  isStale?: boolean;
  waiting?: readonly UiMessage[];
  /** What was sent and the chat does not show, in turns a tree move left behind or further down: omp had it. */
  left?: readonly UiMessage[];
  /** The next reply answers something else. */
  busy?: boolean;
  /** omp is known to be at work on nothing, so nothing waits in its queue either. */
  isIdle?: boolean;
  hasEarlier?: boolean;
  neverArrived?: ReadonlySet<string>;
  /** The reader is further up, and the newest rows are not held. */
  hasLater?: boolean;
  /** omp went on in a copy of this chat: what it took of these messages stands there, and never here. */
  movedOn?: boolean;
}

/** The current page cannot say whether an interrupted send before it ran. This is a view, never outbox state. */
export type PendingSend = QueuedPrompt & { readonly beforeWindow?: true };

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
 *   goes on past the time it was sent: the conversation tail, where the preview will
 *   appear. Above the running reply it read as what the reply answers; held
 *   back until the reply ended, it was nowhere at all.
 * - Otherwise the transcript, as what the next reply answers.
 *
 * Chips pair one-to-one with waiting messages of the same trimmed text, oldest
 * first. A failed send never reached omp, nor did one the computer says it does
 * not know, so neither stands behind a chip. A chip that has nobody's words is
 * a command, written out: the last ones sent, since omp runs one at once if it can.
 *
 * What still waited in omp's queue as its agent died never ran. It is in the
 * bar, to be sent again: nothing else has the words. */
export function projectPendingIntents(
  messages: UiMessage[], entries: readonly QueuedPrompt[], sessionPath: string | null, scope: string, controller: object,
  { queued, queueHeardAt = Infinity, clockShift = 0, writtenAt = -Infinity, isStale = false, waiting = NONE, left = NONE, busy = false, isIdle = false, hasEarlier = true, hasLater = false, neverArrived = NO_SENDS, movedOn = false }: ChatView = {},
): { messages: UiMessage[]; pending: PendingSend[]; localEntries: Map<UiMessage, QueuedPrompt> } {
  const localEntries = new Map<UiMessage, QueuedPrompt>();
  const scoped = scope && sessionPath ? entries.filter(entry => entry.sessionPath === sessionPath && !wasWithdrawn(entry, queued)) : [];
  if (scoped.length === 0 && waiting.length === 0) return { messages, pending: [], localEntries };
  const sent = new Map(scoped.map(entry => [entry.commandId, entry]));
  const notTaken = new Set(waiting.map(message => message.id));
  // omp heard these and the file does not have them yet.
  const taken = new Set(messages.filter(message => isEcho(message) && !notTaken.has(message.id)).map(message => message.id));
  const canonical = canonicalIntents(left.length > 0 ? [...left, ...messages] : messages, scoped, { taken, notTaken }, clockShift, neverArrived);
  // The transcript is a window on the end of the conversation. A delivered message sent before everything it
  // still shows has been consumed long since (a steer lands at the next step, a follow-up when the turn ends
  // and omp's own queue, below, still holds it until then). Its row is further up: waiting to match it left
  // "Queued" and "Delivered" rows in the bar for the rest of a long turn. A chat held from its first row has
  // nothing further up, so there the message is still to come.
  const { first, last, ...span } = windowSpan(messages, clockShift), lastSaved = Math.max(span.lastSaved, writtenAt + clockShift);
  // A send can take a while to get there: what counts is when the computer had it, and what omp told of its queue since.
  const reachedAt = ({ createdAt, receipt }: QueuedPrompt) => receipt ? receipt.createdAt + clockShift : createdAt;
  const isQueueKnown = (entry: QueuedPrompt) => queued !== undefined && queued !== NO_QUEUED_MESSAGES && queueHeardAt > reachedAt(entry);
  const hasReached = ({ state }: QueuedPrompt) => state === "received" || state === "running" || state === "completed" || state === "forwarded";
  // Reading up to the answer, but not yet to the prompt a fraction of a
  // second before it, used to bring its bubble back below the entire chat.
  const isFurtherUp = (entry: QueuedPrompt) => hasEarlier && first !== Infinity && (reachedAt(entry) + CLOCK_SLACK_MS < first
    || entry.receipt !== undefined && hasReached(entry) && !turnOutcome(entry) && entry.receipt.updatedAt < span.openingReply);
  const passed = (entry: QueuedPrompt) => {
    const { state } = entry;
    if (movedOn) return hasReached(entry) || turnOutcome(entry) !== null;
    // What omp has taken has its row, below the ones held. Of a message that it took on the way the computer says
    // no more than that omp received it, until the turn ends: it is taken once omp's queue is without it.
    // This includes desktop commands. A gap below the reader can predate the handoff: hiding a template
    // just because there are more pages left it nowhere until the next queue update arrived.
    if (hasLater && (state === "running" || state === "completed" || hasReached(entry) && isQueueKnown(entry))) return true;
    return isFurtherUp(entry) && (hasReached(entry) && isIdle && !busy || (hasReached(entry) || state === "accepted") && isQueueKnown(entry));
  };
  // A page starting after the interruption cannot prove that omp took the message. It used to make the only
  // copy disappear after reopening a long chat. Keep it for review, distinct from a known gap in the file.
  const isCutOff = (entry: QueuedPrompt) => turnOutcome(entry) === "interrupted" && !canonical.has(`local:${entry.commandId}`)
    && (!isStale || entry.receipt !== undefined && entry.receipt.updatedAt + clockShift < lastSaved);
  const held = queued ? heldQueueCounts(queued) : new Map<string, number>();
  const heldIds = new Set<string>();
  const inQueue = (commandId: string, text: string): void => {
    const count = held.get(text.trim()) ?? 0;
    if (count === 0) return;
    heldIds.add(commandId);
    held.set(text.trim(), count - 1);
  };
  for (const message of waiting) {
    const commandId = message.id.slice(6), entry = sent.get(commandId);
    if (entry && (entry.state === "failed" && !turnOutcome(entry) || needsOwnStatus(entry, neverArrived))) continue;
    inQueue(commandId, message.text);
  }
  // The app restarts and forgets its echoes; what it saved of a delivered message is all there is until the row comes.
  const isDelivered = ({ state }: QueuedPrompt) => state === "accepted" || state === "received" || state === "running";
  const isOpen = (entry: QueuedPrompt) => {
    const id = `local:${entry.commandId}`;
    return !heldIds.has(entry.commandId) && !canonical.has(id) && !taken.has(id) && (notTaken.has(id) || isDelivered(entry));
  };
  for (const entry of scoped) if (isOpen(entry) && !notTaken.has(`local:${entry.commandId}`)) inQueue(entry.commandId, entry.text);
  let chips = [...held.values()].reduce((sum, count) => sum + count, 0);
  for (const entry of scoped.toReversed()) if (chips > 0 && isOpen(entry) && isCommand(entry) && hasReached(entry) && isQueueKnown(entry)) {
    heldIds.add(entry.commandId);
    chips -= 1;
  }
  const inBar = new Set<string>(), consumed = new Set<string>();
  for (const entry of scoped) {
    const { commandId, state } = entry, id = `local:${commandId}`, waits = notTaken.has(id);
    if (movedOn && passed(entry) || waits && canonical.has(id)) consumed.add(commandId);
    else if (isCutOff(entry)) inBar.add(commandId);
    if (consumed.has(commandId) || inBar.has(commandId) || !isOpen(entry)) continue;
    const sentAt = entry.createdAt + CLOCK_SLACK_MS;
    // A command can leave no row. Once it is done, whatever the file gained since is what it had to show, if all of that has
    // been read. Of one handed to a desktop nobody says that it is done, but it no longer waits when omp's queue is without it.
    const isDone = (waits && state === "completed" || isCommand(entry) && state === "forwarded" && isQueueKnown(entry))
      && !isStale && (entry.receipt ? reachedAt(entry) : sentAt) < lastSaved;
    if (passed(entry) || isDone) consumed.add(commandId);
    // A quick reply can finish before the POST answers. A saved prompt
    // could be this template written out, or someone else's message. Keep
    // its status, not a second question under the answer, until we know.
    else if (waits && (state === "dispatching" || state === "uncertain") && isCommand(entry)
      && span.lastPrompt + CLOCK_SLACK_MS >= entry.createdAt) inBar.add(commandId);
    else if (waits && !turnOutcome(entry)) {
      // Lost frames may include omp taking the prompt. The end of a quick
      // reply then put the prompt below its own answer for up to a second.
      // Keep it in the bar until the file or the queue places it.
      const overtaken = entry.receipt && hasReached(entry) && entry.receipt.createdAt < span.latestReply;
      if (busy || overtaken || sentAt < last && state !== "forwarded") inBar.add(commandId);
    }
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
    if (inBar.has(commandId) || notTaken.has(message.id) && (heldIds.has(commandId) || consumed.has(commandId))
      || entry && (heldIds.has(commandId)
        || !ownsLocalSend(message, entry, scope, controller) || owned.has(commandId))) {
      filtered ??= messages.slice(0, index);
      continue;
    }
    if (entry && intents.has(entry.commandId)) { owned.add(entry.commandId); localEntries.set(message, entry); }
    filtered?.push(message);
  }
  // A completed refusal can have no echo at all after reopening Director.
  // Retire only the orphan notice, not a bubble or an unresolved send.
  const pastTurn = (entry: QueuedPrompt) => {
    const outcome = turnOutcome(entry);
    return outcome && outcome !== "interrupted" && (hasLater || isFurtherUp(entry)
      || entry.receipt && span.lastPrompt > entry.receipt.updatedAt + clockShift + CLOCK_SLACK_MS);
  };
  const pending = scoped.filter(entry => inBar.has(entry.commandId) || intents.has(entry.commandId) && !owned.has(entry.commandId)
    && !canonical.has(`local:${entry.commandId}`) && !heldIds.has(entry.commandId) && !consumed.has(entry.commandId) && !pastTurn(entry))
    .map((entry): PendingSend => turnOutcome(entry) === "interrupted" && isFurtherUp(entry) ? { ...entry, beforeWindow: true } : entry)
    .sort((a, b) => bySendOrder(a, b) || a.commandId.localeCompare(b.commandId));
  return { messages: filtered ?? messages, pending, localEntries };
}
