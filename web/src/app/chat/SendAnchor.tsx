import { useLayoutEffect, useRef } from "react";

import { useTranscriptViewport } from "@/components/ai-elements/transcript-viewport";
import { useAppearance } from "@/platform/appearance";

/**
 * ChatGPT's send: your message scrolls to the top of the view and the reply
 * streams into the room below it. While the reply fits in that room the view
 * stays put. Once it outgrows the room, the view starts following the growing
 * edge (Appearance → Auto-scroll "Follow"), so a long reply can be watched as
 * it is written; with "Stay put" the reader scrolls, or taps the Down button.
 * A reader who touched the view since the send is never followed.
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
  // Asked when the reply outgrows the room, long after the send.
  const following = useRef(false);
  following.current = useAppearance().autoScroll === "follow";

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
    void hold(sent, gap, { glide: true, room: true, thenFollow: () => following.current });
  }, [sentId, hold, scrollRef]);

  return null;
}
