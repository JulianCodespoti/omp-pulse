/**
 * A comment on one place in something an agent made: where the place is, and
 * the words the agent reads about it. Pure and framework-free.
 *
 * A place on a picture is kept as fractions of the picture, never as pixels of
 * the screen or of the copy that is sent: the viewer zooms, a PDF page is drawn
 * at one size to read and another to send, and the mark has to be in the same
 * place on all of them.
 */

import type { DraftReference } from "./agent-draft-projection";

export interface Point { x: number; y: number }
export interface Size { width: number; height: number }
export interface Area extends Size { left: number; top: number }

/** Part of a picture, as fractions of its width and height from its top left corner. A tapped point has no size. */
export interface Spot extends Point, Size { }

/** What a viewer is showing, and how the agent knows it. */
export interface CommentSubject {
  /** The conversation it was opened from. */
  session: string;
  /** Tells one picture from another: a file, one page of it, a picture inside it. */
  key: string;
  /** The address the agent uses for the file; null for a picture that came without one. */
  path: string | null;
  /** The file's name, or what a picture without one is called; it can be empty. */
  name: string;
  page?: number;
  /** A picture inside the file, by the words the document gives it. */
  part?: string;
  /** The picture shown is the file itself, so a place in it can also be given in its pixels. */
  exact?: boolean;
}

/** An element of a running page, as its own code knows it. */
export interface PageElement {
  /** Finds it, and nothing else, in the page as it was; empty if none was found. */
  selector: string;
  /** What it is and says: `button “Add a bag”`. */
  label: string;
  /** The component that drew it, and its place in the source. Only a development build knows them. */
  component?: string;
  source?: string;
}

type Place3 = readonly [x: number, y: number, z: number];

/**
 * What a marked spot is, in a thing that is more than a picture. The picture
 * sent with it only shows how it looked; these are what the agent can look up.
 */
export type SpotOf =
  /** `url` as the agent's own computer reaches it, null for an HTML file, whose path the subject has. Places in CSS pixels of `viewport`. */
  | {
    kind: "page";
    url: string | null;
    viewport: Size;
    scroll: Point;
    box: Area;
    /** The point in the viewport that was tapped. */
    at: Point;
    /** What was tapped; or, for an area that was `drawn`, what that lies in. */
    element: PageElement;
    drawn: boolean;
  }
  /** Millimetres in the file's own axes; with `to`, the distance between two points. */
  | { kind: "model"; at: Place3; to?: Place3 };

export type CommentPlace =
  | { kind: "spot"; spot: Spot; pixels?: Size; of?: SpotOf }
  | { kind: "cell"; sheet?: string; cell: string; value: string; formula?: boolean }
  | { kind: "passage"; text: string };

export interface ResultComment {
  /** Its number in the message, which is also what its mark on the picture says. */
  number: number;
  subject: CommentSubject;
  place: CommentPlace;
  note: string;
  /** The draft attachment its mark is drawn on. */
  picture?: string;
}

/**
 * Where the picture really is inside its element's box on the screen. The
 * element can be larger than the picture, which is then centred in it.
 */
export function drawnArea(box: Area, natural: Size): Area {
  const scale = Math.min(box.width / natural.width, box.height / natural.height);
  const width = natural.width * scale;
  const height = natural.height * scale;
  return { left: box.left + (box.width - width) / 2, top: box.top + (box.height - height) / 2, width, height };
}

/**
 * The part of the picture a tap (`from` alone) or a drag means. `area` is the
 * picture's place on the screen now, zoom and pan included. A drag may end
 * past the picture's edge; one that starts there means nothing.
 */
export function spotAt(area: Area, from: Point, to: Point = from): Spot | null {
  if (area.width <= 0 || area.height <= 0) return null;
  const x = (from.x - area.left) / area.width;
  const y = (from.y - area.top) / area.height;
  if (x < 0 || x > 1 || y < 0 || y > 1) return null;
  const endX = Math.min(1, Math.max(0, (to.x - area.left) / area.width));
  const endY = Math.min(1, Math.max(0, (to.y - area.top) / area.height));
  return { x: Math.min(x, endX), y: Math.min(y, endY), width: Math.abs(endX - x), height: Math.abs(endY - y) };
}

/** Where a spot's number is held on to: the point itself, or the corner of the box. */
export function spotHandle(area: Area, spot: Spot): Point {
  return { x: area.left + spot.x * area.width, y: area.top + spot.y * area.height };
}

export interface MarkShape {
  line: number;
  ring?: Point & { radius: number };
  box?: Area;
  label: Point & { radius: number };
}

/** How a spot is marked on a copy of the picture of this size, in that copy's pixels. */
export function markShape(spot: Spot, { width, height }: Size): MarkShape {
  // Sized by the picture, so the mark reads the same on a thumbnail and on a poster.
  const radius = Math.max(12, Math.min(width, height) * 0.035);
  const line = Math.max(2, radius * 0.2);
  const label = { radius: radius * 0.8 };
  const within = (value: number, size: number) => Math.min(size - label.radius - line, Math.max(label.radius + line, value));
  const x = spot.x * width;
  const y = spot.y * height;
  if (spot.width === 0 && spot.height === 0) {
    // Beside the ring, never on the spot itself, and on whichever side has room for it.
    const reach = radius + label.radius;
    const right = x + reach + label.radius <= width;
    const above = y - reach >= label.radius;
    return {
      line,
      ring: { x, y, radius },
      label: { ...label, x: within(x + (right ? reach : -reach) * 0.8, width), y: within(y + (above ? -reach : reach) * 0.8, height) },
    };
  }
  return {
    line,
    box: { left: x, top: y, width: spot.width * width, height: spot.height * height },
    label: { ...label, x: within(x, width), y: within(y, height) },
  };
}

const CELL_CHARS = 160;
const PASSAGE_CHARS = 240;

function excerpt(text: string, limit: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  const characters = [...line];
  return characters.length > limit ? `${characters.slice(0, limit).join("").trimEnd()}…` : line;
}

/** A path can hold a backtick, which would end the code span early. */
function code(path: string): string {
  return path.includes("`") ? `\`\` ${path} \`\`` : `\`${path}\``;
}

function span(from: number, size: number, scale: number, unit = ""): string {
  const start = `${Math.round(from * scale)}${unit}`;
  const end = `${Math.round((from + size) * scale)}${unit}`;
  return start === end ? start : `${start} to ${end}`;
}

function spotText(spot: Spot, pixels?: Size): string {
  const share = `${span(spot.x, spot.width, 100, "%")} from the left and ${span(spot.y, spot.height, 100, "%")} from the top`;
  return pixels
    ? `${share} (x ${span(spot.x, spot.width, pixels.width)}, y ${span(spot.y, spot.height, pixels.height)} of ${pixels.width} × ${pixels.height} px)`
    : share;
}

const point = (at: Place3) => `x ${hundredths(at[0])}, y ${hundredths(at[1])}, z ${hundredths(at[2])}`;
const hundredths = (value: number) => Math.round(value * 100) / 100;

/** A spot by what the thing itself knows of it; a picture only has the share of its width and height. */
function lookedUp(of: SpotOf): string {
  if (of.kind === "model") {
    return of.to
      ? `at the ${hundredths(Math.hypot(...of.at.map((value, axis) => value - of.to![axis]!)))} mm between ${point(of.at)} and ${point(of.to)}`
      : `at the point ${point(of.at)} mm`;
  }
  const { box, viewport, scroll, element, drawn } = of;
  const area = `${Math.round(box.width)} × ${Math.round(box.height)} px at x ${Math.round(box.left)}, y ${Math.round(box.top)} of the ${viewport.width} × ${viewport.height} px viewport${scroll.y >= 1 ? `, scrolled down ${Math.round(scroll.y)} px` : ""}`;
  const known = [element.selector && code(element.selector), element.component && `component ${element.component}`, element.source && code(element.source)].filter(Boolean);
  const what = `the ${element.label}${known.length ? ` (${known.join(", ")})` : ""}`;
  return drawn ? `at an area of ${area}, in ${what}` : `at ${what}, ${area}`;
}

function placeText({ number, place, subject, picture }: ResultComment): string {
  switch (place.kind) {
    case "spot": {
      const where = place.of ? lookedUp(place.of) : `at ${spotText(place.spot, place.pixels)}`;
      // A page that cannot be drawn is still known by its elements.
      if (place.of?.kind === "page" && picture === undefined) return where;
      return `${where}, marked ${number} in the attached picture${subject.page ? " of that page" : ""}`;
    }
    case "cell": {
      const value = excerpt(place.value, CELL_CHARS);
      const holds = place.formula ? `which holds ${value} with no saved result` : value ? `which shows “${value}”` : "which is empty";
      return `${place.sheet ? `sheet “${place.sheet}”, ` : ""}cell ${place.cell}, ${holds}`;
    }
    case "passage":
      return `at “${excerpt(place.text, PASSAGE_CHARS)}”`;
  }
}

/** What the agent reads. It stands alone: the message can hold several, in any order, with the person's own words before them. */
export function commentText(comment: ResultComment): string {
  const { subject: { path, name, page, part }, place } = comment;
  const url = place.kind === "spot" && place.of?.kind === "page" ? place.of.url : null;
  const what = url !== null ? `the page ${code(url)}`
    : path === null ? (name ? `the picture “${name}” in this chat` : "a picture in this chat")
      : `${part ? `the picture “${part}” in ` : ""}${code(path)}`;
  return `Comment ${comment.number} on ${what}${page ? `, page ${page}` : ""}, ${placeText(comment)}:\n${comment.note.trim()}`;
}

/** A comment as the draft holds it. Its number is its identity: no two in a draft have the same one. */
export function commentReference(comment: ResultComment): DraftReference {
  return { excerpt: "comment", comment, selection: comment.note, identity: `comment:${comment.number}`, text: commentText(comment), name: comment.note };
}

/**
 * The number for the next comment in this draft. Read from the draft's own
 * text, so comments kept only as text (after a reload) still count: two marks
 * with one number would leave the agent guessing which picture is meant.
 */
export function nextCommentNumber(draft: string): number {
  let last = 0;
  for (const [, number] of draft.matchAll(/^Comment (\d{1,6}) on /gm)) last = Math.max(last, Number(number));
  return last + 1;
}

/** Where it is, for the person: "report.pdf, page 3". */
export function commentWhere({ subject, place }: Pick<ResultComment, "subject" | "place">): string {
  if (place.kind === "cell") return `${subject.name}, ${place.sheet ? `${place.sheet} ` : ""}${place.cell}`;
  const element = place.kind === "spot" && place.of?.kind === "page" ? place.of.element.label : undefined;
  return [element, subject.name || "Picture", subject.page && `page ${subject.page}`, subject.part].filter(Boolean).join(", ");
}
