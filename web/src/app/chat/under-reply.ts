/** What the lines under a finished reply share: when to ask the computer, what it said, and how long the room for it is kept. */
import { useContext, useEffect, useState, type RefObject } from "react";

import { onDaemonReachable } from "@/runtime/daemon-reachability";
import { Opening } from "./OpenReveal";

/** A row flung past is not read: it asks nothing. */
const DWELL_MS = 250;

/** `latest`, unless it holds the same things as before: a turn is summarised again with every streamed update. */
export function useSame<T>(latest: readonly T[]): readonly T[] {
  const [same, setSame] = useState(latest);
  if (same === latest || same.length === latest.length && same.every((one, index) => one === latest[index])) return same;
  setSame(latest);
  return latest;
}

/** Whether `place` has been within a screen of what is read for a moment. From then on it stays true. */
export function useNear(place: RefObject<Element | null>): boolean {
  const [near, setNear] = useState(false);
  useEffect(() => {
    const element = place.current;
    if (near || !element) return;
    if (typeof IntersectionObserver === "undefined") { setNear(true); return; }
    let dwell: ReturnType<typeof setTimeout> | undefined;
    const observer = new IntersectionObserver((entries) => {
      clearTimeout(dwell);
      if (entries.at(-1)!.isIntersecting) dwell = setTimeout(() => setNear(true), DWELL_MS);
    }, { root: element.closest(".chat-scroll"), rootMargin: "100% 0px" });
    observer.observe(element);
    return () => { clearTimeout(dwell); observer.disconnect(); };
  }, [place, near]);
  return near;
}

/**
 * What the computer says to `ask`, which `key` names; undefined until it has, and null when it will not say. Out of reach, it
 * is asked again when it answers. With no `key` nothing is asked.
 */
export function useAnswer<T>(key: string | null, ask: () => Promise<T>): T | null | undefined {
  const [answer, setAnswer] = useState<{ key: string; value: T | null }>();
  useEffect(() => {
    if (key === null) return;
    let gone = false;
    let stopWaiting: (() => void) | undefined;
    const read = () => {
      stopWaiting?.();
      stopWaiting = undefined;
      ask().then((value) => { if (!gone) setAnswer({ key, value }); }, (error: { status?: number }) => {
        if (gone) return;
        // A device that may not ask, or a chat that is gone, gets the same refusal every time.
        if (error.status !== undefined && error.status >= 400 && error.status < 500) setAnswer({ key, value: null });
        else stopWaiting = onDaemonReachable(read);
      });
    };
    read();
    return () => { gone = true; stopWaiting?.(); };
    // The key names everything the question depends on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return answer?.key === key ? answer?.value : undefined;
}

/**
 * Whether the room for an answer is kept. It is from the moment something is `waiting` for one, and after the answer until
 * nobody can see it go: before the chat is shown, or once `place` is out of sight, where the viewport keeps what is read.
 *
 * INVARIANT: what comes in under a reply never changes the height of what is on screen. A reader at the end would see all the
 * text above it move up, and one further up everything below.
 */
export function useHeld(place: RefObject<Element | null>, waiting: boolean): boolean {
  const { revealed } = useContext(Opening);
  const [held, setHeld] = useState(waiting);
  if (waiting && !held) setHeld(true);
  useEffect(() => {
    if (!held || waiting) return;
    const element = place.current;
    if (!revealed || !element || typeof IntersectionObserver === "undefined") { setHeld(false); return; }
    const observer = new IntersectionObserver((entries) => {
      if (!entries.at(-1)!.isIntersecting) setHeld(false);
    }, { root: element.closest(".chat-scroll") });
    observer.observe(element);
    return () => observer.disconnect();
  }, [place, held, waiting, revealed]);
  return held || waiting;
}
