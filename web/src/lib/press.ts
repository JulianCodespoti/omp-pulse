/** What a tap does something to. */
export const CONTROL = "a, button, input, label, summary, [role='button']";
/** A finger that goes further than this is not tapping. */
const TAP_SLOP_PX = 12;
/** How far beside a button a finger can land and still be given it: Chromium looks 16 px to each side of a wide one. */
const REACH = [-16, -8, 0, 8, 16];
/**
 * A tap's click comes within this of the finger lifting. Both carry the time they were made, so a busy page does not stretch
 * it. A later one is a key's, a mouse's or a screen reader's, and has nothing to do with where the finger was.
 */
const CLICK_AFTER_MS = 700;

type TouchStart = { readonly target: EventTarget | null; readonly touches: ArrayLike<{ clientX: number; clientY: number }> };

/**
 * What the finger came down on. A tap is for that, as it is everywhere else on a phone, but the browser clicks what is there
 * when the finger lifts: a step that opened by itself meanwhile had put another one under it, as it could Allow in place of
 * Deny.
 */
export class Press {
  private on: Element | null = null;
  /** What could be pressed within reach of the finger. */
  private beside = new Set<Element | null>();
  private x = 0;
  private y = 0;
  private lifted = Infinity;
  private touch: AbortController | null = null;

  /** Hear a `touchstart`. The rest of the touch goes to the element it started on, also when that has left the page. */
  down({ target, touches }: TouchStart): void {
    this.touch?.abort();
    this.on = null;
    const [first, second] = Array.from(touches);
    if (!first || second || !target) return;
    this.x = first.clientX;
    this.y = first.clientY;
    this.on = document.elementFromPoint(this.x, this.y);
    this.beside = new Set(REACH.flatMap((x) => REACH.map((y) => document.elementFromPoint(this.x + x, this.y + y)?.closest(CONTROL) ?? null)));
    this.lifted = Infinity;
    this.touch = new AbortController();
    const options = { signal: this.touch.signal, passive: true };
    target.addEventListener("touchmove", (event) => {
      const at = (event as TouchEvent).touches[0];
      if (at && Math.hypot(at.clientX - this.x, at.clientY - this.y) > TAP_SLOP_PX) this.on = null;
    }, options);
    target.addEventListener("touchend", (event) => { this.lifted = event.timeStamp; }, options);
    target.addEventListener("touchcancel", () => { this.on = null; }, options);
  }

  /**
   * What the finger came down on, when the click is for something that has come under it since. `null` leaves the click to the
   * browser: it is not this finger's, or nothing has moved. A finger that came down just beside a button gets the button, and
   * only the browser knows which: going by what was exactly under it, such a tap did nothing at all. Nor did one beside Down
   * while the text behind the button was on its way somewhere. A button that was not there yet is not that one, whatever is
   * under the finger: beside "Yes" there is only the sheet, and the next question's "Yes" was given the tap.
   */
  missed({ target, timeStamp }: { readonly target: EventTarget | null; readonly timeStamp: number }): Element | null {
    const { on, beside } = this;
    this.on = null;
    if (!on || timeStamp - this.lifted > CLICK_AFTER_MS) return null;
    const given = target instanceof Element ? target.closest(CONTROL) : null;
    const own = on.closest(CONTROL);
    const known = !given || given === own || beside.has(given);
    if (known && on.isConnected && document.elementFromPoint(this.x, this.y) === on) return null;
    return given && !own && known ? null : on;
  }
}
