// What the transcript's viewport needs of a browser and jsdom does not have: blocks stacked in a scroller, a scroll position that is
// clamped when the area gets shorter, and frames in the browser's order. Heights come from the fixture (`data-h` on an element, or the
// sum of what is in it). Real text, touches and momentum are e2e/browser/verify-reading-position.mjs.

/**
 * Install before mounting. The scroller is the element with the class `chat-scroll`, its first child the content.
 *
 * @param w a createDomFixture window whose bundle set `window.fixture.act`
 * @param pixels the screen's own pixels to one of the page. The scroll position goes by whole ones of those, and sizes the page
 *   can ask for are rounded to its own.
 */
export function layOut(w, { view = 600, pixels = 1 } = {}) {
  const doc = w.document;
  let now = 1000, top = 0, width = 390, scale = 1, moved = false;
  let frames = [], ids = 0;
  const observers = new Set();
  const sights = new Set();
  const others = new WeakMap();

  const scroller = () => doc.querySelector('.chat-scroll');
  const content = () => scroller()?.firstElementChild ?? null;
  /** Whether the browser leaves out what is in an element: `content-visibility: auto` with the height it stands in for as `data-guess`. */
  const leftOut = element => element.dataset?.guess !== undefined && element.style.contentVisibility === 'auto';
  const natural = element => element.dataset?.h !== undefined ? Number(element.dataset.h) : [...element.children].reduce((sum, child) => sum + height(child), 0);
  const height = element => leftOut(element) ? Number(element.dataset.guess) : natural(element);
  const floor = () => Number.parseFloat(content()?.nextElementSibling?.style.top) || 0;
  const area = () => Math.max(view, content() ? height(content()) : 0, floor() + 1);
  /** From the top of the content. What is in an element that is left out is squeezed into the height of that. */
  const place = element => {
    let y = 0;
    for (let at = element; at !== content(); at = at.parentElement) {
      for (let before = at.previousElementSibling; before; before = before.previousElementSibling) y += height(before);
      if (leftOut(at.parentElement)) y *= height(at.parentElement) / natural(at.parentElement);
    }
    return y;
  };
  const rect = element => {
    const box = (y, h) => ({ top: y * scale, bottom: (y + h) * scale, height: h * scale, left: 0, right: width, width, x: 0, y: y * scale });
    if (element === scroller()) return box(0, view);
    if (content()?.contains(element)) return box(place(element) - top, height(element));
    return box(0, 0);
  };
  const snap = value => Math.round(value * pixels) / pixels;
  const clamp = value => Math.max(0, Math.min(snap(value), snap(area() - view)));

  const define = (name, own, set) => {
    const native = Object.getOwnPropertyDescriptor(w.Element.prototype, name) ?? Object.getOwnPropertyDescriptor(w.HTMLElement.prototype, name);
    Object.defineProperty(w.HTMLElement.prototype, name, {
      configurable: true,
      get() { return this === scroller() ? own() : others.get(this)?.[name] ?? native?.get?.call(this) ?? 0 },
      set(value) { if (this === scroller()) set?.(value); else others.set(this, { ...others.get(this), [name]: value }) },
    });
  };
  define('clientHeight', () => Math.round(view));
  define('offsetHeight', () => Math.round(view));
  define('clientWidth', () => width);
  define('scrollHeight', () => Math.round(area()));
  define('scrollTop', () => top, value => { const next = clamp(value); moved ||= next !== top; top = next });
  w.HTMLElement.prototype.getBoundingClientRect = function() { return rect(this) };
  w.Element.prototype.checkVisibility = function() {
    for (let at = this.parentElement; at; at = at.parentElement) if (leftOut(at)) return false;
    return true;
  };
  const style = w.getComputedStyle.bind(w);
  w.getComputedStyle = element => {
    const own = { position: 'static', display: 'block', transform: 'none', translate: 'none', overflowY: 'visible', contentVisibility: 'visible' };
    return new Proxy({}, { get: (_, name) => name in own ? element.style?.[name] || own[name] : style(element)[name] });
  };

  w.performance.now = () => now;
  Object.defineProperty(doc, 'timeline', { configurable: true, value: { get currentTime() { return now } } });
  w.requestAnimationFrame = callback => { frames.push({ id: ++ids, callback }); return ids };
  w.cancelAnimationFrame = id => { frames = frames.filter(frame => frame.id !== id) };
  w.ResizeObserver = class {
    constructor(callback) { this.callback = callback; this.seen = new Map(); observers.add(this) }
    observe(target) { this.seen.set(target, null) }
    unobserve(target) { this.seen.delete(target) }
    disconnect() { this.seen.clear() }
    deliver() {
      const entries = [];
      for (const [target, before] of this.seen) {
        const box = rect(target), size = `${box.width}x${box.height}`;
        if (size !== before) { this.seen.set(target, size); entries.push({ target, contentRect: box }) }
      }
      if (entries.length) this.callback(entries, this);
    }
  };

  /** Its first look, which comes at the end of the frame it was asked in. Tests of paging bring their own. */
  w.IntersectionObserver = class {
    constructor(callback, { root } = {}) { this.callback = callback; this.root = root; this.targets = new Set(); sights.add(this) }
    observe(target) { this.targets.add(target) }
    unobserve(target) { this.targets.delete(target) }
    disconnect() { this.targets.clear() }
    takeRecords() { return [] }
    look() {
      const entries = [...this.targets].map(target => ({ target, boundingClientRect: rect(target), rootBounds: rect(this.root ?? scroller()) }));
      this.targets.clear();
      if (entries.length) this.callback(entries, this);
    }
  };

  const layout = {
    /**
     * One frame: scroll events, animation frames, what React draws because of them, layout, resize observers. What the reader sees
     * is what is true after it, with whatever React was told in an observer drawn as well: too late for this frame's layout.
     */
    async frame(ms = 1000 / 60) {
      await w.fixture.act(async () => {
        now += ms;
        if (moved) { moved = false; scroller().dispatchEvent(new w.Event('scroll')) }
        const due = frames;
        frames = [];
        for (const { callback } of due) callback(now);
      });
      await w.fixture.act(async () => {
        if (top !== clamp(top)) { top = clamp(top); moved = true }
        for (const observer of observers) observer.deliver();
        for (const sight of sights) sight.look();
        sights.clear();
      });
    },
    async frames(ms) { for (let passed = 0; passed < ms; passed += 1000 / 60) await layout.frame() },
    /** Between two frames the browser lays the page out to find what a finger has touched. Nothing is drawn. */
    async hitTest() { await w.fixture.act(async () => { for (const observer of observers) observer.deliver() }) },
    /** The reader's finger, wheel or key moved the page: the browser reports it in the next frame. */
    async scrollTo(value) { scroller().scrollTop = value; await layout.frame() },
    async resize(size) { ({ view = view, width = width } = size); await layout.frame() },
    wait(ms) { now += ms },
    set scale(value) { scale = value },
    get top() { return top },
    /** Below the bottom of the screen, down to the end of the content. */
    get left() { return height(content()) - top - view },
    get scheduled() { return frames.length },
    at: element => rect(element).top / scale,
  };
  return layout;
}

/** A touch event the way the browser sends it: to the element the finger came down on. `others`: fingers on something else. */
export function touch(w, target, type, y = 0, x = 100, others = []) {
  const event = new w.Event(type, { bubbles: true, cancelable: true });
  event.touches = [...type === 'touchend' || type === 'touchcancel' ? [] : [{ clientX: x, clientY: y, target }], ...others.map(target => ({ clientX: 0, clientY: 0, target }))];
  // Where nothing has moved. A test in which something has says what is under the finger by then.
  w.document.elementFromPoint = () => target;
  target.dispatchEvent(event);
}
