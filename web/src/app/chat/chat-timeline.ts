/** The transcript as a list of items, and the messages in it that are drawn differently for being the newest. */
import { useMemo, useRef } from "react";

import type { UiMessage } from "../../domain/messages";
import { buildTimeline } from "../../domain/timeline";
import type { OmpStoreApi } from "../../runtime/omp-store";
import { useStoreValue } from "../store-hooks";
import { TIMELINE_NAMES } from "./TranscriptRows";

export type ChatTimeline = ReturnType<typeof useChatTimeline>;

/** @param shownMessages `messages`, and what was sent from here and is in no file yet */
export function useChatTimeline(store: OmpStoreApi, messages: UiMessage[], shownMessages: UiMessage[]) {
  // Keep unchanged runs memoized while the streaming tail changes every token.
  const previousTimeline = useRef<ReturnType<typeof buildTimeline>>([]);
  const timelineRevision = useStoreValue(store, (state) => state.timelineRevision);
  return useMemo(() => {
    const tl = buildTimeline(shownMessages, previousTimeline.current, TIMELINE_NAMES);
    previousTimeline.current = tl;
    let lastId: string | null = null;
    let lastTextId: string | null = null;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]!;
      if (message.role !== "assistant") continue;
      lastId ??= message.id;
      if (message.text.trim()) {
        lastTextId = message.id;
        break;
      }
    }
    // Thinking → "latest": the one message holding the newest thought of the
    // newest turn. Only that thought stays open; earlier ones fold.
    let latestThoughtId: string | null = null;
    for (let i = shownMessages.length - 1; i >= 0 && shownMessages[i]!.role !== "user"; i--) {
      if (shownMessages[i]!.parts.some((part) => part.kind === "thinking")) {
        latestThoughtId = shownMessages[i]!.id;
        break;
      }
    }
    // Date dividers do not have a message body and cannot load rich content.
    let plainRows = 0;
    for (const item of tl) {
      if (item.kind === "day") continue;
      if (item.kind !== "message" || item.message.parts.length !== 1 || item.message.parts[0]?.kind !== "text") {
        plainRows = 0;
        break;
      }
      plainRows++;
    }
    return { timeline: tl, lastAssistantId: lastId, lastTextAssistantId: lastTextId, latestThoughtId, plainRows };
  }, [messages, shownMessages, timelineRevision]);
}
