import { useCallback, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from "react";
import { useNavigationOwnership } from "@/components/ai-elements/navigation-ownership";
import { useTranscriptViewport, type ReadingPlace, type TranscriptViewport } from "@/components/ai-elements/transcript-viewport";
import { timelineMarkers, type TimelineMarkerInput } from "@/domain/timeline";
import { MAX_READING_PLACES } from "@/runtime/offline-cache";
import type { TranscriptRecord } from "@/runtime/transcript-record";
import type { OmpSessionController } from "@/runtime/omp-session-controller";
import { OpenReveal } from "./OpenReveal";
import type { Steps } from "./step-folds";
import { HeldRows } from "./under-reply";

/** Where a reader left a chat, and which of its steps were in view: the place is not there to come back to behind a fold. */
interface Left {
  readonly place: ReadingPlace;
  readonly steps: Steps;
  readonly rooms: ReadonlyMap<string, number>;
}

const places = new WeakMap<OmpSessionController, Map<string, Left>>();
// An interrupted read may take several requests. Give it a bounded chance
// before falling back, but never jump underneath someone reading the fallback.
const RESTORE_TIMEOUT_MS = 4000;

const chatKey = (controller: OmpSessionController, sessionPath: string): string => JSON.stringify([controller.getReceiptScope(), sessionPath]);

/** Where the reader left a chat in the middle, until the visit that takes them back there has begun. */
export const placeLeft = (controller: OmpSessionController, sessionPath: string | null): Left | undefined =>
  sessionPath ? places.get(controller)?.get(chatKey(controller, sessionPath)) : undefined;

type Props = Omit<ComponentProps<typeof OpenReveal>, "restoring" | "restored"> & {
  children: ReactNode;
  target: RefObject<TranscriptViewport | null>;
  sessionPath: string | null;
  controller: OmpSessionController;
  /** The steps as last drawn (step-folds.ts). */
  drawn: RefObject<{ readonly steps: Steps }>;
};

/** Mounted once per Conversation visit, outside the scroller so layout cleanup
 * can still measure the old rows. A pixel scrollTop belongs to one particular
 * history window; the next visit may start with an entirely different page. */
export function ReadingPosition({ children, target, sessionPath, controller, drawn, rowsReady, ...reveal }: Props) {
  const viewport = useTranscriptViewport();
  const { readingPlace, resume } = viewport;
  const { setActive } = useNavigationOwnership();
  const [key] = useState(() => sessionPath && chatKey(controller, sessionPath));
  const [left] = useState(() => {
    const state = window.history.state;
    return state?.path === sessionPath && typeof state.jumpToEntry === "string" ? undefined : placeLeft(controller, sessionPath);
  });
  // Snapshot the counts before the rows unmount. Leaving a turn that had
  // no files used to bring its next question back a row higher.
  const [rooms] = useState(() => ({ before: left?.rooms, now: new Map<string, number>() }));
  // Null: nowhere to go back to, or no longer trying.
  const [saved, setSaved] = useState(left?.place ?? null);
  const [restore, setRestore] = useState<"looking" | "placed" | null>(saved ? "looking" : null);
  const restoring = restore === "looking";
  const giveUp = useCallback(() => {
    setSaved(null);
    setRestore(null);
  }, []);
  useLayoutEffect(() => {
    if (!restoring) return;
    const timer = window.setTimeout(giveUp, RESTORE_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [restoring, giveUp]);
  const { hasEarlier } = reveal;
  const earlier = useRef(hasEarlier);
  useLayoutEffect(() => {
    earlier.current = hasEarlier;
  }, [hasEarlier]);
  const canSave = useRef(false);
  // By layout cleanup the store already belongs to the next chat. Hold
  // the immutable lines this viewport actually showed until then.
  const drawnPage = useRef<{ record: TranscriptRecord; markers: TimelineMarkerInput[] } | null>(null);
  useLayoutEffect(() => {
    const { sessionPath: current, transcript } = controller.getStore().getState();
    if (sessionPath === current && drawnPage.current?.record.lines !== transcript.lines) {
      drawnPage.current = { record: transcript, markers: timelineMarkers(0) };
    }
  });
  useLayoutEffect(() => {
    target.current = viewport;
    return () => { target.current = null; };
  }, [target, viewport]);
  useLayoutEffect(() => {
    canSave.current = rowsReady && !restoring && reveal.revealed;
  }, [rowsReady, restoring, reveal.revealed]);
  useLayoutEffect(() => {
    if (!key) return;
    let cache = places.get(controller);
    // This visit's own from here on. A chat can be opened again on top of itself, as the tap on its notification does, and the
    // new visit is there before the old one has gone: a reader at the end was taken to where they had once come back to.
    cache?.delete(key);
    return () => {
      const place = canSave.current ? readingPlace() : null;
      // Left again before it was shown: the place is still where they were.
      const next = place ? { place, steps: drawn.current.steps, rooms: new Map(rooms.now) } : canSave.current ? undefined : left;
      if (!next) return;
      if (sessionPath && drawnPage.current && controller.getReceiptScope() && chatKey(controller, sessionPath) === key) {
        controller.readingPages.keep(sessionPath, drawnPage.current.record, next.place.entryId, drawnPage.current.markers);
      }
      if (!cache) places.set(controller, cache = new Map());
      cache.set(key, next);
      if (cache.size > MAX_READING_PLACES) cache.delete(cache.keys().next().value!);
    };
  }, [controller, drawn, key, left, readingPlace, rooms, sessionPath]);

  // Asked for once, and the viewport does the rest: rows kept from the last visit show the place at once, a page still being
  // read brings it later. Asking again after that read had answered took back readers who had scrolled on meanwhile. Until
  // the chat shows, the place stands whatever is still loading in it; from then on it is the reader's.
  const found = useRef(false);
  const there = useRef(false);
  const looked = useRef(false);
  useLayoutEffect(() => saved && !reveal.revealed ? resume(saved, (now) => {
    found.current = true;
    there.current = now;
    setRestore(now ? "placed" : looked.current && !earlier.current ? null : "looking");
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
      // On a removed branch or a failed history read, keep the available tail. A row at the very top of what is loaded comes
      // down to where it was with the next older page: shown before that, it was up to half a screen too high.
      if (!alive) return;
      looked.current = true;
      if (!(found.current && earlier.current)) giveUp();
      done();
      // Asked for here, because LoadEarlier gives a chat that was not opened at its end a second to settle first.
      if (found.current && !there.current && earlier.current) void controller.loadEarlier();
    });
    return done;
  }, [controller, giveUp, rowsReady, saved, setActive]);

  return (
    <HeldRows.Provider value={rooms}>
      {children}
      <OpenReveal {...reveal} rowsReady={rowsReady} restoring={restoring} restored={restore === "placed"} />
    </HeldRows.Provider>
  );
}
