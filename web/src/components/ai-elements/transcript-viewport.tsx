/*!---------------------------------------------------------------------------------------------
 *  Copyright (c) StackBlitz. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
"use client";
// Ported from use-stick-to-bottom 1.1.6 (MIT, StackBlitz) and rewritten for omp-pulse. The licence text is in NOTICE in this directory.

import { createContext, useContext, useMemo, useState, useSyncExternalStore } from "react";
import type { ComponentProps, MouseEvent, TouchEvent as ReactTouchEvent, RefObject } from "react";

import { CONTROL, Press } from "@/lib/press";
import { cn } from "@/lib/utils";
import { prefersReducedMotion } from "@/platform/appearance";
import { tally, telemetryOn, track } from "@/platform/telemetry";

import {
  addressOf, blockAt, blockAtAddress, draw, drawLanded, drawOnScreen, findAgain, layoutScale, letGo, nearerThan, offsetOf, ROW, rowOf, scrollsItself, takeBearings, type Address, type Bearings, type Drawn, type Mark,
} from "./scroll-anchor";

/**
 * One owner of the transcript's scroll position, and one place that writes it.
 *
 * The view FOLLOWS the newest message, or the reader is READING. Either way it is
 * anchored to one block of the transcript: the one at the reading line, or the one
 * the reader last asked for (the fold they tapped, the message they jumped to or
 * sent). In every frame in which anything moved, `settle` runs once, after layout
 * and before paint:
 *
 * 1. What moved the scroll position since the last frame was the reader. Nothing
 *    else can: the scroll area never ends above the bottom of the view (`reach`),
 *    so the browser has no reason to clamp it.
 * 2. What moved the anchor besides that was layout: an older page, a late image,
 *    a diagram, an estimate that resolved. The browser is told which block the
 *    anchor is (`keep`), and moves the scroll position along with it as part of that
 *    layout, so the anchor does not move at all. What it leaves (Safari can't do it,
 *    and nobody does for an element that was replaced) is written back, in the frame
 *    it happened in.
 * 3. A following view goes on to the end. While a finger is on the glass it waits.
 *
 * Before this, five callbacks wrote the position, each guessing whether a scroll
 * event was the reader or a clamp, and two of them often wrote in the same frame.
 * After that everything was written back, which is a layout, a write and a second
 * layout for every page that lands: 367 times in 77 minutes of one phone's reading.
 * Under a fling some of those were seen, as text 7 to 9 px from where the finger had it.
 * Replayed in a browser, more than half of the generated conversations had the view
 * move by itself (e2e/browser/verify-reading-position.mjs).
 */

/** The UI's "near the end" (Down button, unread count). It is not a lock rule. */
export const NEAR_BOTTOM_PX = 70;
/**
 * A reader whose own downward scroll ends this close to the end is following
 * again. The library re-locked within 70 px on any downward movement or content
 * shrink, so a reader still reading 60 px above the end was taken over by the
 * next shrink or the next token.
 */
const RELOCK_PX = 24;
/** Growth is followed instantly for this long after the rows first appear or the app comes back, or until the first gesture. */
const OPEN_SETTLE_MS = 500;
/**
 * How far down the screen the reader is taken to be reading: what is above this line may change height without moving the
 * text at it. The anchor used to be the first row that STARTED on screen. Inside a long reply that is the message after the
 * one being read, so an image or a diagram arriving above the eye moved the text.
 */
const READING_LINE = 0.4;

/**
 * How the view travels. Firmer than the library's default ("smooth": damping
 * 0.7, stiffness 0.05, mass 1.25), which trailed a streaming reply by a floaty
 * ~150ms time constant. These are DeepSeek's catch-up spring (critically damped,
 * stiffness 700) mapped onto the library's per-frame model: critically damped
 * there at 60 Hz and overdamped at 120 Hz, so it never overshoots on either.
 */
const SPRING = { damping: 0.41, stiffness: 0.13 } as const;
const SIXTY_FPS_INTERVAL_MS = 1000 / 60;
/** How long a page coasts after a finger has thrown it, at most. */
const COAST_MS = 1_500;

/** What folds in place. A popup menu does not change the transcript. */
const SHOW_ALL = "[data-testid='show-all'], [data-testid='made-files-all']";
// The old panel goes away, or (for Table, still needed by Copy) stays connected with a zero-sized box.
// Neither is a reading anchor. Hold the control above it instead, just as for a fold.
const VIEW_SWITCH = "[data-testid='table-view'] [role='radio'], [data-rich='tabs'] [role='tab']";
const DISCLOSURE = `[aria-expanded]:not([aria-haspopup]), ${SHOW_ALL}`;
/** Whether the browser can hold on to a block by itself (scroll anchoring). Safari can't. */
const ANCHORS = globalThis.CSS?.supports?.("overflow-anchor", "auto") === true;
/** How much better the other explanation has to be for a scroll of which the browser had no part (`listenTo`). */
const USUALLY_HOLDS_PX = 60;
/** On the way down to the block that it is to hold on to. */
const KEPT = "data-kept";
/**
 * For the scroller: nothing beside that way is a block to hold on to. Said of everything, with the way as the exception, and not
 * of "what is beside a marked element": for that the browser worked out the styles of all that stands under a mark each time
 * one moved, which made a long chat 12 ms slower to open on a phone's processor.
 */
const HOLDS_ONLY = "[&_*]:[overflow-anchor:none] [&_[data-kept]]:[overflow-anchor:auto]";
/** Finger travel before a drag counts as intent rather than a tap's jitter. */
const DRAG_ESCAPE_PX = 12;
/** Vertical travel within one drag that sets (or reverses) the reader's heading. */
const HEADING_STEP_PX = 8;

/**
 * Which way the reader last asked the transcript to move, from their own input
 * (a drag, the wheel, a scroll key, a scrollbar drag); `null` until they do.
 * Program writes and layout never change it.
 */
export type ReaderHeading = "up" | "down" | null;

/** Where a reader was: the block they were reading, and where on the screen its top edge was. */
export interface ReadingPlace extends Address {
  readonly offset: number;
  readonly height: number;
  /** How tall the transcript was on the screen. */
  readonly view: number;
}

export interface HoldOptions {
  /** Travel there over several frames, for a reader who should see where the view went. */
  glide?: boolean;
  /** Leave blank room under the content when the target cannot reach its offset without it. */
  room?: boolean;
}

export interface TranscriptViewport {
  /** The scroller element. */
  scrollRef: RefObject<HTMLElement | null>;
  /** Save an interrupted read, never a transient offset while following the tail. */
  readingPlace(): ReadingPlace | null;
  /**
   * Take the reader back to a saved place: now, or as soon as its row is on the page. It stands until they move or ask for
   * something else. `onFound` is told whether the view is at the place or has too little above it for now, and again each time
   * that changes. Returns the way to call it off.
   */
  resume(place: ReadingPlace, onFound: (there: boolean) => void): () => void;
  /** React state: following the newest message. */
  following: boolean;
  /** React state: within NEAR_BOTTOM_PX (70) of the end. For UI only (Down button, unread reset). */
  nearBottom: boolean;
  /** Always-current reads for effects and event handlers. */
  isFollowing(): boolean;
  /** In the middle of the chat, on the way back to a place there that is not on the page yet, or with a finger on what is shown. */
  isReading(): boolean;
  distanceFromBottom(): number;
  /** The reader's heading (see ReaderHeading). An always-current read; never React state, so a flip re-renders nothing. */
  heading(): ReaderHeading;
  /** Called on every change of heading, and on the first heading of each drag even when unchanged (a new drag is a new request). Returns the unsubscribe. */
  onHeading(listener: (heading: ReaderHeading) => void): () => void;
  /** Stop following. The view stays where it is until the reader returns to the end or `follow` is called. */
  release(): void;
  /** Follow again and go to the end. Resolves true on arrival, false when something else took over. */
  follow(): Promise<boolean>;
  /**
   * Stop following and rest `target` at `offsetPx` from the scroller's top edge, whatever the layout does, until the reader
   * scrolls. Resolves true on arrival, false when something else took over.
   */
  hold(target: Element, offsetPx: number, options?: HoldOptions): Promise<boolean>;
}

interface Snapshot {
  readonly following: boolean;
  readonly nearBottom: boolean;
}

interface Drag {
  readonly x: number;
  readonly y: number;
  readonly nested: boolean;
  /** Where the drag last decided the heading, so one that reverses mid-gesture is read as such. */
  headingY: number;
}

/** The block that stays where it is on the screen while everything around it changes. */
interface Anchor {
  node: Element;
  /** Where its top edge was last painted, from the scroller's top edge. */
  offset: number;
  /** Where its top edge belongs. The two differ only while the view travels. */
  goal: number;
  /** Its height when last painted. A turned phone re-wraps it, and the reader is still the same share of the way down. */
  height: number;
  /** Set when the reader asked for this block. It then stays the anchor until they scroll, wherever on the screen it is. */
  asked: Asked | null;
  bearings: Bearings;
  /** What stood nearer to the reading line, if that is no message. A turned phone goes by it. */
  nearer: Mark | null;
}

interface Asked extends HoldOptions {
  /** Placed from the top edge (a send, a jump), so a keyboard resizing the view from below does not move it. */
  readonly fromTop: boolean;
  /** A fold being opened: once its content is laid out, bring that into view. */
  opens: boolean;
}

/** Where an element started in the content when that was last looked at. */
interface Spot {
  readonly node: Element;
  readonly at: number;
}

/** The way back to a saved place. */
interface Return {
  readonly place: ReadingPlace;
  readonly onFound: (there: boolean) => void;
  /** Whether it is on the screen where it was. Undefined while its row is not on the page. */
  there: boolean | undefined;
  told: boolean | undefined;
}

function listen<K extends keyof HTMLElementEventMap>(
  target: HTMLElement,
  type: K,
  handler: (event: HTMLElementEventMap[K]) => void,
  options: AddEventListenerOptions,
): void;
function listen<K extends keyof DocumentEventMap>(
  target: Document,
  type: K,
  handler: (event: DocumentEventMap[K]) => void,
  options: AddEventListenerOptions,
): void;
function listen(target: EventTarget, type: string, handler: (event: never) => void, options: AddEventListenerOptions): void {
  // The overloads above tie `handler` to the event type; this is the one place that has to forget it.
  target.addEventListener(type, handler as EventListener, options);
}

/** True when `target` sits inside a scroller of its own, so a drag or key there is not ours. */
function insideNestedScroller(target: EventTarget | null, scroller: HTMLElement): boolean {
  for (let node = target instanceof Element ? target : null; node && node !== scroller; node = node.parentElement) {
    if (scrollsItself(node)) return true;
  }
  return false;
}

/** Typing in a field must never be read as scrolling the transcript. */
function inEditable(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('input, textarea, [contenteditable]:not([contenteditable="false"])') !== null;
}

/** A selection that touches the transcript (the library's `isSelecting`, minus the collapsed caret a plain click leaves). */
function selectionWithin(scroller: HTMLElement): boolean {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return false;
  const { commonAncestorContainer: common } = selection.getRangeAt(0);
  return common.contains(scroller) || scroller.contains(common);
}

function keyDirection(event: KeyboardEvent): "up" | "down" | null {
  switch (event.key) {
    case "PageUp":
    case "ArrowUp":
    case "Home":
      return "up";
    case "PageDown":
    case "ArrowDown":
    case "End":
      return "down";
    case " ":
      return event.shiftKey ? "up" : "down";
    default:
      return null;
  }
}

/**
 * Where a block belongs once the screen has another shape: as much of it above the reading line as there was. One that is not at
 * the line, for want of anything there, is as far from it as part of the screen: a message with room under it was cut off.
 */
function reshaped(offset: number, was: number, tall: number, from: number, to: number): number {
  const line = to * READING_LINE;
  const into = from * READING_LINE - offset;
  if (into < 0) return line - (into * to) / from;
  return into <= was ? line - (into * tall) / Math.max(1, was) : line - tall - ((into - was) * to) / from;
}

/** How much of a fold being opened the composer would cover, as far as the tapped row can rise to show it. */
function hiddenByFold(trigger: Element, offset: number, height: number): number {
  const composer = parseFloat(document.documentElement.style.getPropertyValue("--composer-height")) || 0;
  const usable = height - composer;
  const container =
    trigger.closest(
      "[data-testid='turn-work'], [data-testid='work-step'], [data-testid='thought'], [data-testid='edit-summary'], [data-testid='diff-part'], [data-testid='tool-output']",
    ) ?? trigger.parentElement;
  if (!container || usable <= 0) return 0;
  const row = trigger.getBoundingClientRect();
  // The fold is still on its way open: its content already has its full height.
  const content = container.querySelector(":scope > .fluid-collapse[data-open='true'] > .fluid-collapse-inner");
  const opened = content?.scrollHeight || container.getBoundingClientRect().bottom - row.bottom;
  if (opened <= 0) return 0;
  const hidden = offset + row.height + Math.min(opened, 260, Math.max(120, usable * 0.45)) + 20 - usable;
  const rise = Math.min(hidden, offset - usable * 0.25);
  return rise < 6 ? 0 : rise;
}

/**
 * The scroll position's one owner. Plain class, not hooks: every observer,
 * listener and frame it starts ends with the scroller it was started for.
 */
class ViewportEngine {
  readonly scrollRef: RefObject<HTMLElement | null> = { current: null };
  private content: HTMLElement | null = null;
  private floor: HTMLElement | null = null;
  private observer: ResizeObserver | null = null;
  private mutations: MutationObserver | null = null;
  private listeners: AbortController | null = null;
  private frame: number | null = null;

  // The state.
  private following = true;
  private anchor: Anchor | null = null;
  private back: Return | null = null;
  /** A finger is on the glass: nothing under it may move, once there is something to see there (`held`). */
  private finger = false;
  /** Nothing has been painted yet, or only behind the opening curtain. */
  private unseen = true;
  /** Following, but where the reader stopped, up to RELOCK_PX short of the end. The next thing to arrive takes the view along. */
  private resting = false;
  /** On the way to the end, to be seen going there: `follow`, or a finger lifted from a view that fell behind. */
  private travelling = false;
  /** `undefined` = unspecified (growth glides); `false` = idle, so growth is a late image or an older page and never glides. */
  streaming: boolean | undefined = undefined;
  /** An agent is at work: words are coming in, or a command runs between two steps. */
  working = false;
  earlier = false;

  // What the last frame left behind.
  private top = 0;
  /** The scroll position when it was last asked for. */
  private known = 0;
  /** How much of what it has moved since the last frame was the browser holding on to the anchor (`listenTo`). */
  private carried = 0;
  /** Where what the browser holds on to started in the content when the position was last asked for. */
  private spot: Spot | null = null;
  /** And the row under it, if that is on the screen. */
  private below: Spot | null = null;
  /** How far the reader last scrolled in one frame, and when. */
  private pace = 0;
  private pacedAt = -Infinity;
  /** The way down from the content to the anchor, as the browser was told it. */
  private kept: readonly Element[] = [];
  private under: Element | null = null;
  /** Rows the browser would have skipped, until they are far away. */
  private readonly drawn: Drawn = new Map();
  private width = 0;
  private height = 0;
  private end = 0;
  private padding = 0;
  /** From the bottom of the view to the end of the content. Negative: blank room. */
  private left = 0;
  /** Where the scroll area ends (`reach`). */
  private reached = 0;
  /** Another block may be the one at the reading line. */
  private relook = false;
  private populated = false;
  private openUntil = 0;
  /** The same, only as the chat opens and not as the app comes back to it. */
  private openingUntil = 0;
  /** How far the reader has moved in one direction. Rounding goes both ways, so it never adds up to a pixel. */
  private drift = 0;

  // Travelling.
  private velocity = 0;
  private steppedAt = 0;
  /** An animation frame has come for the next step. A step taken whenever the page is laid out was sometimes two in one frame. */
  private due = false;
  private arrivals: Array<(arrived: boolean) => void> = [];

  // The reader's input.
  private touches: AbortController | null = null;
  private drag: Drag | null = null;
  /** What the last finger came down on, anywhere under the root: the button that goes to the end is beside the scroller. */
  private readonly pressed = new Press();
  private mouseDown = false;
  /** Until then the view may move with nobody touching it: a fling, or a wheel or key the browser smooths. */
  private coastsUntil = 0;
  private headingValue: ReaderHeading = null;
  /** This drag has not reported a heading yet. */
  private headingFresh = false;
  /** The listeners have not been told of `headingValue` yet. */
  private headingNews = false;
  private readonly headingListeners = new Set<(heading: ReaderHeading) => void>();

  /** For the recording: what was being read when the last frame was painted, and where the reader has scrolled that to since. */
  private sight: Pick<Anchor, "node" | "offset" | "bearings"> | null = null;
  /** Asks what is known of the last frame, and stops looking (`witness`). */
  private unwatch: (() => void) | null = null;

  // React.
  private settling = false;
  private snapshot: Snapshot = { following: true, nearBottom: true };
  private readonly subscribers = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  };

  readonly getSnapshot = (): Snapshot => this.snapshot;

  /**
   * Nobody is told anything while `settle` runs. React answers there and then, in the middle of the frame, with whatever else it
   * had waiting: a picture let in that way moved the text by 230 px after it had been put right.
   */
  private tell(): void {
    const nearBottom = this.left <= NEAR_BOTTOM_PX;
    const changed = this.following !== this.snapshot.following || nearBottom !== this.snapshot.nearBottom;
    if (!changed && !this.headingNews) return;
    if (this.settling) {
      this.nextFrame();
      return;
    }
    if (this.headingNews) {
      this.headingNews = false;
      for (const listener of [...this.headingListeners]) listener(this.headingValue);
    }
    if (!changed) return;
    this.snapshot = { following: this.following, nearBottom };
    track("follow", { following: this.following, near: nearBottom });
    for (const listener of this.subscribers) listener();
  }

  // ---- What the app can ask ------------------------------------------------

  readonly isFollowing = (): boolean => this.following;

  readonly isReading = (): boolean => !this.following || this.finger || (this.back !== null && !this.back.there);

  /**
   * To the end of the content, not of the scroll area: blank room under a sent
   * message scrolls but holds nothing. Measuring "the bottom" to it showed Jump to
   * latest with the whole reply in view, and tapping it scrolled the reply away.
   */
  readonly distanceFromBottom = (): number => {
    const el = this.scrollRef.current;
    if (!el || !this.content) return 0;
    const box = el.getBoundingClientRect();
    return Math.max(0, (this.content.getBoundingClientRect().bottom - box.top) / layoutScale(el, box) - el.clientHeight);
  };

  readonly heading = (): ReaderHeading => this.headingValue;

  readonly onHeading = (listener: (heading: ReaderHeading) => void): (() => void) => {
    this.headingListeners.add(listener);
    return () => {
      this.headingListeners.delete(listener);
    };
  };

  private setHeading(next: "up" | "down"): void {
    const fresh = this.headingFresh;
    this.headingFresh = false;
    if (next === this.headingValue && !fresh) return;
    this.headingValue = next;
    this.headingNews = true;
    this.tell();
  }

  readonly readingPlace = (): ReadingPlace | null => {
    const el = this.scrollRef.current;
    const { content } = this;
    if (!el || !content || this.following || this.distanceFromBottom() <= 2) return null;
    // A reply that is saved the moment they leave has just been drawn afresh, and the place in it was lost with the old one.
    const anchor = this.anchored(content);
    const address = anchor && addressOf(anchor.node, anchor.bearings);
    const block = address && blockAtAddress(content, address);
    if (!block) return null;
    // Where the reader saw it last, and what their finger did since.
    const offset = anchor.offset - this.scrolledSince(el) + offsetOf(block, el) - offsetOf(anchor.node, el);
    return { ...address, offset, height: block.getBoundingClientRect().height, view: this.height };
  };

  readonly resume = (place: ReadingPlace, onFound: (there: boolean) => void): (() => void) => {
    const back: Return = { place, onFound, there: undefined, told: undefined };
    this.back = back;
    this.goBack();
    this.arm();
    return () => {
      if (this.back !== back) return;
      this.back = null;
      this.relook = true;
      this.arm();
    };
  };

  /**
   * Holds the view to the place it is to come back to, once that is on the page. Again with every layout until the chat is
   * shown. A row that was never drawn only has a guessed height, and the computer's page replaces the saved copy meanwhile:
   * asked once, the view said it was there with less above the place than it needs, and the chat came up with it too high.
   */
  private goBack(): void {
    const el = this.scrollRef.current;
    const { content, back } = this;
    if (!el || !content || !back) return;
    const { place } = back;
    const block = blockAtAddress(content, place);
    if (!block) {
      back.there = undefined;
      return;
    }
    this.leave("place");
    draw(block, content, this.drawn);
    const { height: tall } = block.getBoundingClientRect();
    const same = el.clientHeight === place.view;
    // The phone was turned meanwhile, or the keyboard is up.
    const offset = same ? place.offset : reshaped(place.offset, place.height, tall, place.view, el.clientHeight);
    this.anchorTo(block, offset, null, offset, same ? place.height : tall);
    back.there ??= false;
  }

  readonly release = (): void => {
    if (this.following) this.leave("release");
  };

  readonly follow = (): Promise<boolean> => {
    if (!this.content) return Promise.resolve(false);
    this.halt();
    this.back = null;
    this.rejoin("follow");
    this.travelling = true;
    this.tell();
    return this.arrival();
  };

  readonly hold = (target: Element, offsetPx: number, options: HoldOptions = {}): Promise<boolean> => {
    if (!this.content?.contains(target)) return Promise.resolve(false);
    const painted = this.painted(target);
    this.back = null;
    this.leave("hold");
    draw(target, this.content, this.drawn);
    this.anchorTo(target, painted, { ...options, fromTop: true, opens: false }, offsetPx);
    return this.arrival();
  };

  /** Gives a tap to what the finger came down on, when something else has slid under it since. */
  readonly redirectTap = (event: MouseEvent<HTMLElement>): boolean => {
    const pressed = this.pressed.missed(event);
    if (!pressed?.isConnected || !(event.target instanceof Element)) return false;
    const meant = pressed.closest<HTMLElement>(CONTROL);
    if (event.target.closest(CONTROL) === meant) return false;
    event.preventDefault();
    event.stopPropagation();
    meant?.click();
    return true;
  };

  readonly press = (event: ReactTouchEvent<HTMLElement>): void => {
    // The page may have changed since it was painted, and the browser goes by what is there now. The finger was aimed at what
    // was on the screen, and that is back in its place first, held as under any finger: rows that had just arrived at the end
    // took the text away from under it.
    const { finger } = this;
    const el = this.scrollRef.current;
    // How far a coasting page has come is known before its scroll event says so.
    if (el) this.listenTo(el, "reader");
    this.finger = true;
    this.settle();
    this.finger = finger;
    this.pressed.down(event);
  };

  /**
   * Any tapped fold stops following and stays under the thumb, so opening one
   * near the end never flings it upward. If what opens would be behind the
   * composer, `settle` glides just enough of it into view.
   */
  readonly holdToggledRow = (target: EventTarget, byArrow = false): void => {
    if (!(target instanceof Element)) return;
    const choice = target.closest(VIEW_SWITCH);
    if (!byArrow && choice?.matches("[aria-checked='true'], [aria-selected='true']")) return;
    const trigger = choice ?? (byArrow ? null : target.closest(DISCLOSURE));
    if (!trigger || !this.content?.contains(trigger)) return;
    const opens = trigger.getAttribute("aria-expanded") === "false" || trigger.matches(SHOW_ALL);
    const painted = this.painted(trigger);
    this.openUntil = 0;
    this.back = null;
    this.leave("fold");
    this.anchorTo(trigger, painted, { fromTop: false, opens, glide: true });
    this.arm();
  };

  /** Whatever the view was on its way to, it stays where it is. */
  private halt(): void {
    this.arrive(false);
    this.travelling = false;
    this.velocity = 0;
    const { anchor } = this;
    if (!anchor) return;
    anchor.goal = anchor.offset;
    if (!anchor.asked) return;
    anchor.asked = null;
    this.relook = true;
  }

  private leave(by: string): void {
    this.halt();
    if (!this.following) return;
    this.following = false;
    track("scroll.lock", { to: "free", by });
    this.tell();
  }

  private rejoin(by: string): void {
    this.resting = false;
    if (this.following) return;
    this.following = true;
    track("scroll.lock", { to: "following", by });
  }

  private arrival(): Promise<boolean> {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    this.arrivals.push(resolve);
    this.arm();
    return promise;
  }

  private arrive(arrived: boolean): void {
    const pending = this.arrivals;
    this.arrivals = [];
    for (const resolve of pending) resolve(arrived);
  }

  private anchorTo(node: Element, offset: number, asked: Asked | null, goal = offset, height = node.getBoundingClientRect().height): void {
    if (this.content) this.anchor = { node, offset, goal, height, asked, bearings: takeBearings(node, this.content), nearer: null };
    this.keep(node, this.under);
    // Drawing the row it is in, just now, can have moved what the browser held on to until here.
    const el = this.scrollRef.current;
    if (el) this.listenTo(el, "browser");
    if (!asked) return;
    // They are looking at this now. What they were reading may go: a fold pushes away what was under it.
    this.unwatch?.();
    this.sight = null;
  }

  /** Where an element was in the last frame: as far from the anchor as it is now, though layout or the reader has moved both since. */
  private painted(node: Element): number {
    const el = this.scrollRef.current;
    const { anchor } = this;
    if (!el) return 0;
    if (anchor?.node.isConnected) return anchor.offset + offsetOf(node, el) - offsetOf(anchor.node, el);
    return offsetOf(node, el) + this.scrolledSince(el);
  }

  // ---- Who moved it --------------------------------------------------------

  /**
   * Has the browser hold on to `node`: it adds what a layout moves that by to the scroll position, before the layout is done
   * (scroll anchoring). Left to itself it picks a block at the top edge, and whatever changed between there and the reading
   * line still moved the text. Everything beside the way down to `node` is ruled out (HOLDS_ONLY), which leaves the one.
   *
   * Its row is no longer left to `content-visibility: auto`. While the browser skips a row, as it does until that is near, it
   * finds nothing in it to hold on to but the row, and stays with that: what then changed above the text in the same row moved
   * the text. Chromium also reports a jump that nobody sees when what it holds on to is in a row that clips its contents.
   *
   * `under` is what it turns to when the whole row of `node` goes in one go. An older page that brings more of a turn's steps
   * has the group they are in drawn afresh, and the page can be laid out before anybody hears of that.
   */
  private keep(node: Element | null, under: Element | null = null): void {
    const { content } = this;
    if (!ANCHORS || !content) return;
    if (this.under !== under) {
      if (this.under && !this.kept.includes(this.under)) this.under.removeAttribute(KEPT);
      under?.setAttribute(KEPT, "under");
      this.under = under;
    }
    if (this.kept[this.kept.length - 1] === node) return;
    const way: Element[] = [];
    for (let at = node; at && at !== content; at = at.parentElement) way.push(at);
    way.reverse();
    if (this.scrollRef.current) letGo(this.drawn, this.scrollRef.current);
    if (node) draw(node, content, this.drawn);
    for (const old of this.kept) if (!way.includes(old) && old !== under) old.removeAttribute(KEPT);
    for (const step of way) step.setAttribute(KEPT, "");
    this.kept = way;
  }

  /**
   * Asks for the scroll position, and takes note of who has moved it since it was last asked for.
   *
   * It only changes when a frame begins, by the reader's hand, and in a layout, by the browser holding on to the anchor. So
   * what a scroll event finds is the reader's, and what is found once the frame is laid out is the browser's. Asking lays the
   * page out, though: a page that landed since the last frame, or a row that is drawn now that it is near the screen, is part
   * of what a scroll event finds. The browser's share is how far that has pushed the anchor down the content, or once in a
   * while nothing. A finger, and a page it has thrown, goes on much as it did, which tells the two apart.
   *
   * Not asked right after a change to the page: with a finger down, the browser gives up what it moved in a layout between
   * two frames when it hears how far the finger has come.
   */
  private listenTo(el: HTMLElement, who: "reader" | "browser"): number {
    const at = el.scrollTop;
    if (!ANCHORS) return at;
    const by = at - this.known;
    const { spot } = this;
    const pushed = spot?.node.isConnected ? offsetOf(spot.node, el) + at - spot.at : 0;
    const held = this.kept[this.kept.length - 1];
    this.spot = held?.isConnected ? { node: held, at: offsetOf(held, el) + at } : null;
    this.known = at;
    if (by === 0) return at;
    if (who === "browser") this.carried += by;
    else {
      const now = performance.now();
      const pace = now - this.pacedAt < 100 ? this.pace : 0;
      const from = at - by;
      // As far as the scroll area goes, which grew or shrank in the same layout.
      const share = pushed > 0 ? Math.min(pushed, Math.max(0, el.scrollHeight - el.clientHeight - from)) : Math.max(pushed, -from);
      const carried = Math.abs(by - share - pace) < Math.abs(by - pace) + USUALLY_HOLDS_PX ? share : 0;
      this.carried += carried;
      this.pace = by - carried;
      this.pacedAt = now;
    }
    return at;
  }

  /**
   * The highest position the view stays at. At the very top the browser holds on to nothing, and that is where a fling ends when
   * it is faster than the next older page: the page pushed the text away, 252 to 3,046 px, and the view went after it.
   */
  private get highest(): number {
    return ANCHORS && this.earlier ? 1 : 0;
  }

  /** How far the reader has scrolled since the last frame. */
  private scrolledSince(el: HTMLElement): number {
    return this.listenTo(el, "browser") - this.top - this.carried;
  }

  private readonly onScroll = (): void => {
    const el = this.scrollRef.current;
    if (el) this.listenTo(el, "reader");
    this.arm();
  };

  // ---- Settling ------------------------------------------------------------

  /**
   * Asks for `settle` in this frame. A ResizeObserver callback is the one moment that has the frame's final layout and is
   * still before its paint: after a scroll event or an effect the layout can still change, and what an animation frame finds
   * has been seen already. An observer reports only a change of size, and a page added above in the same commit as an equal
   * trim below changes none; starting to observe always reports.
   */
  private readonly arm = (): void => {
    if (!this.content || !this.observer) return;
    this.observer.unobserve(this.content);
    this.observer.observe(this.content, { box: "border-box" });
  };

  private nextFrame(): void {
    this.frame ??= requestAnimationFrame(() => {
      this.frame = null;
      this.due = true;
      this.tell();
      this.arm();
    });
  }

  /**
   * What is under the finger stays where it is. Not in a chat that is still behind its opening curtain: a reader who put a
   * finger down before it was shown got it 7,000 px from its newest message, because the computer's page had landed on top of
   * the saved copy meanwhile.
   */
  private get held(): boolean {
    return this.finger && !this.unseen;
  }

  private readonly settle = (): void => {
    const el = this.scrollRef.current;
    const { content } = this;
    if (!el || !content) return;
    const height = el.clientHeight;
    if (height === 0) return;
    let scrolled = this.listenTo(el, "browser");
    const most = el.scrollHeight - height;
    // Stretched past an end by iOS, which brings the page back by itself. A write would cut that short, so there is none while
    // what is read is only where the stretch put it. An older page that lands during it is another matter: left until the
    // stretch was over, it showed its own first lines, 3,000 px from the reader's.
    if (scrolled < -1 || scrolled > most + 1) {
      const { anchor } = this;
      if (!anchor || (anchor.node.isConnected && Math.abs(offsetOf(anchor.node, el) - anchor.offset + scrolled - this.carried - this.top) < 1)) return;
    }
    this.settling = true;
    this.unwatch?.();
    const now = performance.now();
    const width = el.clientWidth;
    const box = el.getBoundingClientRect();
    const scale = layoutScale(el, box);
    const first = this.height === 0;
    const turned = !first && width !== this.width;
    const taller = first ? 0 : height - this.height;
    const padding = parseFloat(getComputedStyle(content).paddingBottom) || 0;
    const reserved = first ? 0 : padding - this.padding;
    if (!this.populated && content.querySelector(ROW)) {
      // Not before there are rows: an empty chat waiting on a slow link would use the time up.
      this.populated = true;
      this.openUntil = this.openingUntil = now + OPEN_SETTLE_MS;
    }

    // What the reader did. A view growing taller at the very end of the scroll area is the one clamp `reach` cannot prevent.
    // The browser put it at what was the end at that moment, and the content may have grown since.
    let from = this.top;
    const own = scrolled - this.carried;
    if (taller > 0 || turned) {
      const ends = [this.reached - height, most - this.carried].sort((a, b) => a - b);
      from = Math.max(Math.min(from, ends[0]), Math.min(from, ends[1], own));
    }
    const by = own - from;
    // Positions are rounded. A tenth of a pixel that nobody scrolled took a reader who had asked for the end off it again.
    const rounded = this.carried !== 0 && Math.abs(by) < 1;
    this.drawAround(content, el, by, scale);
    // What was drawn just now can have moved the anchor, and the browser the position with it.
    scrolled = this.listenTo(el, "browser");
    // Up to a whole pixel, like the scroll area, but not for the last digit of a fraction.
    const end = Math.ceil((content.getBoundingClientRect().bottom - box.top) / scale + scrolled - 0.02);
    /** The view goes where it was asked to, or the screen itself has changed: the text is meant to move. */
    let meant = first || turned || taller !== 0;
    // Nobody's finger, wheel or key: whoever was reading saw this as a jump.
    if (Math.abs(by) > 200 && !this.finger && !this.mouseDown && now > this.coastsUntil) {
      track("scroll.jump", { px: Math.round(by), shrank: Math.max(0, this.end - end), following: this.following });
    }
    if (by !== 0) this.readerMoved(by, rounded);
    this.goBack();
    scrolled = this.listenTo(el, "browser");
    // Not on the page yet, it is no different from any other chat.
    const returning = this.back?.there !== undefined;

    // What the layout did, and where the view has to be for the anchor to be where it was.
    const anchor = this.anchored(content);
    const rect = anchor?.node.getBoundingClientRect();
    const at = rect ? (rect.top - box.top) / scale : 0;
    let still = scrolled;
    if (anchor && rect) {
      const tall = rect.height / scale;
      if (!anchor.asked?.fromTop && !returning) {
        if (turned) {
          if (anchor.asked) anchor.offset *= height / this.height;
          else if (anchor.nearer?.node.isConnected) {
            // Folds are as far apart on a screen half as tall. With the message above five of them brought nearer to the line,
            // the one being looked at was gone from there.
            const { node, below, height: was } = anchor.nearer;
            const now = node.getBoundingClientRect();
            anchor.offset = reshaped(anchor.offset + below / scale, was / scale, now.height / scale, this.height, height) - (now.top - rect.top) / scale;
            // Where that leaves the message is right, above the screen too.
            anchor.height = tall;
          } else anchor.offset = reshaped(anchor.offset, anchor.height, tall, this.height, height);
          anchor.goal = anchor.offset;
        } else if (!this.held) {
          // The keyboard, or a composer growing: chat apps move the conversation with it, once it has covered what blank room
          // there is. Not under a finger, though. The drag that puts the keyboard away had the text jump 320 px beneath it.
          // At the live edge the editor's padding is part of the keyboard, not of the reply. Steer and Queue growing
          // used to hide the last lines until the spring caught up. Their going away looked like a thought folding.
          const room = this.following ? taller - reserved : taller;
          const blank = Math.max(0, -this.left);
          const lift = room < 0 ? Math.min(0, room + blank) : blank > 1 ? 0 : room;
          anchor.offset += lift;
          anchor.goal += lift;
        }
      }
      // A long block that is now so short that it would be above the screen, or a picture drawn afresh that has yet to load. Its
      // end is what is left of what they read. It stays where it was if they could see it, and so does the text after it.
      const ended = anchor.offset + anchor.height;
      still = scrolled + at - anchor.offset;
      if (ended > 0 && anchor.offset + tall <= 0) {
        if (this.following && this.working && !this.held) {
          // A screenful of thinking folded to one line as the next thought arrived. Putting that line at the old end
          // pushed the new thought 417 px below the screen, then sent us gliding after it. Let it fill the room first.
          // If even its last line would be gone, bring that much back to the reading line, clear of the composer.
          still = Math.min(still, end - Math.min(height, height * READING_LINE + padding));
        } else {
          anchor.goal = anchor.offset = (ended <= height ? ended : height * READING_LINE) - tall;
          still = scrolled + at - anchor.offset;
        }
        meant = true;
      }
      // Near the top of what is loaded there may be too little above it to bring it down to where it was. An older page is on
      // its way.
      if (returning && this.back) this.back.there = still > -1;
      if (still < this.highest) {
        // Too near the top for that much. What is missing is not made up for later: a tapped fold went on sinking.
        anchor.offset += still - this.highest;
        anchor.goal += still - this.highest;
        still = this.highest;
      }
      // How far the text had been pushed before it was put back.
      const pushed = taller === 0 && !turned ? Math.abs(still - scrolled) : 0;
      if (pushed >= 24) track("scroll.fix", { px: Math.round(still - scrolled) });
      else if (pushed >= 0.5) tally("scroll.fix");
      if (anchor.asked?.opens && !this.finger) {
        anchor.asked.opens = false;
        // Where it will be, not where it is: something above may have pushed it away in this very frame.
        anchor.goal -= hiddenByFold(anchor.node, anchor.offset, height);
      }
    }

    // A downward scroll can reach the new end between the editor growing and the tabs hiding. It was the end,
    // not 55px of empty space to hold open while the agent worked.
    if (this.following && !this.held && by > 0 && (taller !== 0 || reserved !== 0)) {
      still = Math.min(still, Math.max(this.highest, end - height));
    }

    if (by > 0 && !rounded && this.drift >= 1 && !turned && !this.following && end - height - still <= RELOCK_PX) {
      this.rejoin("scroll");
      this.resting = true;
      this.left = end - height - still;
    }

    // At rest where the reader had asked for it, it is as still as any other.
    if (anchor?.asked && Math.abs(anchor.offset - anchor.goal) >= 1) meant = true;
    const target = this.destination(still, end, height, now);
    const distance = target - still;
    const next = first || turned || !this.glides(distance, now) ? target : this.due ? still + this.step(distance, height) : still;
    const arrived = Math.abs(target - next) < 0.5;
    this.due = false;
    const moves = Math.abs(next - scrolled) >= 0.5;
    const bottom = (moves ? next : scrolled) + box.height / scale;
    // To the bottom of the view, and no lower than it was unless the view goes there now. A phone's position is a fraction of a
    // pixel, and the area it was in used to be rounded up from that: a fling into the end moved the view by the difference,
    // which made more, and the message a reader had just sent crept up by 40 px a second.
    this.reach(Math.max(end, moves ? bottom : Math.min(this.reached + this.carried, bottom + 1)));
    if (moves) el.scrollTop = next;

    if (anchor && rect) {
      anchor.offset = at - (next - scrolled);
      anchor.height = rect.height / scale;
      if (arrived && !this.held) anchor.goal = anchor.offset;
    }
    const changed = this.relook || end !== this.end || !this.anchor;
    this.relook = false;
    this.top = this.known = el.scrollTop;
    this.carried = 0;
    this.width = width;
    this.height = height;
    this.padding = padding;
    this.end = end;
    this.left = end - height - this.top;
    this.look(content, box.top + height * READING_LINE * scale, changed);
    if (ANCHORS) {
      const at = (node: Element) => ({ node, at: offsetOf(node, el) + this.top });
      const under = this.anchor && rowOf(this.anchor.node, content).nextElementSibling;
      this.spot = this.anchor && at(this.anchor.node);
      this.below = under && offsetOf(under, el) < height ? at(under) : null;
      this.keep(this.anchor?.node ?? null, this.below?.node ?? null);
    }
    if (!arrived) {
      this.nextFrame();
    } else {
      this.velocity = 0;
      if (!this.held) {
        this.travelling = false;
        this.arrive(true);
      }
    }
    this.unseen &&= getComputedStyle(el).opacity === "0";
    this.tell();
    this.settling = false;
    this.sayWhere();
    if (telemetryOn()) this.witness(el, content, by, meant || this.following, scale);
    // A fling that had gone on behind another app came down 4,400 px further up on the way back, among rows that were never
    // drawn. The browser sees where it is now in the next frame, and until then the whole screen was blank. A step of less than
    // half a screen stays within what every browser draws ahead.
    if ((moves || changed || Math.abs(by) * 2 > height) && drawOnScreen(content, this.drawn)) this.settle();
  };

  /** Whether the view is at the place it was to come back to: once that is on the page, and each time it changes. */
  private sayWhere(): void {
    const { back } = this;
    if (!back) return;
    // Said to be there, and then its row went away.
    const there = back.there ?? (back.told ? false : undefined);
    if (there === undefined || there === back.told) return;
    back.told = there;
    back.onFound(there);
  }

  /**
   * For the recording: is the text that was being read in the last frame painted where the reader has scrolled it to? The
   * browser's own layout-shift report cannot say. It counts what was put right before the paint as well, and older pages that
   * landed without moving anything read like 14 jumps in a third of a second. This asks where the text is once nothing more can
   * change in this frame, and lays nothing out for it. It does not go by where `settle` has put the text: that can be the
   * mistake, and a reader thrown to the top of a chat left no trace.
   */
  private witness(el: HTMLElement, content: HTMLElement, by: number, meant: boolean, scale: number): void {
    const { anchor, finger, sight } = this;
    const now = anchor && { node: anchor.node, offset: anchor.offset, bearings: anchor.bearings };
    this.sight = now;
    // Behind the opening curtain nobody sees the chat find its place.
    if (!sight || meant || getComputedStyle(el).opacity === "0") return;
    const found = sight.node.isConnected ? { node: sight.node, below: 0 } : findAgain(sight.bearings, content);
    if (!found) {
      track("scroll.seen", { px: this.height, gone: true, finger });
      return;
    }
    // The browser also lays the page out between frames, to find what a finger has touched. Nobody sees that: unless this is
    // painted, the next layout is still held against what was.
    const waiting = { ...sight, offset: sight.offset - by };
    this.sight = waiting;
    const report = ([seen]: IntersectionObserverEntry[]): void => {
      if (!seen) return;
      observer.disconnect();
      // Taken off the page since `settle`: the next one looks for what is left of it.
      if (!seen.rootBounds || seen.boundingClientRect.height === 0) return;
      this.sight = now;
      const px = (seen.boundingClientRect.top - seen.rootBounds.top) / scale - waiting.offset - found.below;
      // Flung off the screen in one frame. Rows that were drawn on the way to where the reader is now have pushed it about, and
      // nobody saw that.
      const { height } = seen.boundingClientRect;
      const off = (top: number): boolean => top + height / scale <= 0 || top >= this.height;
      if (off(waiting.offset + found.below) && off(waiting.offset + found.below + px)) return;
      if (Math.abs(px) >= 2) track("scroll.seen", { px: Math.round(px), finger });
    };
    const observer = new IntersectionObserver(report, { root: el });
    observer.observe(found.node);
    this.unwatch = () => {
      this.unwatch = null;
      report(observer.takeRecords());
      observer.disconnect();
    };
  }

  /**
   * Has the rows drawn that will be on the screen once the anchor is back where it was, before anything is measured. The browser
   * goes by where they are now. A page that let go of the rows above left the rest far off until the position was put right,
   * and the whole screen was blank for a frame.
   *
   * Then it is asked again where the anchor is. What is in a row that is left out is squeezed into the height that had: a
   * picture had loaded in the row being read, the code over the text gave way, and the text was put back 120 px too low.
   */
  private drawAround(content: HTMLElement, el: HTMLElement, by: number, scale: number): void {
    const anchor = this.anchored(content);
    if (!anchor) return;
    for (;;) {
      const shift = offsetOf(anchor.node, el) - anchor.offset + by;
      if (Math.abs(shift) < 1 || !drawOnScreen(content, this.drawn, shift * scale)) return;
    }
  }

  /** `by` pixels of scrolling, all of it the reader's: a drag, a fling, the wheel, a key, find-in-page. */
  private readerMoved(by: number, rounded: boolean): void {
    if (this.anchor) {
      this.anchor.offset -= by;
      this.anchor.goal -= by;
    }
    this.left -= by;
    if (rounded) return;
    this.drift = Math.sign(by) === Math.sign(this.drift) ? this.drift + by : by;
    // A whole pixel is not yet a move: iOS comes back from beyond the end by way of the pixel after it, and that last step up
    // took a reader who had thrown the page to the end off it again.
    if (Math.abs(this.drift) <= 1) return;
    if (this.back?.there) this.back = null;
    this.setHeading(this.drift < 0 ? "up" : "down");
    if (this.drift < 0 || !this.following) this.leave("scroll");
  }

  /** Where the view should be, given where it would be if it stayed. */
  private destination(still: number, end: number, height: number, now: number): number {
    const { anchor } = this;
    const bottom = Math.max(this.highest, end - height);
    if (Math.abs(end - height - still - this.left) >= 1) this.resting = false;
    if (this.held && anchor) return still;
    const rest = anchor ? Math.max(0, still + anchor.offset - anchor.goal) : still;
    const asked = anchor?.asked;
    if (this.following) {
      if (this.travelling) return bottom;
      if (this.resting) return still;
      // Blank room fills before the view moves on. Closing it would pull the conversation down. What a short chat leaves of the
      // screen is none: kept free while older rows came in above, it passed for text, and the chat was shown half empty.
      // A pixel down is the top too (`highest`).
      // Nor is it opened to be closed again: the thought before folds as the agent begins the next, the end was up to 480 px
      // higher, and what they were reading went down by that and back up with each line of the new one. It grows into the room.
      // Not as the chat opens: a page that is shorter than the saved copy was is no thought that folded. As the app comes back
      // it is one: the thought that was on the screen as it was left.
      const makesRoom = this.working && still > bottom && !this.unseen && now >= this.openingUntil;
      return (this.left < -1 || makesRoom) && this.top >= 2 ? Math.max(bottom, still) : bottom;
    }
    // With nothing left of what was on the screen, not even a finger holds the view past the end.
    if (!anchor || (asked && !asked.room)) return Math.min(rest, Math.max(anchor ? still : 0, bottom));
    return rest;
  }

  private glides(distance: number, now: number): boolean {
    // Behind the curtain there is nobody to see where the view went, and it may lift on the way.
    if (this.unseen || Math.abs(distance) <= 1) return false;
    if (!this.following) {
      if (!this.anchor?.asked?.glide) return false;
    } else if (distance < 0) {
      // What was at the end went away, and the end came to the view. Going after it would show the way back. Blank room that
      // was there already (the keyboard put away under a finger) closes slowly.
      if (!this.travelling || this.left >= -1) return false;
    } else if (!this.travelling && this.velocity === 0 && (this.streaming === false || now < this.openUntil)) {
      return false;
    }
    return !prefersReducedMotion();
  }

  private step(distance: number, height: number): number {
    // The frame's own time. Read from the clock, a frame that ran late made a jump of the next one's step.
    const now = Number(document.timeline.currentTime);
    const frames = this.velocity === 0 ? 1 : Math.min(4, (now - this.steppedAt) / SIXTY_FPS_INTERVAL_MS);
    this.steppedAt = now;
    // Flying past a whole chat is a blur, and costs a phone every row on the way: set off a screen short of the end.
    if (Math.abs(distance) > 2 * height) return distance - Math.sign(distance) * height;
    this.velocity = SPRING.damping * this.velocity + SPRING.stiffness * distance;
    const share = (this.velocity * frames) / distance;
    if (share >= 1) return distance;
    // The browser rounds a write of less than a pixel away, and the view would never arrive.
    return share * Math.abs(distance) < 1 ? Math.sign(distance) : share * distance;
  }

  /**
   * How far down the scroll area goes: to the end of the content, or to the bottom of the view if that is further.
   *
   * It takes an element, because the browser clamps the scroll position by itself, in the middle of a layout. A fold closing
   * below a reader near the end moved everything they were reading, and the scroll event for it looked like their own hand.
   * The floor still stands at the old end while the content shrinks, so nothing moves until `settle` has decided what should.
   */
  private reach(end: number): void {
    if (!this.floor || end === this.reached) return;
    this.reached = end;
    this.floor.style.top = `${end - 1}px`;
  }

  /** The anchor, on an element that is still there, or null when nothing that was on the screen is. */
  private anchored(content: HTMLElement): Anchor | null {
    const { anchor } = this;
    if (!anchor) return null;
    if (!anchor.node.isConnected && !this.refind(content, anchor)) return (this.anchor = null);
    // However far the reader went since the last frame. The Home key goes all the way up, and the page that was waiting for that
    // is there in the same frame: with nothing to measure it by, they were a whole page further back than they had asked.
    return anchor;
  }

  /** The anchor again, after its element was thrown away. False when nothing that was near it is left. */
  private refind(content: HTMLElement, anchor: Anchor): boolean {
    const found = findAgain(anchor.bearings, content);
    if (!found) return false;
    draw(found.node, content, this.drawn);
    anchor.node = found.node;
    // Not what it is now: `settle` has to see that it got shorter.
    anchor.height = found.height;
    anchor.offset += found.below;
    anchor.goal += found.below;
    anchor.bearings = takeBearings(found.node, content);
    anchor.nearer = null;
    return true;
  }

  /**
   * Anchors the view to what is at the reading line now, unless the reader asked for something, or is being brought back to
   * what they were reading. A layout change can put another block there without moving any: a picture above it has loaded, a
   * paragraph got shorter.
   */
  private look(content: HTMLElement, line: number, changed: boolean): void {
    const el = this.scrollRef.current;
    if (!el) return;
    const { anchor } = this;
    if (!anchor?.asked && this.back?.there === undefined) {
      const rect = anchor?.node.getBoundingClientRect();
      const node = changed || !rect || rect.top > line || rect.bottom <= line ? blockAt(content, line) : null;
      if (node && node !== anchor?.node) this.anchorTo(node, offsetOf(node, el), null);
      else if (changed && anchor) anchor.bearings = takeBearings(anchor.node, content);
      if (this.anchor) this.anchor.nearer = nearerThan(this.anchor.node, content, line);
    } else if (changed && anchor) anchor.bearings = takeBearings(anchor.node, content);
  }

  // ---- Reading the reader --------------------------------------------------

  private readonly onWheel = (event: WheelEvent): void => {
    const el = this.scrollRef.current;
    if (!el || event.deltaY === 0 || insideNestedScroller(event.target, el)) return;
    this.openUntil = 0;
    this.coastsUntil = performance.now() + COAST_MS;
    this.setHeading(event.deltaY < 0 ? "up" : "down");
    // The browser may cancel a wheel scroll if the spring writes in the meantime,
    // so an upward wheel frees the view without waiting for the scroll event.
    if (event.deltaY < 0) this.leave("wheel");
  };

  private readonly onTouchStart = (event: TouchEvent): void => {
    const el = this.scrollRef.current;
    const touch = event.touches[0];
    if (!el || !touch || !event.target) return;
    this.openUntil = 0;
    this.finger = true;
    const nested = insideNestedScroller(event.target, el);
    this.drag = event.touches.length === 1 ? { x: touch.clientX, y: touch.clientY, nested, headingY: touch.clientY } : null;
    this.headingFresh = this.drag !== null && !nested;
    // The view is the reader's from here: it stops on its way to what they asked for, follows nothing afterwards, and what
    // they read is what stays where it is.
    if (this.anchor?.asked) this.halt();
    // The rest of a touch goes to the element it started on, wherever that is by then. A row redrawn under the finger is no
    // longer in the scroller, so listening there missed the finger lifting, and the view held still until the next touch.
    this.touches ??= new AbortController();
    const options = { signal: this.touches.signal, passive: true };
    event.target.addEventListener("touchmove", this.onTouchMove as EventListener, options);
    event.target.addEventListener("touchend", this.onTouchEnd as EventListener, options);
    event.target.addEventListener("touchcancel", this.onTouchEnd as EventListener, options);
    this.arm();
  };

  private readonly onTouchMove = (event: TouchEvent): void => {
    const { drag } = this;
    const touch = event.touches[0];
    if (!drag || drag.nested || !touch) return;
    const down = touch.clientY - drag.y;
    if (Math.abs(down) <= Math.abs(touch.clientX - drag.x)) return;
    // Every step of the drag, not only its first: a reader who drags up, then
    // back down in the same touch, is heading down.
    const step = touch.clientY - drag.headingY;
    if (Math.abs(step) >= HEADING_STEP_PX) {
      drag.headingY = touch.clientY;
      this.setHeading(step > 0 ? "up" : "down");
    }
    // A finger moving DOWN scrolls the content UP: the reader is leaving the end. A chat too short to scroll has no scroll
    // event to say so, and the older page they are asking for would be answered by staying at the end.
    if (this.following && down >= DRAG_ESCAPE_PX) this.leave("drag");
  };

  private readonly onTouchEnd = (event: TouchEvent): void => {
    // Not until every finger is off the screen: with a thumb resting on the composer nothing here heard it lift, and the reply
    // went on out of sight below.
    if (!Array.from(event.touches).some(({ target }) => this.scrollRef.current?.contains(target as Node))) this.lift();
  };

  private lift(): void {
    this.touches?.abort();
    this.touches = null;
    this.drag = null;
    if (!this.finger) return;
    this.finger = false;
    this.coastsUntil = performance.now() + COAST_MS;
    // What arrived under the finger is caught up with at a readable pace. Not before the next frame: the browser is still
    // working out which row the finger tapped.
    this.travelling = this.following && !this.resting;
    this.nextFrame();
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    const el = this.scrollRef.current;
    const direction = keyDirection(event);
    if (!el || direction === null || event.defaultPrevented || inEditable(event.target)) return;
    const target = event.target;
    const inside = target instanceof Node && el.contains(target);
    // Focus elsewhere (a sheet, the header) is not scrolling this transcript.
    if (!inside && target !== document.body && target !== document.documentElement) return;
    if (inside && insideNestedScroller(target, el)) return;
    this.openUntil = 0;
    this.coastsUntil = performance.now() + COAST_MS;
    this.setHeading(direction);
    if (direction === "up") this.leave("key");
  };

  private readonly onMouseDown = (): void => {
    this.mouseDown = true;
  };

  private readonly onMouseUp = (): void => {
    this.mouseDown = false;
  };

  /** Text being selected, with a mouse or a long press, must not run away from the hand doing it. */
  private readonly onSelectionChange = (): void => {
    const el = this.scrollRef.current;
    if (el && this.following && (this.mouseDown || this.finger) && selectionWithin(el)) this.leave("selection");
  };

  private readonly onVisibilityChange = (): void => {
    if (document.hidden) {
      // A phone put away with a finger on the glass may never report it lifting.
      this.lift();
    } else {
      // What was written meanwhile is there when the reader is back. It does not fly past.
      this.openUntil = performance.now() + OPEN_SETTLE_MS;
      this.travelling = false;
    }
  };

  // ---- Attaching to the DOM ------------------------------------------------

  readonly attachScroller = (el: HTMLElement | null): void => {
    this.scrollRef.current = el;
    this.attach();
  };

  readonly attachContent = (el: HTMLElement | null): void => {
    this.content = el;
    this.attach();
  };

  readonly attachFloor = (el: HTMLElement | null): void => {
    this.floor = el;
    this.reached = 0;
  };

  private attach(): void {
    this.detach();
    const el = this.scrollRef.current;
    const { content } = this;
    if (!el || !content) return;
    this.top = this.known = el.scrollTop;
    this.carried = 0;
    content.setAttribute(KEPT, "");
    this.listeners = new AbortController();
    const { signal } = this.listeners;
    const passive = { passive: true, signal };
    const capturing = { passive: true, capture: true, signal };
    listen(el, "scroll", this.onScroll, passive);
    listen(el, "wheel", this.onWheel, passive);
    listen(el, "touchstart", this.onTouchStart, capturing);
    listen(document, "keydown", this.onKeyDown, passive);
    listen(document, "selectionchange", this.onSelectionChange, passive);
    listen(document, "mousedown", this.onMouseDown, capturing);
    listen(document, "mouseup", this.onMouseUp, capturing);
    listen(document, "click", this.onMouseUp, capturing);
    listen(document, "visibilitychange", this.onVisibilityChange, passive);
    this.observer = new ResizeObserver(this.settle);
    this.observer.observe(el);
    this.observer.observe(content, { box: "border-box" });
    this.mutations = new MutationObserver(this.onChange);
    this.mutations.observe(content, { childList: true, characterData: true, subtree: true });
  }

  /** This runs before the frame is laid out, so what is drawn here is part of it. */
  private readonly onChange = (records: MutationRecord[]): void => {
    // Rows came, went or were drawn afresh.
    if (records.some((record) => record.type === "childList")) {
      this.relook = true;
      this.goBack();
      if (this.content && this.anchor && !this.anchor.node.isConnected) this.refind(this.content, this.anchor);
      this.steady(records);
    }
    // Text on its own as well: a reply getting a line longer in the frame in which something above it got a line shorter
    // leaves the content the size it was, and the observer has nothing to report.
    this.arm();
  };

  /** Rows have come in or were drawn afresh: has the coming layout move as little as it can. */
  private steady(records: readonly MutationRecord[]): void {
    const el = this.scrollRef.current;
    const { content, anchor, spot, below } = this;
    if (!ANCHORS || !el || !content) return;
    // A job marker can outlive every message of a saved page. Chromium still holds on to it even when `refind` has
    // nothing to offer. Without its old position, `listenTo` took that scroll for a swipe away from the newest reply.
    if (spot && !spot.node.isConnected && below?.node.isConnected) this.spot = below;
    if (!anchor?.node.isConnected) return;
    const landed = new Set<Node>();
    for (const { target, addedNodes } of records) if (target === content) for (const node of addedNodes) landed.add(node);
    if (landed.size > 0) drawLanded(rowOf(anchor.node, content), landed, content, this.drawn, 2 * this.height);
  }

  private detach(): void {
    this.listeners?.abort();
    this.listeners = null;
    this.touches?.abort();
    this.touches = null;
    this.observer?.disconnect();
    this.observer = null;
    this.mutations?.disconnect();
    this.mutations = null;
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
    this.unwatch?.();
    this.sight = null;
    this.halt();
    this.keep(null);
    this.anchor = null;
    this.spot = null;
    this.below = null;
    this.back = null;
    this.relook = false;
    this.finger = false;
    this.drag = null;
    this.mouseDown = false;
    this.width = 0;
    this.height = 0;
    this.end = 0;
    this.left = 0;
    this.populated = false;
    this.unseen = true;
    this.openUntil = 0;
  }
}

const EngineContext = createContext<ViewportEngine | null>(null);
const ViewportContext = createContext<TranscriptViewport | null>(null);

export type TranscriptViewportRootProps = ComponentProps<"div"> & {
  /** Whether a live assistant turn is currently streaming tokens (`false` pins non-streaming layout shifts in 0 frames). */
  streaming?: boolean;
  /** An agent is at work in this chat. What gets shorter meanwhile leaves its room to what comes next. */
  working?: boolean;
  /** Whether older messages are still to come in above the first one. */
  earlier?: boolean;
};

/** The transcript's root: owns the viewport and provides it to everything inside. */
export function TranscriptViewportRoot({ children, onClickCapture, onKeyDown, onTouchStartCapture, streaming, working = false, earlier = false, ...props }: TranscriptViewportRootProps) {
  const [engine] = useState(() => new ViewportEngine());
  engine.streaming = streaming;
  engine.working = working;
  engine.earlier = earlier;
  const snapshot = useSyncExternalStore(engine.subscribe, engine.getSnapshot, engine.getSnapshot);
  const viewport = useMemo<TranscriptViewport>(
    () => ({
      scrollRef: engine.scrollRef,
      following: snapshot.following,
      nearBottom: snapshot.nearBottom,
      isFollowing: engine.isFollowing,
      isReading: engine.isReading,
      readingPlace: engine.readingPlace,
      resume: engine.resume,
      heading: engine.heading,
      onHeading: engine.onHeading,
      distanceFromBottom: engine.distanceFromBottom,
      release: engine.release,
      follow: engine.follow,
      hold: engine.hold,
    }),
    [engine, snapshot],
  );
  return (
    <EngineContext value={engine}>
      <ViewportContext value={viewport}>
        <div
          {...props}
          onTouchStartCapture={(event) => {
            onTouchStartCapture?.(event);
            engine.press(event);
          }}
          onClickCapture={(event) => {
            if (engine.redirectTap(event)) return;
            onClickCapture?.(event);
            engine.holdToggledRow(event.target);
          }}
          onKeyDown={(event) => {
            // Both switches handle arrow keys without a click. Only take a key they consumed.
            if (event.defaultPrevented && event.key.startsWith("Arrow")) engine.holdToggledRow(event.target, true);
            onKeyDown?.(event);
          }}
        >
          {children}
        </div>
      </ViewportContext>
    </EngineContext>
  );
}

export type TranscriptViewportContentProps = Omit<ComponentProps<"div">, "ref"> & {
  /** Classes for the scroller element, which wraps the content element. */
  scrollClassName?: string;
};

const SCROLLER_STYLE = {
  position: "relative",
  height: "100%",
  width: "100%",
  overflowX: "hidden",
  overflowY: "auto",
  scrollbarGutter: "stable both-edges",
  scrollBehavior: "auto",
} as const;

/**
 * Out of the flow, so moving it lays out nothing and does not resize the content the viewport observes.
 *
 * No transition: the rule for reduced motion gives everything one of 0.01 ms, and with that it was where it had been until the
 * next frame. A step of a live reply that got 4 px shorter in between had the browser clamp the position, which passed for the
 * reader's own hand, and the view no longer followed: the answer came in below the screen.
 */
const FLOOR_STYLE = { position: "absolute", top: 0, left: 0, width: 1, height: 1, visibility: "hidden", pointerEvents: "none", overflowAnchor: "none", transition: "none" } as const;

/** Root div, scroller div (`scrollClassName`), content div (the props): the same three elements as use-stick-to-bottom, and the floor (`reach`). */
export function TranscriptViewportContent({ children, scrollClassName, ...props }: TranscriptViewportContentProps) {
  const engine = useContext(EngineContext);
  if (!engine) throw new Error("TranscriptViewportContent must be used within a TranscriptViewportRoot");
  return (
    <div ref={engine.attachScroller} style={SCROLLER_STYLE} className={cn(HOLDS_ONLY, scrollClassName)}>
      <div {...props} ref={engine.attachContent}>
        {children}
      </div>
      <div ref={engine.attachFloor} aria-hidden style={FLOOR_STYLE} />
    </div>
  );
}

/** The transcript's viewport, from anywhere inside a TranscriptViewportRoot. */
export function useTranscriptViewport(): TranscriptViewport {
  const viewport = useContext(ViewportContext);
  if (!viewport) throw new Error("useTranscriptViewport must be used within a TranscriptViewportRoot");
  return viewport;
}
