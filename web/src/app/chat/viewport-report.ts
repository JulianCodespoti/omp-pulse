/** Tells the controller which end of the transcript the reader is at, and which rows are on the screen. */
import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import type { TranscriptViewport } from "@/components/ai-elements/transcript-viewport";

import type { OmpSessionController } from "../../runtime/omp-session-controller";

/** @param tailEchoId the message the reader has just sent, while it is the last row */
export function useViewportReport(
  controller: OmpSessionController,
  sessionPath: string | null,
  openGeneration: number,
  viewportRef: RefObject<TranscriptViewport | null>,
  tailEchoId: string | null,
): void {
  // The reader last moved up by hand. A message they send takes them back to the end (SendAnchor).
  const wentUp = useRef(false);
  // Viewport edge for transcript windowing: eviction always drops the FAR end
  // (oldest pages at the live edge, newest while scrolled up), so the
  // controller must know which edge the reader sits at. Passive listener,
  // same 48px epsilon the send path uses — no layout reads beyond what the
  // scroll event already dirties.
  useEffect(() => {
    const el = document.querySelector(".chat-scroll");
    if (!(el instanceof HTMLElement)) return;
    const report = () => {
      const fromTop = el.scrollTop + el.clientHeight;
      const overflows = el.scrollHeight > el.clientHeight + 48;
      controller.setAtBottom(
        overflows ? fromTop >= el.scrollHeight - 48 : el.scrollTop >= 2,
        // Lower half of what is held: the oldest end is the far one.
        overflows ? fromTop - el.clientHeight / 2 >= el.scrollHeight / 2 : false,
      );
    };
    report();
    el.addEventListener("scroll", report, { passive: true });
    wentUp.current = false;
    const offHeading = viewportRef.current?.onHeading((heading) => { wentUp.current = heading === "up"; });
    // Read only when the window is trimmed (controller `windowCap`) or moved.
    controller.setViewportMetrics(() => (el.isConnected ? {
      scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
      // A message just sent is held at the top while the reply grows into the room under it, and the view follows nothing
      // meanwhile. The end is on the screen of a reader who asks for older rows too, where the chat fits.
      awaitsNewest: viewportRef.current !== null && (viewportRef.current.isFollowing()
        || !wentUp.current && viewportRef.current.distanceFromBottom() <= 2),
      onScreen: () => {
        const { top, bottom } = el.getBoundingClientRect();
        // The line in place of folded steps is there for the steps. Not counted, they were dropped from the window with the
        // line still on the screen, and the text under it slid up by as much.
        const seen = [...el.querySelectorAll<HTMLElement>("[data-entry-id], [data-folded-from]")].filter((row) => {
          const box = row.getBoundingClientRect();
          return box.bottom > top && box.top < bottom;
        });
        // An opened run holds rows of its own; a folded one is named for its first and its last step.
        const rows = seen.filter((row) => !seen.some((other) => other !== row && row.contains(other)));
        const first = rows[0]?.dataset, last = rows.at(-1)?.dataset;
        return { first: first?.readingId ?? first?.entryId ?? first?.foldedTo, last: last?.entryId ?? last?.foldedFrom, atEnd: el.scrollHeight - el.scrollTop - el.clientHeight <= 1 };
      },
    } : null));
    return () => {
      el.removeEventListener("scroll", report);
      offHeading?.();
      controller.setViewportMetrics(null);
    };
  }, [controller, sessionPath, openGeneration]);
  useLayoutEffect(() => {
    if (tailEchoId) wentUp.current = false;
  }, [tailEchoId]);
}
