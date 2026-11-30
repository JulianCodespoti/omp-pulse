import type { UiPart } from "./messages";

type StreamKind = "text" | "thinking";

/** Reconcile the wire's aggregate text without repeating earlier text blocks. */
export function mergeStreamText(parts: readonly UiPart[], text: string): UiPart[] {
  return mergeStreamKind(parts, "text", text);
}

/** The aggregate thinking text of a message: what the delta frame's `th` edits. */
export function streamedThinking(parts: readonly UiPart[]): string {
  let text = "";
  for (const part of parts) if (part.kind === "thinking" && !part.redacted) text += part.text;
  return text;
}

/**
 * Same for the aggregate thinking text (the delta frame's `th`). A part that
 * only says reasoning was hidden holds no text, so it is neither kept as a
 * prefix nor taken for the block that is growing.
 */
export function mergeStreamThinking(parts: readonly UiPart[], text: string): UiPart[] {
  return mergeStreamKind(parts, "thinking", text);
}

function mergeStreamKind(parts: readonly UiPart[], kind: StreamKind, text: string): UiPart[] {
  const streams = (part: UiPart): boolean => part.kind === kind && !(part.kind === "thinking" && part.redacted);
  let last = -1;
  for (let i = parts.length - 1; i >= 0; i--) {
    if (streams(parts[i])) {
      last = i;
      break;
    }
  }
  // The daemon sends a full frame whenever a block appears, so a growing block
  // already has its part; a missing one is the first characters of the newest.
  if (last < 0) return text ? [...parts, { kind, text } as UiPart] : [...parts];

  let offset = 0;
  let replaced = false;
  return parts.map((part, index) => {
    if (!streams(part)) return part;
    const own = (part as Extract<UiPart, { kind: StreamKind }>).text;
    if (!replaced && index !== last && text.startsWith(own, offset)) {
      offset += own.length;
      return part;
    }
    // Deltas do not encode block boundaries. Keep unchanged leading blocks,
    // then use one suffix rather than guess boundaries inside replaced text.
    const next = replaced ? "" : text.slice(offset);
    replaced = true;
    return own === next ? part : { ...part, text: next } as UiPart;
  });
}
