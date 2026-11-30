import { useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";

import { advanceTo, hasStreamed, noteDrawing, noteReceived, noteShown, noteStreamed, REVEAL_ARRIVAL_MIN, REVEAL_COMMIT_MS, revealBudget, takeHandoff } from "@/domain/stream-pacing";

export interface RevealedText {
  /** The part of the text to draw now. */
  text: string;
  /** Still revealing: while the reply is live, and after it settles until what is left has been shown. */
  active: boolean;
}

/**
 * The part of a live reply to draw right now. `text` is what has arrived (the
 * store stays the truth: copy, history comparison and search all read it);
 * the result is a prefix of it that grows at the pace `revealBudget` sets.
 *
 * Only a reply that is streaming is paced. One that mounts already long (a
 * chat opened mid-turn) shows what it has and paces only what comes after, and
 * a hidden page shows everything at once, because its frames do not run.
 *
 * A reply that settles with text still waiting keeps revealing it, faster,
 * instead of snapping: this component, or the saved row that replaces the live
 * one (a different component, found through `takeHandoff`), carries on from
 * where the drawing stopped, so the end of a reply is typed like the rest.
 */
let nextRevealRunId = 1;

export function useRevealedText(text: string, live: boolean, arrival = false): RevealedText {
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const [initial] = useState(() => {
    if (live) return { shown: text.length, finishing: false };
    const resumed = takeHandoff(text);
    if (resumed > 0) return { shown: resumed, finishing: true };
    // `arrival`: this row has just reached the live edge. If it never streamed
    // here, it arrived whole (a catch-up after a dropped connection, a provider
    // that sends its text in one piece): type it, quickly, instead of dropping
    // the paragraph on the screen at once.
    if (arrival && text.length >= REVEAL_ARRIVAL_MIN && !hasStreamed(text)) return { shown: 0, finishing: true };
    return { shown: text.length, finishing: false };
  });
  const runIdRef = useRef<number>(0);
  if (runIdRef.current === 0) runIdRef.current = nextRevealRunId++;
  const shownRef = useRef(initial.shown);
  const finishingRef = useRef(initial.finishing);
  const prevLiveRef = useRef(live);
  const textRef = useRef(text);
  const lastRef = useRef(0);
  const carryRef = useRef(0);
  const frameRef = useRef(0);
  const tickRef = useRef<(now: number) => void>(() => {});

  if (!live && !finishingRef.current) {
    // Settling with text waiting continues here; anything else follows the text.
    if (prevLiveRef.current && shownRef.current < text.length) finishingRef.current = true;
    else shownRef.current = text.length;
  }

  useLayoutEffect(() => {
    textRef.current = text;
    prevLiveRef.current = live;
    if (live) {
      noteReceived(text.length, undefined, runIdRef.current);
      noteStreamed(text);
    }
  }, [text, live]);

  // The row is told it is arriving only after it has mounted (the transcript works out what is new in
  // a layout effect of its own), so the flag usually turns true in the commit after the mount. The
  // same rule as above, applied before the first paint: the row is never seen with the whole text.
  const arrivalSeen = useRef(arrival);
  useLayoutEffect(() => {
    if (!arrival || arrivalSeen.current) return;
    arrivalSeen.current = true;
    if (live || finishingRef.current || shownRef.current < text.length) return;
    if (text.length < REVEAL_ARRIVAL_MIN || hasStreamed(text)) return;
    shownRef.current = 0;
    finishingRef.current = true;
    redraw();
  }, [arrival, live, text]);

  const active = live || finishingRef.current;
  useEffect(() => {
    if (!active) return;
    const onVisibility = () => {
      if (document.visibilityState !== "hidden") return;
      shownRef.current = textRef.current.length;
      finishingRef.current = false;
      redraw();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [active]);

  // Own the rAF lifecycle per `active` session instead of tearing down and re-registering
  // on every incoming `text` chunk: a 60 Hz token stream otherwise cancels and re-schedules
  // the frame callback on every chunk even though `tick` already reads `textRef.current`.
  useEffect(() => {
    if (!active) return;
    const tick = (now: number) => {
      frameRef.current = 0;
      const target = textRef.current;
      const from = shownRef.current;
      if (from >= target.length) {
        // Caught up: the next arrival starts a fresh step instead of one that spans the idle time.
        lastRef.current = 0;
        carryRef.current = 0;
        if (finishingRef.current) {
          finishingRef.current = false;
          redraw();
        }
        return;
      }
      if (lastRef.current === 0) lastRef.current = now - REVEAL_COMMIT_MS;
      const dt = now - lastRef.current;
      if (dt >= REVEAL_COMMIT_MS) {
        const step = revealBudget(target.length - from, dt, carryRef.current, finishingRef.current);
        carryRef.current = step.carry;
        lastRef.current = now;
        if (step.chars > 0) {
          const next = advanceTo(target, from, step.chars);
          shownRef.current = next;
          noteShown(next, next - from, now, runIdRef.current);
          noteDrawing(target, next, now);
          redraw();
        }
      }
      frameRef.current = requestAnimationFrame(tick);
    };
    tickRef.current = tick;
    if (frameRef.current === 0 && (shownRef.current < textRef.current.length || finishingRef.current)) {
      frameRef.current = requestAnimationFrame(tick);
    }
    return () => {
      if (frameRef.current !== 0) {
        cancelAnimationFrame(frameRef.current);
        frameRef.current = 0;
      }
    };
  }, [active]);

  // Wake a parked loop when more text arrives, without touching an already-scheduled frame.
  useEffect(() => {
    if (active && frameRef.current === 0 && shownRef.current < text.length) {
      frameRef.current = requestAnimationFrame(tickRef.current);
    }
  }, [text, active]);

  if (!active) return { text, active: false };
  const upto = Math.min(shownRef.current, text.length);
  return { text: upto >= text.length ? text : text.slice(0, upto), active: true };
}
