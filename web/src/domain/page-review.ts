/**
 * A previewed page under review: what its addresses mean on the computer, what
 * part of its picture goes with a comment, and which comments stand on the page
 * that is open. Pure and framework-free.
 */

import type { PageLink } from "./page-link";
import type { Area, CommentPlace, Point, ResultComment, Size } from "./result-comment";

/** A page as the agent knows it. */
export interface PageAddress {
  /** As the computer's own browser opens it; null for an HTML file. */
  url: string | null;
  /** An HTML file's path, as the chat names it; null for a dev server's page. */
  path: string | null;
  /** For the person: `localhost:5173/pricing`, `report.html`. */
  name: string;
}

/** `/pricing#plans` is the page `/pricing`, and `/#/pricing` is a route of its own. */
const withoutAnchor = (address: string) => address.replace(/#(?![/!]).*$/, "");

/** A stray `%` is part of the name as written. */
function decoded(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

const folderOf = (path: string) => path.replace(/[^/\\]*$/, "");

/** What the daemon puts before the path of an HTML file: `/p/{token}`, another one every time it is opened. */
export const grantOf = (address: string) => /^\/p\/[^/]+/.exec(address)?.[0] ?? "";

/** The path of `file`, which is somewhere below the same folder as `known`, whose `path` is known. */
function pathBeside(path: string, known: string, file: string): string {
  const from = known.split("/").slice(0, -1);
  const to = file.split("/");
  let same = 0;
  while (same < from.length && from[same] === to[same]) same++;
  let folder = folderOf(path);
  for (let up = from.length - same; up > 0; up--) {
    const above = folder.replace(/[^/\\]+[/\\]$/, "");
    // Above the folder that the chat's paths start in.
    folder = above === folder || folder.endsWith("../") ? `${folder}../` : above;
  }
  return folder + to.slice(same).join("/");
}

/**
 * The address on the computer of what the preview shows at `at`. `first` is
 * where the link itself leads in it, and `page` the origin that the page knows:
 * a sign-in server may have taken over from the one that was asked for.
 */
export function pageAddress(link: PageLink, at: string, first: string, page?: string): PageAddress {
  if (link.kind === "file") {
    const below = (address: string) => decoded(address.slice(grantOf(address).length + 1).replace(/[?#].*$/, ""));
    const shown = below(at);
    return { url: null, path: pathBeside(link.path, below(first), shown), name: shown.split("/").pop() || link.label };
  }
  const origin = page ?? `http://localhost:${link.port}`;
  const address = withoutAnchor(at);
  return { url: origin + address, path: null, name: origin.replace(/^https?:\/\//, "") + (address === "/" ? "" : address) };
}

type OnPage = Extract<CommentPlace, { kind: "spot" }> & { of: { kind: "page" } };
export type PageComment = Omit<ResultComment, "place"> & { place: OnPage };

/** The comments in the draft that stand on this page. */
export function commentsOnPage(comments: readonly ResultComment[], { url, path }: PageAddress): PageComment[] {
  return comments.filter((comment): comment is PageComment => {
    const { place, subject } = comment;
    if (place.kind !== "spot" || place.of?.kind !== "page") return false;
    return url === null ? place.of.url === null && subject.path === path : place.of.url === url;
  });
}

/** As big as a button or a line of words: a pin in the middle of it covers what it says. */
const SMALL: Size = { width: 280, height: 100 };

/** Where on its box a pin stands, as shares of its size: where the finger was, or on the corner of something small. */
export function pinOn(box: Area, at: Point): Point {
  const share = (value: number, size: number) => Math.min(1, Math.max(0, size > 0 ? value / size : 0));
  if (box.width <= SMALL.width && box.height <= SMALL.height) return { x: 1 - share(6, box.width), y: share(6, box.height) };
  return { x: share(at.x - box.left, box.width), y: share(at.y - box.top, box.height) };
}

/** What is around it says where it is, and for a small thing that is most of the picture. */
const AROUND = { share: 0.35, least: 28, most: 96 };
const SMALLEST: Size = { width: 300, height: 200 };

/** The part of the viewport that goes with a comment on `box`. */
export function partAround(box: Area, viewport: Size): Area {
  const margin = Math.min(AROUND.most, Math.max(AROUND.least, Math.max(box.width, box.height) * AROUND.share));
  const along = (start: number, length: number, least: number, whole: number) => {
    const from = Math.max(0, start);
    const to = Math.min(whole, start + length);
    const size = Math.min(whole, Math.max(least, to - from + 2 * margin));
    // Centred on what can be seen of it, and moved in from an edge rather than cut.
    return { at: Math.min(whole - size, Math.max(0, (from + to - size) / 2)), size };
  };
  const across = along(box.left, box.width, SMALLEST.width, viewport.width);
  const down = along(box.top, box.height, SMALLEST.height, viewport.height);
  return { left: across.at, top: down.at, width: across.size, height: down.size };
}

/** How far the page moves up, so that what is written about stays in sight above its words. */
export function liftFor({ box, at }: { box: Area; at: Point }, scale: number, free: number): number {
  // All of it; or, if it is taller than that, the tapped point in the middle.
  const bottom = Math.min((box.top + box.height) * scale + 16, at.y * scale + free / 2);
  return Math.max(0, bottom - free);
}
