import { useCallback, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from "react";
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
  const { readingPlace, resume } = viewport;
  const { setActive } = useNavigationOwnership();
  const [key] = useState(() => sessionPath && JSON.stringify([controller.getReceiptScope(), sessionPath]));
  // Null: nowhere to go back to, or no longer trying.
  const [saved, setSaved] = useState(() => {
    const state = window.history.state;
    if (!key || (state?.path === sessionPath && typeof state.jumpToEntry === "string")) return null;
    return places.get(controller)?.get(key) ?? null;
  });
  const [restoring, setRestoring] = useState(Boolean(saved));
  const giveUp = useCallback(() => {
    setSaved(null);
    setRestoring(false);
  }, []);
  useLayoutEffect(() => {
    if (!restoring) return;
    const timer = window.setTimeout(giveUp, RESTORE_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [restoring, giveUp]);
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

  // Asked for once, and the viewport does the rest: rows kept from the last visit show the place at once, a page still being
  // read brings it later. Asking again after that read had answered took back readers who had scrolled on meanwhile. Until
  // the chat shows, the place stands whatever is still loading in it; from then on it is the reader's.
  const there = useRef(false);
  useLayoutEffect(() => saved && !reveal.revealed ? resume(saved, () => {
    there.current = true;
    setRestoring(false);
  }) : undefined, [resume, reveal.revealed, saved]);

  useLayoutEffect(() => {
    if (!saved || !rowsReady) return;
    const { entryId } = saved;
    let alive = true;
    const current = () => alive;
    const done = () => {
      if (!alive) return;
      alive = false;
      controller.releaseRevealedEntry(entryId, current);
      setActive(false);
    };
    const read = async () => {
      if (await controller.revealEntry(entryId, current) !== "revealed") return;
      const { promise, resolve } = Promise.withResolvers<void>();
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      await promise;
    };
    setActive(true);
    void read().catch(() => { }).then(() => {
      // On a removed branch or a failed history read, keep the available tail.
      if (alive && !there.current) giveUp();
      done();
    });
    return done;
  }, [controller, giveUp, rowsReady, saved, setActive]);

  return <>{children}<OpenReveal {...reveal} rowsReady={rowsReady} restoring={restoring} /></>;
}
