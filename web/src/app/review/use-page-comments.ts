import { useMemo, useRef, useState, type RefObject } from "react";

import { showToast } from "@/app/Notices";
import type { CommentTarget } from "@/app/comments/CommentPanel";
import type { CommentHost } from "@/app/comments/comment-host";
import type { PageLink } from "@/domain/page-link";
import { commentsOnPage, grantOf, pageAddress, partAround, pinOn, type PageAddress, type PageComment } from "@/domain/page-review";
import { spotAt, type CommentSubject, type Point } from "@/domain/result-comment";
import { haptic } from "@/platform/haptic";
import type { Pick, Pin } from "@/preview-agent/protocol";
import { makeCommandId } from "@/runtime/offline-queue";
import type { PageChannel } from "./page-channel";
import { cut, photograph } from "./photograph";

/** What is being written about. */
interface Target extends CommentTarget {
  place: PageComment["place"];
  subject: CommentSubject;
  /** The page as it was when it was chosen; none for a comment that is opened again. */
  shot?: Shot;
  /** The page's own number for the choice: what it says of it later belongs to it too. */
  pick?: number;
  /** There is an element around it to choose instead. */
  wider: boolean;
}

interface View {
  /** Without what the daemon puts before an HTML file's own path. */
  path: string;
  scroll: Point;
  /** At the width of a desktop. */
  wide: boolean;
}
/** What a view of the page looked like, kept to compare it with later. */
interface Shot extends View { width: number; picture: Promise<Blob | null> }

/** Pictures of a whole screen are kept in memory. */
const MOST_SHOTS = 6;
/**
 * How the page looked when it was last commented on. Outlives the preview: most
 * people close it while omp works, and come back to see what has changed.
 */
let round: { session: string; where: string; shots: Shot[] } | null = null;
const WRITING = "writing";

const isSameView = (a: View, b: View) =>
  a.path === b.path && a.wide === b.wide && Math.abs(a.scroll.x - b.scroll.x) < 2 && Math.abs(a.scroll.y - b.scroll.y) < 2;

/** One view of a page, as it was and as it is. */
export interface ComparedView { before: Blob; after: Blob }

/**
 * Pointing at things in a live page: what was chosen, the pins on what was
 * commented on already, and how the page looked before omp changed it. The
 * comments themselves are in the chat's draft (`comment-host.ts`), as those on a
 * picture are.
 */
export function usePageComments({ host, running, session, link, first, page, path, wide, setWide, frame, channel }: {
  /** Null too where there is nothing to point at, as in a picture. */
  host: CommentHost | null;
  /** omp works in the chat. */
  running: boolean;
  session: string | null;
  link: PageLink;
  /** Where the link itself leads, and the page's origin on the computer (`pageAddress`). */
  first: string;
  page: string | undefined;
  /** Where it is now. */
  path: string;
  wide: boolean;
  setWide: (wide: boolean) => void;
  frame: RefObject<HTMLIFrameElement | null>;
  channel: PageChannel | null;
}) {
  const [on, setOn] = useState(false);
  const [target, setTarget] = useState<Target | null>(null);
  const where = link.kind === "port" ? String(link.port) : link.path;
  const grant = link.kind === "file" ? grantOf(path) : "";
  const shots = round?.session === session && round.where === where ? round.shots : [];
  // Nothing is left to send: what was asked for is being done, or is done.
  const comparable = shots.length > 0 && !host?.comments.some(({ place }) => place.kind === "spot" && place.of?.kind === "page");
  /** The newest choice. What the page says of an older one is late, and of this one it may say more when it was given up. */
  const newest = useRef(0);
  /** A choice whose picture is being taken. */
  const coming = useRef<Pick | null>(null);
  const busy = useRef(false);

  const addressOf = (at: string): PageAddress => pageAddress(link, at, first, page);
  const comments = host ? commentsOnPage(host.comments, addressOf(path)) : [];
  const known = comments.map(({ number, place }) => `${number} ${place.of.element.selector} ${place.of.at.x} ${place.of.at.y}`).join();
  const pins = useMemo<Pin[]>(() => {
    const pin = (id: string, { of }: PageComment["place"], number?: number): Pin => ({
      id,
      number,
      spot: pinOn(of.box, of.at),
      ...(of.drawn || !of.element.selector
        ? { area: { ...of.box, left: of.box.left + of.scroll.x, top: of.box.top + of.scroll.y } }
        : { selector: of.element.selector }),
    });
    return [
      ...comments.filter(({ number }) => number !== target?.number).map(({ number, place }) => pin(String(number), place, number)),
      ...(target ? [pin(WRITING, target.place, target.number)] : []),
    ];
    // `known` is what the pins take from the comments, which are another array on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [known, target?.place, target?.number]);

  const placeOf = (pick: Pick): PageComment["place"] => {
    const { viewport, scroll, box, at, element, drawn } = pick;
    const part = partAround(box, viewport);
    const corner = { x: Math.max(part.left, box.left), y: Math.max(part.top, box.top) };
    const spot = spotAt(part, corner, { x: box.left + box.width, y: box.top + box.height });
    return {
      kind: "spot",
      spot: spot ?? { x: 0, y: 0, width: 1, height: 1 },
      of: { kind: "page", url: addressOf(pick.path).url, viewport, scroll, box, at, element, drawn },
    };
  };

  const choose = async (pick: Pick) => {
    if (pick.id < newest.current) return;
    const isNew = pick.id > newest.current;
    newest.current = pick.id;
    if (busy.current || !session || !channel || !frame.current) return;
    if (!isNew) {
      // The same choice: a wider element, or where its component is.
      if (coming.current) coming.current = pick;
      setTarget((held) => (held?.pick === pick.id ? { ...held, place: placeOf(pick), wider: pick.wider } : held));
      return;
    }
    coming.current = pick;
    haptic("selection");
    const view = { path: pick.path.slice(grant.length), scroll: pick.scroll, wide };
    // The sheet with the words stands over the page now, but this view of it is known.
    const shot = [target?.shot, ...shots].find((known) => target && known && isSameView(known, view))
      ?? { ...view, width: pick.viewport.width, ...await photograph(channel, frame.current, { marked: pins.length > 0, covered: target !== null }) };
    const chosen = coming.current;
    if (chosen?.id !== pick.id) return;
    coming.current = null;
    const { path: file, name } = addressOf(chosen.path);
    // Another tap moves the comment and keeps the words already written.
    setTarget((held) => ({
      number: held?.number,
      note: held?.note,
      place: placeOf(chosen),
      subject: { session, key: `page:${makeCommandId()}`, path: file, name },
      shot,
      pick: chosen.id,
      wider: chosen.wider,
    }));
  };
  const turnTo = (next: Target | null) => {
    coming.current = null;
    setTarget(next);
  };
  const stop = () => {
    turnTo(null);
    setOn(false);
  };

  const save = async (note: string): Promise<string | null> => {
    if (!host || !target) return "The page is no longer open.";
    const { number, subject, place, shot } = target;
    const whole = await shot?.picture;
    const { box, viewport } = place.of;
    const part = whole ? await cut(whole, partAround(box, viewport), viewport) : null;
    const refused = await host.save({ number, subject, note, place }, part ?? undefined);
    if (!refused && session && shot) {
      // Once omp is done with one round, this is how the page was before the next.
      const before = comparable && !running ? [] : shots;
      if (before.length < MOST_SHOTS && !before.some((known) => isSameView(known, shot))) round = { session, where, shots: [...before, shot] };
    }
    return refused;
  };

  /** Every view that was commented on, as it was and as it is. */
  const compare = async (): Promise<ComparedView[]> => {
    const views: ComparedView[] = [];
    for (const { path: to, scroll, width, picture, ...was } of shots) {
      const before = await picture;
      if (!before || !channel || !frame.current) continue;
      setWide(was.wide);
      if (!await channel.go(grant + to, scroll, width)) continue;
      const after = await (await photograph(channel, frame.current, { marked: pins.length > 0, covered: false })).picture;
      if (after) views.push({ before, after });
    }
    setWide(wide);
    if (!views.length) showToast("This page can’t be compared", "warn");
    return views;
  };

  return {
    active: on && host !== null,
    /** Null where nothing can be sent from this chat. */
    start: host && session ? () => setOn(true) : null,
    /** One step back: from the words to the page, then out of commenting. */
    leave: () => (target ? turnTo(null) : stop()),
    count: comments.length,
    target,
    busy,
    pins,
    activePin: target ? WRITING : null,
    choose,
    /** A pin was tapped. */
    reopen: (id: string) => {
      const comment = comments.find(({ number }) => String(number) === id);
      if (comment && !busy.current) turnTo({ number: comment.number, note: comment.note, place: comment.place, subject: comment.subject, wider: false });
    },
    clear: () => turnTo(null),
    save,
    sent: stop,
    /** Null until comments were sent that may have changed the page. */
    compare: host && comparable ? compare : null,
  };
}
