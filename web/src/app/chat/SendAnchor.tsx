import { useLayoutEffect, useRef } from "react";

import { useTranscriptViewport } from "@/components/ai-elements/transcript-viewport";

/**
 * ChatGPT's send: your message scrolls to the top of the view and the reply
 * streams into the room below it. The view stays put, also once the reply has
 * outgrown that room: text that moves while it is read cannot be read. The
 * reader scrolls, or taps the Down button, and from the end on it is followed.
 *
 * The room is NOT given back when the turn ends: a short reply would jump down
 * the moment it finished. It goes as the reply grows or the reader scrolls up.
 *
 * `sentId` is the optimistic echo at the tail (null otherwise).
 */
export function SendAnchor({ sentId }: { sentId: string | null }) {
  const { hold, scrollRef } = useTranscriptViewport();
  // Opening a chat whose newest message is still an echo is not a send.
  const seen = useRef(sentId);

  useLayoutEffect(() => {
    if (!sentId || sentId === seen.current) return;
    seen.current = sentId;
    const content = scrollRef.current?.firstElementChild;
    const sent = Array.from(content?.querySelectorAll("[data-user-turn]") ?? []).at(-1);
    if (!content || !sent) return;
    // The clearance the first message gets under the header pills.
    const gap = parseFloat(getComputedStyle(content).paddingTop) || 0;
    // Gliding: the old reply slides away and the sent message rises to the top, instead of one frame
    // replacing the other (measured: 540 px of scroll in a single step).
    void hold(sent, gap, { glide: true, room: true });
  }, [sentId, hold, scrollRef]);

  return null;
}
