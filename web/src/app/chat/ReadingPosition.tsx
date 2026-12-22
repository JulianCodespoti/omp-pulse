import { useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from "react";
import { useNavigationOwnership } from "@/components/ai-elements/navigation-ownership";
import { useTranscriptViewport, type ReadingPlace, type TranscriptViewport } from "@/components/ai-elements/transcript-viewport";
import type { OmpSessionController } from "@/runtime/omp-session-controller";
import { OpenReveal } from "./OpenReveal";

const places = new WeakMap<OmpSessionController, Map<string, ReadingPlace>>();
const MAX_PLACES = 24;
// An interrupted read may take several requests. Give it a bounded chance
// before falling back, but never jump underneath someone reading the fallback.
const RESTORE_TIMEOUT_MS = 4000;

type Props = ComponentProps<typeof OpenReveal> & {
  children: ReactNode;
  target: RefObject<TranscriptViewport | null>;
  sessionPath: string | null;
  controller: OmpSessionController;
};

/** Mounted once per Conversation visit, outside the scroller so layout cleanup
 * can still measure the old rows. A pixel scrollTop belongs to one particular
 * history window; the next visit may start with an entirely different page. */
export function ReadingPosition({ children, target, sessionPath, controller, rowsReady, ...reveal }: Props) {
  const viewport = useTranscriptViewport();
  const { hold, readingPlace, release, scrollRef } = viewport;
  const { setActive } = useNavigationOwnership();
  const [key] = useState(() => sessionPath && JSON.stringify([controller.getReceiptScope(), sessionPath]));
  const [saved] = useState(() => {
    const state = window.history.state;
    if (!key || (state?.path === sessionPath && typeof state.jumpToEntry === "string")) return null;
    return places.get(controller)?.get(key) ?? null;
  });
  const [restoring, setRestoring] = useState(Boolean(saved));
  const [timedOut, setTimedOut] = useState(false);
  useLayoutEffect(() => {
    if (!restoring) return;
    const timer = window.setTimeout(() => {
      setTimedOut(true);
      setRestoring(false);
    }, RESTORE_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [restoring]);
  const canSave = useRef(false);
  useLayoutEffect(() => {
    target.current = viewport;
    return () => { target.current = null; };
  }, [target, viewport]);
  useLayoutEffect(() => {
    canSave.current = rowsReady && !restoring && reveal.revealed;
  }, [rowsReady, restoring, reveal.revealed]);
  useLayoutEffect(() => () => {
    if (!key || !canSave.current) return;
    const cache = places.get(controller);
    cache?.delete(key);
    const place = readingPlace();
    if (!place) return;
    const next = cache ?? new Map();
    next.set(key, place);
    if (!cache) places.set(controller, next);
    if (next.size > MAX_PLACES) next.delete(next.keys().next().value);
  }, [controller, key, readingPlace]);

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!saved || timedOut || !rowsReady || !scroller) return;
    const { entryId, offset } = saved;
    let alive = true;
    let cancelHold: (() => void) | undefined;
    const current = () => alive && scrollRef.current === scroller;
    const events = new AbortController();
    const dispose = () => {
      if (!alive) return;
      alive = false;
      events.abort();
      cancelHold?.();
      controller.releaseRevealedEntry(entryId, current);
      setActive(false);
    };
    const finish = () => {
      // Cleanup can precede another attempt (Strict Mode or a provisional
      // window replacement). Only this attempt completing can reveal it.
      if (!alive) return;
      dispose();
      setRestoring(false);
    };
    const restore = async () => {
      const id = CSS.escape(entryId);
      const find = () => scroller.querySelector(`[data-reading-id="${id}"], [data-entry-id="${id}"]`);
      let row = find();
      if (!row) {
        const result = await controller.revealEntry(entryId, current);
        if (!current() || result !== "revealed") return;
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        if (!current()) return;
        row = find();
        if (!row) return;
      }
      release("program");
      const pinned = hold(row, offset, { restore: true });
      cancelHold = pinned.cancel;
      await pinned.done;
    };
    setActive(true);
    for (const event of ["pointerdown", "touchstart", "wheel", "keydown"]) {
      scroller.addEventListener(event, finish, { signal: events.signal, passive: true, capture: true });
    }
    // On a removed branch or a failed history read, keep the available tail.
    void restore().then(finish, finish);
    return dispose;
  }, [controller, hold, release, rowsReady, saved, scrollRef, setActive, timedOut]);

  return <>{children}<OpenReveal {...reveal} rowsReady={rowsReady} restoring={restoring} /></>;
}
