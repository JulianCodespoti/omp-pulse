/**
 * What the agent draws over the page: a numbered pin for each comment and an
 * outline around what is being written about. In a shadow root in the top layer,
 * so that the page's styles and dialogs neither reach nor cover it.
 */

import type { Area, Point } from "../domain/result-comment";
import { find } from "./describe";
import type { Pin } from "./protocol";

const LOOK = `
  :host { all: initial; position: absolute; inset: 0 auto auto 0; width: 0; height: 0; margin: 0; border: 0; padding: 0; overflow: visible; background: none; pointer-events: none; z-index: 2147483647; }
  div { position: absolute; top: 0; left: 0; box-sizing: border-box; will-change: transform; }
  [hidden] { display: none; }
  .outline { border: 2px solid #ef4444; border-radius: 6px; box-shadow: 0 0 0 1px #fff, inset 0 0 0 1px #fff; background: rgb(239 68 68 / .06); }
  .outline.drawn { border-style: dashed; }
  .pin b { position: absolute; left: 0; bottom: 0; display: grid; place-items: center; width: 28px; height: 28px; border-radius: 50% 50% 50% 4px; border: 2px solid #fff; box-sizing: border-box; background: #ef4444; color: #fff; font: 600 13px/1 system-ui, sans-serif; font-variant-numeric: tabular-nums; box-shadow: 0 2px 8px rgb(0 0 0 / .35); transform-origin: 0 100%; transition: scale .18s cubic-bezier(.34, 1.56, .64, 1); scale: 1; }
  .pin.active b { scale: 1.2; }
  .pin s { position: absolute; box-sizing: border-box; border: 1.5px dashed #ef4444; border-radius: 6px; box-shadow: 0 0 0 1px rgb(255 255 255 / .7); }
  .pin.active s { display: none; }
  .pin i { width: 8px; height: 8px; border-radius: 50%; background: #fff; }
  @starting-style { .pin b { scale: .3; } }
  @media (prefers-reduced-motion: reduce) { .pin b { transition: none; } }
`;
/** A pin and a little room beside it. */
const WIDTH = 32;
/** How far from a pin's point a finger still means the pin: its picture stands up and to the right of it. */
const REACH = { left: 10, right: 38, up: 40, down: 10 };
/** A page can move an element without an event that tells of it. */
const LOOK_AGAIN_MS = 400;

interface Mark { pin: Pin; node: HTMLElement; at: Point | null }

/** Where in the viewport the thing that a pin is on stands now; null if it is not there. */
function boxOf({ selector, area }: Pin): Area | null {
  if (area) return { ...area, left: area.left - scrollX, top: area.top - scrollY };
  const box = selector ? find(selector)?.getBoundingClientRect() : undefined;
  return box && (box.width || box.height) ? box : null;
}

export class Marks {
  readonly host = document.createElement("pulse-marks");
  #root = this.host.attachShadow({ mode: "closed" });
  #outline = document.createElement("div");
  #marks: Mark[] = [];
  #active: Pin | undefined;
  /** An area that a finger is drawing, in the viewport. */
  #drawing: Area | null = null;
  #frame = 0;
  #timer = 0;

  constructor() {
    const look = new CSSStyleSheet();
    look.replaceSync(LOOK);
    // Not a <style>, which the page's own policy could forbid.
    this.#root.adoptedStyleSheets = [look];
    this.#outline.hidden = true;
    this.#root.append(this.#outline);
    this.host.popover = "manual";
    const again = () => this.#soon();
    addEventListener("scroll", again, { capture: true, passive: true });
    addEventListener("resize", again);
    new MutationObserver((changes) => {
      if (changes.some((change) => change.target !== this.host)) again();
    }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  }

  show(pins: readonly Pin[], active: string | null): void {
    this.#drawing = null;
    this.#active = pins.find((pin) => pin.id === active);
    const before = new Map(this.#marks.map((mark) => [mark.pin.id, mark]));
    this.#marks = pins.map((pin) => {
      const mark = before.get(pin.id) ?? { pin, node: document.createElement("div"), at: null };
      before.delete(pin.id);
      mark.pin = pin;
      mark.node.className = pin.id === active ? "pin active" : "pin";
      const look = document.createElement("div");
      const face = document.createElement("b");
      face.append(pin.number?.toString() ?? document.createElement("i"));
      look.append(face);
      if (pin.area) {
        const drawn = document.createElement("s");
        const { width, height } = pin.area;
        Object.assign(drawn.style, { width: `${width}px`, height: `${height}px`, left: `${-pin.spot.x * width}px`, top: `${-pin.spot.y * height}px` });
        look.append(drawn);
      }
      // The same pin stays, or it would drop in again.
      if (mark.node.innerHTML !== look.innerHTML) mark.node.replaceChildren(...look.childNodes);
      return mark;
    });
    for (const { node } of before.values()) node.remove();
    for (const { node } of this.#marks) if (!node.isConnected) this.#root.append(node);
    if (pins.length) this.#raise();
    clearInterval(this.#timer);
    this.#timer = pins.length ? window.setInterval(() => this.#soon(), LOOK_AGAIN_MS) : 0;
    this.#place();
  }

  /** The area under a finger that is drawing one, or null once it stops. */
  draw(area: Area | null): void {
    if (area && !this.#drawing) this.#raise();
    this.#drawing = area;
    this.#place();
  }

  /** The pin under a finger, the one on top first. */
  at(point: Point): string | null {
    const hit = this.#marks.findLast(({ at }) => at
      && point.x >= at.x - REACH.left && point.x <= at.x + REACH.right
      && point.y >= at.y - REACH.up && point.y <= at.y + REACH.down);
    return hit?.pin.id ?? null;
  }

  veil(on: boolean): void {
    this.host.style.visibility = on ? "hidden" : "";
  }

  /** Over the page, and over a dialog that it has opened since. */
  #raise(): void {
    if (!this.host.isConnected) document.documentElement.append(this.host);
    if (this.host.matches(":popover-open")) this.host.hidePopover();
    this.host.showPopover();
  }

  #soon(): void {
    this.#frame ||= requestAnimationFrame(() => {
      this.#frame = 0;
      this.#place();
    });
  }

  /**
   * Places are in the document and not in the window, so that the browser moves
   * the marks with the page while it scrolls, without waiting for a script.
   */
  #place(): void {
    for (const mark of this.#marks) {
      const box = boxOf(mark.pin);
      const { spot } = mark.pin;
      mark.at = box && { x: box.left + spot.x * box.width, y: box.top + spot.y * box.height };
      mark.node.hidden = !mark.at;
      if (!mark.at) continue;
      // Nothing of a pin is past the edge of the screen: it could not be tapped there, and would make the page wider.
      mark.at.x = Math.max(4, Math.min(mark.at.x, document.documentElement.clientWidth - WIDTH));
      mark.at.y = Math.max(WIDTH - scrollY, mark.at.y);
      mark.node.style.transform = `translate(${mark.at.x + scrollX}px, ${mark.at.y + scrollY}px)`;
    }
    const area = this.#drawing ?? (this.#active ? boxOf(this.#active) : null);
    this.#outline.hidden = !area;
    if (!area) return;
    this.#outline.className = this.#drawing || this.#active?.area ? "outline drawn" : "outline";
    Object.assign(this.#outline.style, {
      width: `${area.width + 6}px`,
      height: `${area.height + 6}px`,
      transform: `translate(${area.left + scrollX - 3}px, ${area.top + scrollY - 3}px)`,
    });
  }
}
