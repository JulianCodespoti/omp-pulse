import type { UiMessage } from "../domain/messages";
import { ownsLocalSend } from "../domain/local-send-provenance";
import type { QueuedPrompt } from "./offline-queue";
import type { QueuedMessages } from "./omp-store";
import { turnOutcome } from "./receipt-outcome";

export function isPendingIntent(entry: QueuedPrompt): boolean {
  return entry.state === "saved" || entry.state === "dispatching" || entry.state === "uncertain";
}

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
 * "older row never proves a newer send" comparison. */
function canonicalIntents(
  messages: readonly UiMessage[], entries: readonly QueuedPrompt[], clockShift: number,
): Set<string> {
  const rows = new Map<string, UiMessage[]>();
  for (const message of messages) {
    if (message.role !== "user" || (!message.sourceEntryId && message.id.startsWith("local:"))) continue;
    const key = rowKey(message.text, message.parts.filter(part => part.kind === "image").length);
    const bucket = rows.get(key);
    if (bucket) bucket.push(message); else rows.set(key, [message]);
  }
  const matched = new Set<string>();
  for (const entry of [...entries].sort((a, b) => b.createdAt - a.createdAt)) {
    if (entry.state === "saved" || entry.state === "dispatching"
      || (entry.state === "failed" && !turnOutcome(entry)) || entry.receipt?.code === "agents_busy") continue;
    const bucket = rows.get(rowKey(entry.text, entry.imageCount));
    const row = bucket?.at(-1);
    // A known older transcript row is never evidence for this newer intent.
    // Compared on the phone's clock: a computer running behind (WSL drifts)
    // stamped its row before the phone sent it, so the raw comparison never
    // matched and the delivered message sat in the bar for good.
    if (!row || (row.createdAt && row.createdAt.getTime() + clockShift + CLOCK_SLACK_MS < entry.createdAt)) continue;
    bucket!.pop();
    matched.add(entry.commandId);
  }
  return matched;
}

/**
 * The earliest transcript row loaded, on the phone's clock, or null when there is none to judge by.
 * The transcript is a window on the end of the conversation. A turn that runs for a long time scrolls
 * the messages sent during it out of that window, where no row can ever be matched to them.
 */
function windowStart(messages: readonly UiMessage[], clockShift: number): number | null {
  let start: number | null = null;
  for (const message of messages) {
    if (!message.createdAt || (!message.sourceEntryId && message.id.startsWith("local:"))) continue;
    const at = message.createdAt.getTime() + clockShift;
    if (start === null || at < start) start = at;
  }
  return start;
}

/** Read-only projection of the active credential's retained intents. Native
 * persistence survives a WebView/controller; its rowless intents need no local
 * echo proof. Existing local echoes still require their exact live provenance. */
export function projectPendingIntents(
  messages: UiMessage[], entries: readonly QueuedPrompt[], sessionPath: string | null,
  scope: string, controller: object, mode: "browser" | "native", queued?: QueuedMessages,
  clockShift = 0,
): { messages: UiMessage[]; pending: QueuedPrompt[]; localEntries: Map<UiMessage, QueuedPrompt> } {
  const localEntries = new Map<UiMessage, QueuedPrompt>();
  if (!scope || !sessionPath) return { messages, pending: [], localEntries };
  const scoped = entries.filter(entry => entry.sessionPath === sessionPath);
  const canonical = mode === "native" ? canonicalIntents(messages, scoped, clockShift) : new Set<string>();
  const held = new Map<string, number>();
  if (mode === "native" && queued) {
    const steering = queued.liveSteered ? queued.steering.slice(queued.liveSteered) : queued.steering;
    for (const text of [...steering, ...queued.followUp]) held.set(text.trim(), (held.get(text.trim()) ?? 0) + 1);
  }
  const heldIds = new Set<string>();
  for (const entry of scoped) {
    if (entry.state !== "accepted" && entry.state !== "received" && entry.state !== "running") continue;
    const count = held.get(entry.text.trim()) ?? 0;
    if (count > 0 && !canonical.has(entry.commandId)) {
      heldIds.add(entry.commandId);
      held.set(entry.text.trim(), count - 1);
    }
  }
  // A delivered message sent before everything the transcript still shows has been consumed long since (a
  // steer lands at the next step, a follow-up when the turn ends and omp's own queue, above, still holds
  // it until then). Its row is further up, out of the window: waiting to match it left "Queued" and
  // "Delivered" rows in the bar for the rest of a long turn.
  const start = mode === "native" && queued ? windowStart(messages, clockShift) : null;
  const passed = new Set<string>();
  if (start !== null) {
    for (const entry of scoped) {
      if (entry.state !== "accepted" && entry.state !== "received" && entry.state !== "running") continue;
      if (!canonical.has(entry.commandId) && !heldIds.has(entry.commandId) && entry.createdAt + CLOCK_SLACK_MS < start) passed.add(entry.commandId);
    }
  }
  const intents = new Map(scoped.filter(entry => isPendingIntent(entry) || (mode === "native"
    && (entry.state === "accepted" || entry.state === "received" || entry.state === "running"
      || entry.state === "failed" || turnOutcome(entry) === "refused")))
    .map(entry => [entry.commandId, entry]));
  const owned = new Set<string>();
  const retained = mode === "native" ? new Map(scoped.map(entry => [entry.commandId, entry])) : intents;
  let filtered: UiMessage[] | null = null;
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    const entry = message.role === "user" && !message.sourceEntryId && message.id.startsWith("local:")
      ? retained.get(message.id.slice(6)) : undefined;
    if (entry && (canonical.has(entry.commandId) || heldIds.has(entry.commandId)
      || !ownsLocalSend(message, entry, scope, controller) || owned.has(entry.commandId))) {
      filtered ??= messages.slice(0, index);
      continue;
    }
    if (entry && intents.has(entry.commandId)) { owned.add(entry.commandId); localEntries.set(message, entry); }
    filtered?.push(message);
  }
  const pending = [...intents.values()].filter(entry => !owned.has(entry.commandId)
    && !canonical.has(entry.commandId) && !heldIds.has(entry.commandId) && !passed.has(entry.commandId))
    .sort((a, b) => a.createdAt - b.createdAt || a.commandId.localeCompare(b.commandId));
  return { messages: filtered ?? messages, pending, localEntries };
}
