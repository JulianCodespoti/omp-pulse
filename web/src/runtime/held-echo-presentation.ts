import type { UiMessage } from "../domain/messages";
import type { QueuedPrompt } from "./offline-queue";
import { turnOutcome } from "./receipt-outcome";
import type { QueuedMessages } from "./omp-store";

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

/**
 * Hide the optimistic `local:` echo of a message omp is still holding.
 *
 * A message sent while the agent works goes to omp as a follow-up, and omp
 * holds it in its queue until the turn ends. QueuedMessagesBar shows it there
 * as a chip with Send now / Remove. The echo painted at send time stayed in the
 * transcript too, and once the receipt was accepted its status line cleared,
 * so one message read as both sent (a plain bubble) and unsent (a chip offering
 * to send it). While omp's own queue report holds the text, the chip is the
 * message; when omp delivers it the chip leaves and the transcript entry
 * replaces the echo, so the bubble appears exactly once.
 *
 * Echoes pair one-to-one, oldest first, with held occurrences of the same
 * trimmed text: an identical earlier message omp already delivered keeps its
 * bubble. The live-steered prefix and rows with a taken owner ID have left
 * the queue. A failed send never reached omp, so its echo (and Retry)
 * stays even when an identical message is queued. Read-only render projection;
 * the store keeps the echo, so delivery still reconciles it as before.
 */
export function hideHeldEchoes(
  messages: UiMessage[],
  queued: QueuedMessages,
  outbox: readonly QueuedPrompt[],
): UiMessage[] {
  if (queued.steering.length === 0 && queued.followUp.length === 0) return messages;
  const held = heldQueueCounts(queued);
  if (held.size === 0) return messages;
  let failed: Set<string> | null = null;
  let filtered: UiMessage[] | null = null;
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    const key = message.role === "user" && !message.sourceEntryId && message.id.startsWith("local:")
      ? message.text.trim() : "";
    const left = key ? held.get(key) ?? 0 : 0;
    if (left > 0) {
      failed ??= new Set(outbox.filter(entry => entry.state === "failed" && !turnOutcome(entry)).map(entry => entry.commandId));
      if (!failed.has(message.id.slice(6))) {
        held.set(key, left - 1);
        filtered ??= messages.slice(0, index);
        continue;
      }
    }
    filtered?.push(message);
  }
  return filtered ?? messages;
}

/** The optimistic echo of a message sent from this phone, not yet replaced by its transcript entry. */
function isLocalEcho(message: UiMessage): boolean {
  return message.role === "user" && !message.sourceEntryId && message.id.startsWith("local:");
}

/** The local echoes on screen at this moment: the baseline a live reply is measured against. */
export function localEchoIds(messages: readonly UiMessage[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const message of messages) if (isLocalEcho(message)) ids.add(message.id);
  return ids;
}

/**
 * Where a reply that streamed while a follow-up was sent belongs: before the
 * first local echo that was not on screen when the reply began, or -1 when
 * there is none.
 *
 * omp delivers a follow-up after the reply it interrupted, and writes it there:
 * a reload shows prompt, reply, follow-up. The echo of that follow-up is
 * appended to the list at send time, long before the reply commits, and the
 * commit used to push the reply after it. The follow-up read as sent before the
 * agent had started, and stayed so until the chat was reopened. Only the
 * phone's own sends are compared (the baseline is a set of ids, so no clock is
 * involved): the echo of the prompt that started this reply is in the baseline.
 */
export function midStreamEchoIndex(messages: readonly UiMessage[], baseline: ReadonlySet<string> | null): number {
  if (!baseline) return -1;
  return messages.findIndex((message) => isLocalEcho(message) && !baseline.has(message.id));
}

/**
 * Hold back an echo sent while a reply is streaming until that reply commits,
 * so it appears after the reply it follows rather than above it. A failed send
 * stays visible: its Retry is on the echo.
 */
export function hideMidStreamEchoes(
  messages: UiMessage[],
  baseline: ReadonlySet<string> | null,
  outbox: readonly QueuedPrompt[],
): UiMessage[] {
  if (midStreamEchoIndex(messages, baseline) < 0) return messages;
  const failed = new Set(outbox.filter((entry) => entry.state === "failed" && !turnOutcome(entry)).map((entry) => entry.commandId));
  return messages.filter((message) => !(isLocalEcho(message) && !baseline!.has(message.id) && !failed.has(message.id.slice(6))));
}
