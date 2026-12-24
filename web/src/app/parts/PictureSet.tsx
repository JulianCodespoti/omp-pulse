"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";

import type { CommentSubject } from "@/domain/result-comment";
import { ImageViewer } from "./ImageViewer";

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
}

/**
 * A picture goes by what it shows, not by the row that holds it: a chat that is read again can
 * give its rows new keys, and that closed the picture somebody was looking at.
 */
interface Pictures {
  /** Returns what takes it away again. */
  put: (id: string, picture: Placed) => () => void;
  open: (id: string) => void;
}

const Context = createContext<Pictures | null>(null);

/** The set around a picture, or null for one that stands alone (`ImagePart` then brings its own). */
export const usePictureSet = () => useContext(Context);

/** The pictures of the turn that `id` is in, as they are read. A turn begins with the reader's own message. */
function turnAround(id: string, all: ReadonlyMap<string, Placed[]>): string[] {
  const node = all.get(id)?.at(-1)?.node();
  if (!node) return [id];
  const begins = [...(node.closest(".chat-scroll") ?? document).querySelectorAll("[data-user-turn]")];
  const isAfter = (a: Node, b: Node) => (a.compareDocumentPosition(b) & (Node.DOCUMENT_POSITION_FOLLOWING | Node.DOCUMENT_POSITION_CONTAINED_BY)) !== 0;
  const turnOf = (at: Node) => begins.filter((begin) => isAfter(begin, at)).length;
  const turn = turnOf(node);
  const found: { id: string; node: HTMLElement }[] = [];
  for (const [other, places] of all) {
    // Also in the reply: it is one picture, and the first place is where it is met.
    const at = places.flatMap((place) => place.node() ?? []).sort((a, b) => (isAfter(a, b) ? -1 : 1)).find((place) => turnOf(place) === turn);
    if (at) found.push({ id: other, node: at });
  }
  return found.sort((a, b) => (isAfter(a.node, b.node) ? -1 : 1)).map((picture) => picture.id);
}

/**
 * One full-screen viewer for every picture inside, so that a sideways swipe goes to the next of
 * the turn. Each picture had a viewer of its own: to see what an agent had looked at, one person
 * opened and closed 111 pictures in 27 sittings, up to 15 in a row.
 */
export function PictureSet({ children }: { children: ReactNode }) {
  const all = useRef(new Map<string, Placed[]>());
  const [visit, setVisit] = useState<{ ids: string[]; at: number; open: boolean } | null>(null);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const visiting = useRef(false);
  visiting.current = visit?.open === true;

  const pictures = useMemo<Pictures>(() => ({
    put: (id, picture) => {
      all.current.set(id, [...(all.current.get(id) ?? []), picture]);
      if (visiting.current) redraw();
      return () => {
        const left = (all.current.get(id) ?? []).filter((other) => other !== picture);
        if (left.length) all.current.set(id, left);
        else all.current.delete(id);
        if (visiting.current) redraw();
      };
    },
    open: (id) => {
      const ids = turnAround(id, all.current);
      setVisit({ ids, at: ids.indexOf(id), open: true });
    },
  }), []);

  // The ones beside it are ready before the finger moves.
  useEffect(() => {
    if (visit?.open) for (const by of [0, 1, -1]) all.current.get(visit.ids[visit.at + by] ?? "")?.at(-1)?.load();
  }, [visit]);

  const go = useCallback((by: -1 | 1) => setVisit((now) => (now && now.ids[now.at + by] ? { ...now, at: now.at + by } : now)), []);
  const close = useCallback((open: boolean) => { if (!open) setVisit((now) => now && { ...now, open: false }); }, []);

  const beside = (by: number): (Picture & { id: string }) | null => {
    const id = visit?.ids[visit.at + by];
    const places = id === undefined ? undefined : all.current.get(id);
    const picture = places?.find((place) => place.src) ?? places?.at(-1);
    return picture ? { ...picture, id: id! } : null;
  };
  const shown = beside(0);
  return (
    <Context.Provider value={pictures}>
      {children}
      {visit && shown ? (
        <ImageViewer
          src={shown.src} alt={shown.alt} mimeType={shown.mimeType} subject={shown.subject}
          open={visit.open} onOpenChange={close}
          turn={{ id: shown.id, failed: shown.failed, previous: beside(-1), next: beside(1), at: visit.at + 1, of: visit.ids.length, go }}
        />
      ) : null}
    </Context.Provider>
  );
}
