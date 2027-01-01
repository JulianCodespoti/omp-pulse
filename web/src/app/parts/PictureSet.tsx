"use client";

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";

import { LazyMount } from "@/app/ui/LazyMount";
import { retryableLazy as lazy } from "@/app/ui/retryable-lazy";
import { picturePairs, similarShape, type PictureName } from "@/domain/picture-pairs";
import type { CommentSubject } from "@/domain/result-comment";
import { ImageViewer } from "./ImageViewer";

// Static import would put the comparison stage in the eager chat chunk for every conversation.
const CompareViewer = lazy(async () => ({ default: (await import("./CompareViewer")).CompareViewer }));

/** A picture as the viewer needs it. No `src`: it is on its way, or `failed`. */
export interface Picture {
  src: string | null;
  alt?: string;
  mimeType: string;
  subject?: CommentSubject | null;
  failed?: boolean;
}

interface Placed extends Picture {
  /** Where it stands in the chat; its order comes from there. */
  node: () => HTMLElement | null;
  /** Read it now, also when it is far from the screen or behind "+N". */
  load: () => void;
  label: PictureName | null;
  offer: (before: string | null) => void;
  aspect?: number;
}

/**
 * A picture goes by what it shows, not by the row that holds it: a chat that is read again can
 * give its rows new keys, and that closed the picture somebody was looking at.
 */
interface Pictures {
  /** Returns what takes it away again. */
  put: (id: string, picture: Placed) => () => void;
  open: (id: string, node: HTMLElement) => void;
  compare: (before: string, after: string) => void;
}

const Context = createContext<Pictures | null>(null);

/** The set around a picture, or null for one that stands alone (`ImagePart` then brings its own). */
export const usePictureSet = () => useContext(Context);

type Entry = { id: string; picture: Placed; node: HTMLElement };
type Pair = { before: string; after: string };

/** The whole turn around a tap, or just the named pictures in each turn for the transcript pills.
 * The same image can have several places, even in different turns. Only the tapped place tells
 * us which neighbours to show. */
function readingOrder(all: ReadonlyMap<string, Placed[]>, around?: HTMLElement): Entry[][] {
  const begins = document.querySelectorAll("[data-user-turn]");
  const precedes = (a: Node, b: Node) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  const turnOf = (node: Node) => {
    let lo = 0, hi = begins.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (precedes(begins[mid], node)) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const wanted = around && turnOf(around);
  const turns = new Map<number, Entry[]>();
  for (const [id, places] of all) for (const picture of places) {
    if (!around && !picture.label) continue;
    const node = picture.node();
    if (!node) continue;
    const turn = turnOf(node);
    if (wanted !== undefined && wanted !== turn) continue;
    const group = turns.get(turn) ?? [];
    group.push({ id, picture, node });
    turns.set(turn, group);
  }
  return [...turns.values()].map((turn) => turn.sort((a, b) => precedes(a.node, b.node) ? -1 : 1));
}

function partners(turn: Entry[]): Map<string, Pair> {
  // A thumbnail repeated in the answer is one picture. Either mention can give it its name.
  const labels = new Map<string, PictureName>();
  for (const { id, picture } of turn) if (picture.label) labels.set(id, picture.label);
  const ids = [...labels.keys()], pairs = new Map<string, Pair>();
  for (const match of picturePairs([...labels.values()])) {
    const pair = { before: ids[match.before], after: ids[match.after] };
    pairs.set(pair.before, pair);
    pairs.set(pair.after, pair);
  }
  return pairs;
}

/**
 * One full-screen viewer for every picture inside, so that a sideways swipe goes to the next of
 * the turn. Each picture had a viewer of its own: to see what an agent had looked at, one person
 * opened and closed 111 pictures in 27 sittings, up to 15 in a row.
 */
export function PictureSet({ children }: { children: ReactNode }) {
  const all = useRef(new Map<string, Placed[]>());
  const [visit, setVisit] = useState<{ ids: string[]; at: number; pairs: Map<string, Pair>; open: boolean } | null>(null);
  const [comparison, setComparison] = useState<(Pair & { open: boolean }) | null>(null);
  const [names, updateNames] = useReducer((n: number) => n + 1, 0);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const visiting = useRef(false);
  visiting.current = visit?.open === true || comparison?.open === true;

  const pictures = useMemo<Pictures>(() => ({
    put: (id, picture) => {
      // Markdown has no media type, and its file is a blob URL by the time either viewer opens.
      if (!picture.mimeType && /(?:\.svg(?:[?#]|$)|^data:image\/svg\+xml[;,])/i.test(id)) picture.mimeType = "image/svg+xml";
      all.current.set(id, [...(all.current.get(id) ?? []), picture]);
      if (picture.label) updateNames();
      if (visiting.current) redraw();
      return () => {
        const left = (all.current.get(id) ?? []).filter((other) => other !== picture);
        if (left.length) all.current.set(id, left);
        else all.current.delete(id);
        if (picture.label) updateNames();
        if (visiting.current) redraw();
      };
    },
    open: (id, node) => {
      const [turn] = readingOrder(all.current, node);
      const ids = [...new Set(turn.map((entry) => entry.id))];
      setVisit({ ids, at: ids.indexOf(id), pairs: partners(turn), open: true });
    },
    compare: (before, after) => setComparison({ before, after, open: true }),
  }), []);

  // Batch the registrations of a whole page. Unnamed shots never trigger a transcript scan.
  useLayoutEffect(() => {
    if (!names) return;
    for (const turn of readingOrder(all.current)) {
      const pairs = partners(turn);
      for (const { id, picture } of turn) {
        if (picture.label?.side === "after") picture.offer(pairs.get(id)?.before ?? null);
      }
    }
  }, [names]);

  // The ones beside it are ready before the finger moves.
  useEffect(() => {
    if (visit?.open) for (const by of [0, 1, -1]) all.current.get(visit.ids[visit.at + by] ?? "")?.at(-1)?.load();
  }, [visit]);
  useEffect(() => {
    if (comparison?.open) {
      all.current.get(comparison.before)?.at(-1)?.load();
      all.current.get(comparison.after)?.at(-1)?.load();
    }
  }, [comparison]);

  const go = useCallback((by: -1 | 1) => setVisit((now) => (now && now.ids[now.at + by] ? { ...now, at: now.at + by } : now)), []);
  const close = useCallback((open: boolean) => { if (!open) setVisit((now) => now && { ...now, open: false }); }, []);

  const changeComparison = (open: boolean) => setComparison((now) => now && { ...now, open });
  const pictureAt = (id?: string) => {
    if (id === undefined) return null;
    const places = all.current.get(id);
    const picture = places?.find((place) => place.src) ?? places?.at(-1);
    return picture ? { ...picture, id } : null;
  };
  const decoded = (id: string, aspect: number) => {
    // The strip decodes even the neighbours behind "+N", where a lazy thumbnail never loads.
    const places = all.current.get(id);
    if (!places || places.every((place) => place.aspect === aspect)) return;
    for (const place of places) place.aspect = aspect;
    redraw();
  };
  const shown = pictureAt(visit?.ids[visit.at]);
  const previous = pictureAt(visit?.ids[visit.at - 1]);
  const next = pictureAt(visit?.ids[visit.at + 1]);
  const pair = shown && (visit?.pairs.get(shown.id) ??
    (previous && similarShape(shown.aspect, previous.aspect) ? { before: previous.id, after: shown.id }
      : next && similarShape(shown.aspect, next.aspect) ? { before: shown.id, after: next.id } : null));
  const before = pictureAt(comparison?.before), after = pictureAt(comparison?.after);
  return (
    <Context.Provider value={pictures}>
      {children}
      {visit && shown ? (
        <ImageViewer
          src={shown.src} alt={shown.alt} mimeType={shown.mimeType} subject={shown.subject}
          open={visit.open} onOpenChange={close}
          turn={{
            id: shown.id, failed: shown.failed, previous, next, at: visit.at + 1, of: visit.ids.length, go, decoded,
            compare: pair ? () => pictures.compare(pair.before, pair.after) : undefined
          }}
        />
      ) : null}
      {comparison && before && after ? (
        <LazyMount open={comparison.open} onClose={() => changeComparison(false)}>
          <CompareViewer before={before} after={after} open={comparison.open} onOpenChange={changeComparison} />
        </LazyMount>
      ) : null}
    </Context.Provider>
  );
}
