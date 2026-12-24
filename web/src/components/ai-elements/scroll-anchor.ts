/**
 * The block of the transcript that stays where it is on the screen while everything around it changes: which one that is,
 * and what takes its place once its element is thrown away.
 */

/** The transcript's rows: whatever carries the id of the entry it shows. */
export const ROW = "[data-reading-id], [data-entry-id]";
/** What is said in the chat. A reply still being written has no id yet. */
const MESSAGE = `[data-testid='chat-message'], ${ROW}`;

// The sessions drawer scales the whole chat down while it is open. DOMRects
// include that transform, but the scroll position and the offset on a later
// visit are in unscaled CSS pixels. Never convert a drawer animation into drift.
export function layoutScale(scroller: HTMLElement, box: DOMRect): number {
  const height = scroller.offsetHeight;
  return height && box.height > 0 && Math.abs(box.height - height) > 0.5 ? box.height / height : 1;
}

/** Where `target` is painted, from the scroller's top edge. */
export function offsetOf(target: Element, scroller: HTMLElement): number {
  const box = scroller.getBoundingClientRect();
  return (target.getBoundingClientRect().top - box.top) / layoutScale(scroller, box);
}

export function scrollsItself(node: Element): boolean {
  const { overflowY } = getComputedStyle(node);
  return (overflowY === "auto" || overflowY === "scroll") && node.scrollHeight > node.clientHeight;
}

// ---- Rows ------------------------------------------------------------------

// A page can start partway through a run of tools. The first call changes as
// earlier pages arrive. The end of that same folded row stays put.
function readingId(row: Element): string | null {
  return row.getAttribute("data-reading-id") ?? row.getAttribute("data-entry-id");
}

function named(row: Element): Element | null {
  return row.matches(ROW) ? row : row.querySelector(ROW);
}

function rowById(content: Element, id: string): Element | null {
  const value = CSS.escape(id);
  return content.querySelector(`[data-reading-id="${value}"], [data-entry-id="${value}"]`);
}

/** The child of the content element that `node` is in. */
export function rowOf(node: Element, content: Element): Element {
  let row = node;
  while (row.parentElement && row.parentElement !== content) row = row.parentElement;
  return row;
}

function isMessage(row: Element): boolean {
  return row.matches(MESSAGE) || row.querySelector(MESSAGE) !== null;
}

/** The nearest message from `row` on, itself included. */
function message(row: Element | null, way: "nextElementSibling" | "previousElementSibling"): Element | null {
  let at = row;
  while (at && !isMessage(at)) at = at[way];
  return at;
}

/** What is in the message of `row`: the element around it can be the very one the browser leaves out. */
function inside(row: Element): Element | null {
  return (row.matches(MESSAGE) ? row : row.querySelector(MESSAGE))?.firstElementChild ?? null;
}

/**
 * Whether what is in `row` has been drawn. With `content-visibility: auto` a row coming from afar is an empty box of a
 * guessed height at first. Browsers without that have nothing to ask.
 */
function isDrawn(row: Element): boolean {
  return inside(row)?.checkVisibility?.({ contentVisibilityAuto: true }) ?? true;
}

/** What has been drawn by `draw`, each with the style it had. */
export type Drawn = Map<HTMLElement, string>;

/**
 * Has the row `node` is in drawn, whether or not it is near the screen. The browser draws a row once its guessed height
 * comes near. A place far down a long reply is outside the guess: the reply was never drawn, and the reader came back to
 * whatever stood after it. Returns whether there was anything to do.
 */
export function draw(node: Element, content: Element, drawn: Drawn): boolean {
  let changed = false;
  for (let at: Element | null = node; at && at !== content; at = at.parentElement) {
    if (!(at instanceof HTMLElement) || getComputedStyle(at).contentVisibility !== "auto") continue;
    drawn.set(at, at.style.contentVisibility);
    at.style.contentVisibility = "visible";
    changed = true;
  }
  return changed;
}

/**
 * Has the nearest of the rows that have just come in above `row` drawn, for `reach` pixels up. The browser would first stand
 * them in at a guessed height, and draw those near the screen a frame later: everything above the text moved once more then.
 * To be asked before the page is laid out, so how tall they are is what they are guessed to be.
 */
export function drawLanded(row: Element, landed: ReadonlySet<Node>, content: Element, drawn: Drawn, reach: number): void {
  for (let at = row.previousElementSibling; at && reach > 0; at = at.previousElementSibling) {
    if (!landed.has(at)) continue;
    const box = at.matches(MESSAGE) ? at : at.querySelector(MESSAGE);
    const text = box?.firstElementChild;
    if (text) draw(text, content, drawn);
    reach -= box instanceof HTMLElement && Number.parseFloat(/[\d.]+(?=px)/.exec(box.style.containIntrinsicSize)?.[0] ?? "") || 36;
  }
}

/**
 * Leaves what is four screens away to the browser again, which skips it. Not on the screen: `auto` begins skipped, and what
 * is on the screen would be blank for a frame. Its height stays, because the browser remembers the one it has had.
 */
export function letGo(drawn: Drawn, scroller: Element): void {
  const { top, bottom, height } = scroller.getBoundingClientRect();
  if (height === 0) return;
  for (const [element, was] of drawn) {
    const box = element.getBoundingClientRect();
    if (element.isConnected && box.bottom > top - 4 * height && box.top < bottom + 4 * height) continue;
    element.style.contentVisibility = was;
    drawn.delete(element);
  }
}

// ---- The block at a line ---------------------------------------------------

/** A child with no height, or taken out of the flow, does not move with the text around it. */
function inFlow(child: Element): boolean {
  if (child.getBoundingClientRect().height <= 0) return false;
  const { position } = getComputedStyle(child);
  return position === "static" || position === "relative";
}

/** The first child that ends below the line `y` (a client coordinate). They follow each other down the page, and a long chat has hundreds. */
function firstBelow(children: HTMLCollection, y: number): number {
  let low = 0;
  for (let high = children.length; low < high;) {
    const middle = (low + high) >> 1;
    if (children[middle].getBoundingClientRect().bottom > y) high = middle;
    else low = middle + 1;
  }
  return low;
}

/**
 * The message at the line `y`, or the nearer of the two around it. What stands between and after messages comes and goes: the
 * date at the top of the page moves to the top of the page that arrives above it, "Working" is pushed down by new text, and the
 * line of a turn's earlier steps goes with the last of them. With the next message below held by all means, 190 px away, such a
 * line went and took the text right above the reading line along.
 *
 * A row that has not been drawn is only taken when nothing else is on the screen: its height is a guess, and the text next to
 * it would move when that is put right. Then it is the topmost, because rows grow downwards: with one further down held, a
 * reader who went to the very top of a chat had its first message pushed up under the header as soon as it was drawn.
 */
function rowAt(content: Element, y: number): Element | null {
  const { children } = content;
  const { top, bottom } = (content.parentElement ?? content).getBoundingClientRect();
  const start = firstBelow(children, y);
  let undrawn: Element | null = null;
  const search = (from: number, step: 1 | -1): Element | null => {
    for (let index = from; index >= 0 && index < children.length; index += step) {
      const row = children[index];
      if (!isMessage(row) || !inFlow(row)) continue;
      const box = row.getBoundingClientRect();
      if (undrawn && (box.top >= bottom || box.bottom <= top)) return null;
      if (isDrawn(row)) return row;
      if (!undrawn || step < 0) undrawn = row;
    }
    return null;
  };
  const below = search(start, 1);
  const gap = below ? below.getBoundingClientRect().top - y : Infinity;
  const above = gap > 0 ? search(start - 1, -1) : null;
  return above && y - above.getBoundingClientRect().bottom < gap ? above : below ?? undrawn;
}

/**
 * Has the rows on the screen drawn, or those that will be once it has moved on by `shift`. From the top down, because a row
 * that turns out shorter than its guess brings up more of them. Returns whether there were any that the browser would have left
 * out of this frame.
 */
export function drawOnScreen(content: Element, drawn: Drawn, shift = 0): boolean {
  const { children } = content;
  const { top, bottom } = (content.parentElement ?? content).getBoundingClientRect();
  let changed = false;
  for (let index = firstBelow(children, top + shift); index < children.length; index++) {
    const row = children[index];
    if (row.getBoundingClientRect().top >= bottom + shift) break;
    const text = inFlow(row) && !isDrawn(row) ? inside(row) : null;
    if (text && draw(text, content, drawn)) changed = true;
  }
  return changed;
}

/** An animation that has come to rest leaves the identity behind, and an open fold keeps its own for as long as it is open. */
const UNMOVED = ["none", "0px", "matrix(1, 0, 0, 1, 0, 0)"];

/**
 * The block inside `parent` at the line, or the last one above it. Null when that one is no use as a mark: an inline one is
 * part of its paragraph, and one that is being animated moves by itself.
 */
function childAt(parent: Element, y: number): Element | null {
  const { children } = parent;
  let index = firstBelow(children, y);
  while (index < children.length && !inFlow(children[index])) index++;
  if (index === children.length) do index--; while (index >= 0 && !inFlow(children[index]));
  if (index < 0) return null;
  const child = children[index];
  const { display, transform, translate } = getComputedStyle(child);
  return display.startsWith("inline") || !UNMOVED.includes(transform) || !UNMOVED.includes(translate) ? null : child;
}

/** The deepest block at the line `y`: the paragraph, not the reply it is in, whose earlier parts can still change height. */
export function blockAt(content: Element, y: number): Element | null {
  let block = rowAt(content, y);
  if (block && !isDrawn(block)) return block;
  // Which of its own content a box shows is up to its own scroll position.
  while (block && !scrollsItself(block)) {
    const child = childAt(block, y);
    if (!child) break;
    block = child;
  }
  return block;
}

/**
 * What stands nearer to the line `y` than `block` does, when that is no message: the line in place of a turn's older steps, a
 * date. A chat of folded turns can show nothing else for half a screen. They come and go, so the view is not held by them, but
 * a phone being turned takes none of them away.
 */
export function nearerThan(block: Element, content: Element, y: number): Mark | null {
  const own = block.getBoundingClientRect();
  if (own.top <= y && own.bottom > y) return null;
  const { children } = content;
  const start = firstBelow(children, y);
  const next = (from: number, step: 1 | -1): Element | null => {
    let index = from;
    while (index >= 0 && index < children.length && !inFlow(children[index])) index += step;
    return children[index] ?? null;
  };
  const below = next(start, 1), above = next(start - 1, -1);
  const gapBelow = below ? below.getBoundingClientRect().top - y : Infinity, gapAbove = above ? y - above.getBoundingClientRect().bottom : Infinity;
  const node = gapAbove < gapBelow ? above : below;
  if (!node || isMessage(node)) return null;
  const { top, height } = node.getBoundingClientRect();
  return { node, below: top - own.top, height };
}

// ---- Finding it again ------------------------------------------------------

/** The way from `row` down to `node`, child by child. */
function pathTo(node: Element, row: Element): number[] {
  const path: number[] = [];
  let at = node;
  while (at !== row && at.parentElement) {
    path.unshift(Array.prototype.indexOf.call(at.parentElement.children, at));
    at = at.parentElement;
  }
  return path;
}

/** Something that was near a block, or around it: how far below the block it started, and how tall it was. */
export interface Mark {
  readonly node: Element;
  readonly below: number;
  readonly height: number;
}

/**
 * Enough to find a block again in the page it is on. A reply is drawn afresh when it settles, a page boundary regroups a run
 * of tools, and a long chat's window drops rows from either end.
 */
export interface Bearings {
  /** The row the block was in, a child of the content element, and everything around the block from there down to itself. */
  readonly around: readonly Mark[];
  /** The way down, child by child. */
  readonly path: readonly number[];
  readonly id: string | null;
  /** The messages on either side. A reply still being written has no id, and its redrawn self comes after the same one. */
  readonly after: Mark | null;
  readonly before: Mark | null;
}

export function takeBearings(node: Element, content: Element): Bearings {
  const { top } = node.getBoundingClientRect();
  const mark = (other: Element): Mark => {
    const box = other.getBoundingClientRect();
    return { node: other, below: box.top - top, height: box.height };
  };
  const row = rowOf(node, content);
  const path = pathTo(node, row);
  const around = [mark(row)];
  for (const index of path) around.push(mark(around[around.length - 1].node.children[index]));
  const own = named(row);
  const after = message(row.nextElementSibling, "nextElementSibling");
  const before = message(row.previousElementSibling, "previousElementSibling");
  return { around, path, id: own && readingId(own), after: after && mark(after), before: before && mark(before) };
}

/** What stands where the block stood, by what it was then. Null when nothing that was near it is left. */
export function findAgain({ around, path, id, after, before }: Bearings, content: Element): Mark | null {
  const [{ node: row }] = around;
  let again: Element | null = row;
  if (!row.isConnected) {
    const same = id === null ? null : rowById(content, id);
    if (same) again = rowOf(same, content);
    else again = id === null && before?.node.isConnected ? message(before.node.nextElementSibling, "nextElementSibling") : null;
  }
  if (!again) return [after, before].find((other) => other?.node.isConnected) ?? null;
  // As far down as the new row goes. A picture in it may not be there yet: with the whole row held in its place, by a top that
  // was 3,000 px up and with less in it for now, everything below went off the screen.
  let found: Mark = { ...around[0], node: again };
  for (const [depth, index] of path.entries()) {
    const was = around[depth + 1];
    const child = found.node.children[index];
    if (child?.tagName !== was.node.tagName) break;
    found = { ...was, node: child };
  }
  return found;
}

/** Where a block is, in terms that outlive its element and the page it was on. */
export interface Address {
  /** The row it is in, or the nearest one above that has an id. */
  readonly entryId: string;
  /**
   * How many messages below that one. A reply has no id while it is being written; measured from the message above it, the
   * reader came back as far off as the reply's own code and pictures had grown since.
   */
  readonly after: number;
  /** The way down to it from its row, child by child. */
  readonly path: readonly number[];
}

export function addressOf(node: Element, { around: [{ node: row }] }: Bearings): Address | null {
  const own = node.closest(ROW);
  let after = 0;
  for (let at: Element | null = row; at; at = message(at.previousElementSibling, "previousElementSibling")) {
    const near = own ?? named(at);
    const entryId = near && readingId(near);
    if (entryId) return { entryId, after, path: pathTo(node, own ?? row) };
    after++;
  }
  return null;
}

/** What is at an address now. A reply saved shorter than it was written has its last block there. */
export function blockAtAddress(content: Element, { entryId, after, path }: Address): Element | null {
  let at = rowById(content, entryId);
  if (at && after > 0) at = rowOf(at, content);
  for (let left = after; at && left > 0; left--) at = message(at.nextElementSibling, "nextElementSibling");
  for (const index of path) at = at && (at.children[index] ?? at.lastElementChild ?? at);
  return at;
}
