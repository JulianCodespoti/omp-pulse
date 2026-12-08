import { useEffect, useLayoutEffect, useReducer, useRef } from "react";

import { advanceTo, noteReceived, noteShown, noteStreamed, REVEAL_COMMIT_MS, revealBudget } from "@/domain/stream-pacing";

export interface RevealedText {
  /** The part of the text to draw now. */
  text: string;
  /** Still revealing: the reply is live and paced. */
  active: boolean;
}

/**
 * The part of a live reply to draw right now. `text` is what has arrived (the
 * store stays the truth: copy, history comparison and search all read it);
 * with `paced`, the result is a prefix of it that grows at the pace
 * `revealBudget` sets.
 *
 * Only a reply that is streaming is paced. One that mounts already long (a
 * chat opened mid-turn) shows what it has and paces only what comes after; a
 * hidden page shows everything at once, because its frames do not run; and a
 * reply that stops streaming shows whole at once, as Tern's does. With the
 * pacer's lag a few hundred milliseconds that is the last few words, and the
 * saved row that replaces the live one has nothing to continue.
 *
 * Every live reply is recorded with `noteStreamed`, paced or not, so its saved
 * row does not play an entrance over text that is already on screen.
 */
let nextRevealRunId = 1;

export function useRevealedText(text: string, live: boolean, paced: boolean): RevealedText {
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const pacing = live && paced;
  const runIdRef = useRef<number>(0);
  if (runIdRef.current === 0) runIdRef.current = nextRevealRunId++;
  const shownRef = useRef(text.length);
  const textRef = useRef(text);
  const lastRef = useRef(0);
  const frameRef = useRef(0);
  const tickRef = useRef<(now: number) => void>(() => {});

  // Not pacing: the drawing follows the text, so pacing that starts later starts from here.
  if (!pacing) shownRef.current = text.length;

  useLayoutEffect(() => {
    textRef.current = text;
    if (!live) return;
    noteStreamed(text);
    if (paced) noteReceived(text.length, undefined, runIdRef.current);
  }, [text, live, paced]);

  useEffect(() => {
    if (!pacing) return;
    const onVisibility = () => {
      if (document.visibilityState !== "hidden") return;
      shownRef.current = textRef.current.length;
      redraw();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [pacing]);

  // Own the rAF lifecycle per pacing session instead of tearing down and re-registering
  // on every incoming `text` chunk: a 60 Hz token stream otherwise cancels and re-schedules
  // the frame callback on every chunk even though `tick` already reads `textRef.current`.
  useEffect(() => {
    if (!pacing) return;
    const tick = (now: number) => {
      frameRef.current = 0;
      const target = textRef.current;
      const from = shownRef.current;
      if (from >= target.length) {
        // Caught up: the next arrival starts a fresh step instead of one that spans the idle time.
        lastRef.current = 0;
        return;
      }
      if (lastRef.current === 0) lastRef.current = now - REVEAL_COMMIT_MS;
      const dt = now - lastRef.current;
      if (dt >= REVEAL_COMMIT_MS) {
        lastRef.current = now;
        const next = advanceTo(target, from, revealBudget(target.length - from, dt));
        if (next <= from) {
          // The rest is a unit still arriving (see `advanceTo`): park until more text comes.
          lastRef.current = 0;
          return;
        }
        shownRef.current = next;
        noteShown(next, next - from, now, runIdRef.current);
        redraw();
      }
      frameRef.current = requestAnimationFrame(tick);
    };
    tickRef.current = tick;
    if (frameRef.current === 0 && shownRef.current < textRef.current.length) {
      frameRef.current = requestAnimationFrame(tick);
    }
    return () => {
      if (frameRef.current !== 0) {
        cancelAnimationFrame(frameRef.current);
        frameRef.current = 0;
      }
      lastRef.current = 0;
    };
  }, [pacing]);

  // Wake a parked loop when more text arrives, without touching an already-scheduled frame.
  useEffect(() => {
    if (pacing && frameRef.current === 0 && shownRef.current < text.length) {
      frameRef.current = requestAnimationFrame(tickRef.current);
    }
  }, [text, pacing]);

  if (!pacing) return { text, active: false };
  const upto = Math.min(shownRef.current, text.length);
  return { text: upto >= text.length ? text : text.slice(0, upto), active: true };
}
