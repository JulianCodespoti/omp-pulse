/** Which rows have just arrived at the end of the open chat. Only they enter with a movement. */
import { useLayoutEffect, useRef, useState } from "react";

import { slotOf, type UiMessage } from "../../domain/messages";

export function useArrivingRows(messages: readonly UiMessage[], sessionPath: string | null): ReadonlySet<string> {
  // INVARIANT: arrivingIds tracks ids that ARRIVED at the live tail, never
  // during render. The previous implementation mutated a ref inside useMemo,
  // which is a render side effect: StrictMode double-invoke adds ids twice and
  // React may discard/recompute a memo at will. Bookkeeping now lives in a
  // layout effect so the render stays pure; the effect walks backwards from the
  // tail and stops at the first already-seen id, so a prepended history page
  // (head insert) yields an empty fresh set and mounts silently. That is
  // required for scroll anchoring: rows that start at opacity 0 are invisible
  // and the browser skips them when choosing an anchor, so the viewport would
  // jump by the height of the inserted page.
  const seenMessageIdsRef = useRef<Set<string> | null>(null);
  const prevSessionPathRef = useRef<string | null>(null);
  const [arrivingIds, setArrivingIds] = useState<Set<string>>(
    () => new Set<string>(),
  );
  useLayoutEffect(() => {
    // Session switch: the store clears messages to [] before the history fetch,
    // so the first non-empty page (empty -> 50) must NOT animate. Invalidate
    // seen so the next effect treats that page as pre-existing. If messages is
    // already populated at switch time (rare), snapshot it directly.
    if (prevSessionPathRef.current !== sessionPath) {
      prevSessionPathRef.current = sessionPath;
      if (messages.length === 0) {
        seenMessageIdsRef.current = null;
      } else {
        seenMessageIdsRef.current = new Set(messages.map(slotOf));
      }
      setArrivingIds((prev) => (prev.size === 0 ? prev : new Set<string>()));
      // When we invalidated (empty case) the next invocation will populate
      // seen; otherwise we already did. Either way nothing animates this frame.
      if (messages.length === 0) return;
      if (seenMessageIdsRef.current !== null) return;
    }
    if (seenMessageIdsRef.current === null) {
      // The first page that is not empty is what the chat opened with, never an arrival. An empty
      // one seeds nothing: StrictMode runs this effect twice at a session switch, and the second
      // run used to seed from the still-empty list, so the page that followed was all "new".
      if (messages.length > 0) seenMessageIdsRef.current = new Set(messages.map(slotOf));
      return;
    }
    const ids = messages.map(slotOf);
    const seen = seenMessageIdsRef.current;
    const fresh = new Set<string>();
    for (let i = ids.length - 1; i >= 0; i--) {
      const id = ids[i];
      if (seen.has(id)) break;
      fresh.add(id);
    }
    for (const id of ids) seen.add(id);
    // Entrance must fire exactly once per newly-arrived message and never
    // replay. fresh holds only tail arrivals since last commit; update state
    // only when it differs to avoid an extra render per token when messages
    // is unchanged (the effect does not run then anyway, but guards the
    // prepend case where fresh is empty yet prev already is).
    setArrivingIds((prev) => {
      if (fresh.size === 0) return prev.size === 0 ? prev : new Set<string>();
      if (prev.size === fresh.size) {
        let same = true;
        for (const id of fresh)
          if (!prev.has(id)) {
            same = false;
            break;
          }
        if (same) return prev;
      }
      return fresh;
    });
  }, [messages, sessionPath]);
  return arrivingIds;
}
