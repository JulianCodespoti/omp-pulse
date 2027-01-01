/**
 * Commenting, inside a previewed page: turns a tap into the element it meant,
 * keeps a mark on it while the page scrolls and reloads, and has the page drawn
 * as a picture. Loaded by `boot.ts` once Pulse says anything. Pulse holds the
 * comments; this shows what it is told to, and remembers nothing else
 * (`protocol.ts`).
 */

import type { Area, Point } from "../domain/result-comment";
import { around, elementAt, find, holding, labelOf, selectorOf } from "./describe";
import { Marks } from "./marks";
import type { Draw, Pick, PulseSays } from "./protocol";
import { originOf } from "./source";

const link = document.currentScript!.pulse!;
const { about, say, path } = link;

/** A finger that stays within this is a tap, and one that leaves it a scroll. */
const STILL = 10;
/** Held this long, a finger draws instead of scrolling. */
const HOLD_MS = 320;
/** Smaller than this, a drawn area was a tap with a shaky hand. */
const LEAST = 12;

const marks = new Marks();
let commenting = false;

// ── Choosing ────────────────────────────────────────────────────────────────

/** What was chosen last, for when the element around it is wanted instead. */
let last: { id: number; element: Element; selector: string; at: Point } | null = null;
// Not from 1: Pulse goes by them, and another document of the page counted before this one.
let picks = Date.now();

const areaOf = ({ left, top, width, height }: DOMRect): Area => ({ left, top, width, height });

async function picked(id: number, element: Element, at: Point, drawn?: DOMRect): Promise<void> {
  const selector = selectorOf(element);
  last = { id, element, selector, at };
  const pick: Pick = {
    id,
    path: path(),
    viewport: { width: innerWidth, height: innerHeight },
    scroll: { x: scrollX, y: scrollY },
    box: areaOf(drawn ?? element.getBoundingClientRect()),
    at,
    element: { selector, label: labelOf(element) },
    drawn: Boolean(drawn),
    wider: !drawn && Boolean(around(element)),
  };
  say({ pulse: "picked", pick });
  // A source map may have to be fetched. The person is writing meanwhile.
  const origin = await originOf(element).catch(() => null);
  if (last?.id !== id || last.element !== element || !(origin?.component || origin?.source)) return;
  say({ pulse: "picked", pick: { ...pick, element: { ...pick.element, ...origin } } });
}

function widen(): void {
  // The page may have drawn it anew since.
  const element = last && (last.element.isConnected ? last.element : find(last.selector));
  const wider = element && around(element);
  if (last && wider) void picked(last.id, wider, last.at);
}

function tap(at: Point): void {
  const pin = marks.at(at);
  if (pin !== null) return say({ pulse: "pin", id: pin });
  const element = elementAt(at.x, at.y, marks.host);
  if (element) void picked(++picks, element, at);
}

// ── Fingers ─────────────────────────────────────────────────────────────────

let finger: { id: number; from: Point; drawing: boolean; timer: number } | null = null;

const between = (a: Point, b: Point) => new DOMRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(a.x - b.x), Math.abs(a.y - b.y));

function letGo(): void {
  clearTimeout(finger?.timer);
  finger = null;
}

const on: Record<string, ((event: PointerEvent) => void) | undefined> = {
  pointerdown(event) {
    // A second finger zooms the page.
    if (!event.isPrimary) return letGo();
    const timer = event.pointerType === "mouse" ? 0 : window.setTimeout(() => {
      if (!finger) return;
      finger.drawing = true;
      say({ pulse: "held" });
    }, HOLD_MS);
    finger = { id: event.pointerId, from: { x: event.clientX, y: event.clientY }, drawing: false, timer };
  },
  pointermove(event) {
    if (finger?.id !== event.pointerId) return;
    const box = between(finger.from, { x: event.clientX, y: event.clientY });
    if (Math.hypot(box.width, box.height) <= STILL) return;
    if (!finger.drawing && event.pointerType !== "mouse") return letGo();
    finger.drawing = true;
    marks.draw(areaOf(box));
  },
  pointerup(event) {
    if (finger?.id !== event.pointerId) return;
    const { from } = finger;
    letGo();
    const box = between(from, { x: event.clientX, y: event.clientY });
    if (box.width < LEAST || box.height < LEAST) {
      marks.draw(null);
      return tap(from);
    }
    const centre = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    void picked(++picks, holding(box, marks.host) ?? document.body, centre, box);
  },
  // The browser took the finger, to scroll.
  pointercancel() {
    if (finger?.drawing) marks.draw(null);
    letGo();
  },
};

/** While commenting the page hears nothing of what fingers do. Scrolling and zooming are the browser's. */
function swallow(event: Event): void {
  // What the page does by itself goes on.
  if (!event.isTrusted) return;
  event.stopImmediatePropagation();
  if (event instanceof PointerEvent && on[event.type]) on[event.type]!(event);
  // Focus, links and menus; and, while an area is drawn, the scroll.
  else if (!event.type.startsWith("touch") || (event.type === "touchmove" && finger?.drawing)) event.preventDefault();
  // Enter on a button, and the double tap of a screen reader: a click that no finger made.
  const [target] = event.composedPath();
  if (event.type === "click" && event instanceof MouseEvent && event.detail === 0 && target instanceof Element) {
    const { left, top, width, height } = target.getBoundingClientRect();
    void picked(++picks, target, { x: left + width / 2, y: top + height / 2 });
  }
}

const HEARD = [...Object.keys(on), "touchstart", "touchmove", "touchend",
  "mousedown", "mouseup", "click", "dblclick", "auxclick", "contextmenu", "dragstart", "selectstart"];

const quiet = new CSSStyleSheet();
quiet.replaceSync("*, *::before, *::after { -webkit-touch-callout: none !important; -webkit-user-select: none !important; user-select: none !important; cursor: crosshair !important; } iframe { pointer-events: none !important; }");

function comment(yes: boolean): void {
  if (yes === commenting) return;
  commenting = yes;
  letGo();
  const sheets = document.adoptedStyleSheets.filter((sheet) => sheet !== quiet);
  document.adoptedStyleSheets = yes ? [...sheets, quiet] : sheets;
  for (const name of HEARD) {
    if (yes) addEventListener(name, swallow, { capture: true, passive: false });
    else removeEventListener(name, swallow, { capture: true });
  }
  if (yes) say({ pulse: "commenting" });
}

// ── Pictures ────────────────────────────────────────────────────────────────

/** Fetched once, and again if that failed. */
let drawing: Promise<Draw> | undefined;

function drawer(): Promise<Draw> {
  const { promise, resolve, reject } = Promise.withResolvers<Draw>();
  const script = document.createElement("script");
  script.src = about.agent.replace("agent.js", "draw.js");
  script.onload = () => resolve(script.pulseDraw!);
  script.onerror = reject;
  document.documentElement.append(script);
  return promise.finally(() => script.remove());
}

/** The viewport as it is now, without the marks; undefined if the page cannot be drawn. */
async function draw(): Promise<ImageBitmap | undefined> {
  drawing ??= drawer();
  try {
    return await (await drawing)(marks.host);
  } catch {
    drawing = undefined;
  }
}

/** Resolves when the screen shows what the page says now. */
function shown(): Promise<number> {
  const { promise, resolve } = Promise.withResolvers<number>();
  requestAnimationFrame(() => requestAnimationFrame(resolve));
  return promise;
}

/** Scrolls there, and waits a while for a page that is not as wide or as long yet: what it shows may still be on its way. */
async function reach({ x, y }: Point, width: number): Promise<void> {
  if (document.readyState !== "complete") {
    const { promise, resolve } = Promise.withResolvers<Event>();
    addEventListener("load", resolve, { once: true });
    await promise;
  }
  for (let tries = 0; tries < 60; tries++) {
    scrollTo({ left: x, top: y, behavior: "instant" });
    await shown();
    if (Math.abs(innerWidth - width) < 2 && Math.abs(scrollY - y) < 2) return;
  }
}

// ── Pulse ───────────────────────────────────────────────────────────────────

link.hear = async (message: PulseSays) => {
  switch (message.pulse) {
    case "load":
      if (message.draw) (drawing ??= drawer()).catch(() => { drawing = undefined; });
      return;
    case "show":
      comment(message.comment);
      return marks.show(message.pins, message.active);
    case "widen":
      return widen();
    case "capture": {
      const picture = await draw();
      return say({ pulse: "captured", id: message.id, picture }, picture && [picture]);
    }
    case "veil":
      marks.veil(message.on);
      await shown();
      return say({ pulse: "done", id: message.id });
    case "go": {
      if (!message.there && message.path !== path()) {
        const before = path().replace(/#.*$/, "");
        location.assign(message.path);
        // Another page comes, and is asked again.
        if (message.path.replace(/#.*$/, "") !== before) return;
      }
      await reach(message.scroll, message.width);
      return say({ pulse: "done", id: message.id });
    }
  }
};
for (const message of link.waiting.splice(0)) link.hear(message);
