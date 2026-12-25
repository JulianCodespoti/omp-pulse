import type { UiMessage } from "./messages";

type Words = Pick<UiMessage, "role" | "text" | "customType">;

/**
 * Words of the agent's own, which it gives its reader to read, copy or listen to. Not what an extension notes in the chat, though
 * that is on the agent's side of it too. Five such notes came in after an answer: they were taken for the newest steps, the answer
 * went behind the line in place of older ones, and copying it copied a note.
 */
export function hasReplyActions(message: Words): boolean {
  return message.role === "assistant" && message.customType === undefined && message.text.trim().length > 0;
}

/**
 * What the agent stopped to say, not a sentence on the way to its next call. It can be in the middle of a turn: omp sends an
 * agent that has left something undone back to work, and what it had just told its reader is still an answer.
 */
export function isAnswer(message: Words & Pick<UiMessage, "stopReason">): boolean {
  return hasReplyActions(message) && message.stopReason !== undefined && message.stopReason !== "toolUse";
}

/** The replies that are always shown whole: the newest words, and every answer of the turn they are in. */
export function repliesToRead(messages: readonly UiMessage[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role === "user" && ids.size) break;
    if (ids.size ? isAnswer(message) : hasReplyActions(message)) ids.add(message.id);
  }
  return ids;
}
