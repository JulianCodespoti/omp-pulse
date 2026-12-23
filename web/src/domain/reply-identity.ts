import type { UiMessage } from "./messages";
import type { JsonObject } from "./protocol";

/**
 * Which reply of a conversation a copy is.
 *
 * A reply reaches the phone twice: while it is written, and as the line omp
 * saves in the session file. Nothing in the stream names that line, and many
 * providers name the reply itself late or never. Until these rules the phone
 * matched on the provider's id alone, so a reply that got its id after it began
 * was shown twice, once under each name.
 *
 * What the two copies always share is where the reply started: the API, the
 * provider, the model and the start time omp gave it. Across 227,000 saved
 * replies in 4,700 session files no two of one file agree on all four. All four
 * are needed: a time on its own is also carried by other work started in the
 * same moment, so a copy missing any of them is never matched on the rest.
 */
export function replyStart(raw: JsonObject): string | undefined {
  const { api, provider, model, timestamp } = raw;
  if (raw.role !== undefined && raw.role !== "assistant") return undefined;
  if (typeof api !== "string" || !api.trim() || typeof provider !== "string" || !provider.trim()
    || typeof model !== "string" || !model.trim() || typeof timestamp !== "number" || !Number.isSafeInteger(timestamp)) return undefined;
  return `started:${JSON.stringify([api, provider, model, timestamp])}`;
}

type Copy = Pick<UiMessage, "responseKey" | "startKey" | "sourceEntryId">;

/** The provider's own name for the reply; `responseKey` falls back to where it started. */
function named(copy: Copy): string | undefined {
  return copy.responseKey !== copy.startKey && copy.responseKey?.trim() ? copy.responseKey : undefined;
}

/**
 * Whether two copies are one reply: true, false, or null when what they carry
 * cannot say. The saved line's own id settles it when both have one, then the
 * provider's id. A start in common never overrides two ids that differ.
 */
function compare(a: Copy, b: Copy): boolean | null {
  if (a.sourceEntryId && b.sourceEntryId) return a.sourceEntryId === b.sourceEntryId;
  const first = named(a), second = named(b);
  if (first && second) return first === second;
  return a.startKey && b.startKey ? a.startKey === b.startKey : null;
}

export const sameReply = (a: Copy, b: Copy): boolean => compare(a, b) === true;
/** Known to be two replies. Copies that cannot be compared are not. */
export const otherReply = (a: Copy, b: Copy): boolean => compare(a, b) === false;
