import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

// The lock decision is pure and tested without layout. The rest runs the real
// TranscriptViewport in jsdom, which has no layout either: geometry is a model
// and the ResizeObserver is driven by hand, so this pins decisions, not browser
// behaviour. Real touch, fling and scroll-anchoring behaviour still needs a
// Chromium pass.
const require = createRequire(resolve(root, 'web/package.json'));
const reactPath = JSON.stringify(require.resolve('react'));
const domPath = JSON.stringify(require.resolve('react-dom/client'));

const code = await bundleDomFixture(`
 import {createElement as h,act} from ${reactPath};
 import {createRoot} from ${domPath};
 import {TranscriptViewportRoot,TranscriptViewportContent,useTranscriptViewport,decideLock} from ${JSON.stringify(resolve(root, 'web/src/components/ai-elements/transcript-viewport.tsx'))};
 let viewport;
 function Probe(){viewport=useTranscriptViewport();return null}
 window.decideLock=decideLock;
 window.fixture={act,viewport:()=>viewport,
  create:()=>createRoot(document.getElementById('root')),
  render:(r,options)=>r.render(h(TranscriptViewportRoot,options,h(TranscriptViewportContent,{scrollClassName:'chat-scroll'},h(Probe)))),
 };
`);

// ---- decideLock ------------------------------------------------------------

const pure = createDomFixture(code);
after(() => pure.close());
const FOLLOWING = { kind: 'following' }, BY_READER = { kind: 'free', by: 'reader' }, BY_PROGRAM = { kind: 'free', by: 'program' };
// Strings, not the returned objects: they come from another realm.
function decide(mode, event, distance) {
  const next = pure.window.decideLock(mode, typeof event === 'string' ? { kind: event } : event, distance);
  return next.kind === 'following' ? 'following' : `free by ${next.by}`;
}

test('a reader scrolling down follows again within 24 px of the end, not beyond', () => {
  for (const mode of [BY_READER, BY_PROGRAM]) {
    const stays = `free by ${mode.by}`;
    assert.equal(decide(mode, 'reader-down', 0), 'following');
    assert.equal(decide(mode, 'reader-down', 24), 'following', '24 px is inside');
    assert.equal(decide(mode, 'reader-down', 24.5), stays, 'just past 24 px stays free');
    assert.equal(decide(mode, 'reader-down', 70), stays, '"near the end" is a UI notion, not a lock rule');
    assert.equal(decide(mode, 'reader-down', 5000), stays);
  }
  assert.equal(decide(FOLLOWING, 'reader-down', 5000), 'following', 'nothing to undo');
});

test('a content shrink undoes a reader release but never a program release', () => {
  assert.equal(decide(BY_PROGRAM, 'shrink', 0), 'free by program');
  assert.equal(decide(BY_PROGRAM, 'shrink', 2), 'free by program');
  assert.equal(decide(BY_READER, 'shrink', 0), 'following');
  assert.equal(decide(BY_READER, 'shrink', 2), 'following');
  assert.equal(decide(BY_READER, 'shrink', 2.5), 'free by reader', 'the shrink has to leave the view at the end');
  assert.equal(decide(FOLLOWING, 'shrink', 900), 'following');
  // Only the reader returning to the end, or follow(), undoes a program release.
  assert.equal(decide(BY_PROGRAM, 'reader-down', 10), 'following');
  assert.equal(decide(BY_PROGRAM, 'follow', 5000), 'following');
});

test('upward input always releases, wherever the view is', () => {
  for (const distance of [0, 1, 10, 24, 70, 5000]) {
    assert.equal(decide(FOLLOWING, 'reader-up', distance), 'free by reader', `at ${distance}`);
    assert.notEqual(decide(BY_READER, 'reader-up', distance), 'following', `at ${distance}`);
    assert.notEqual(decide(BY_PROGRAM, 'reader-up', distance), 'following', `at ${distance}`);
  }
  assert.equal(decide(BY_PROGRAM, 'reader-up', 0), 'free by program', 'a view the program freed keeps its owner');
});

test('a program release outranks a reader release and is never downgraded by one', () => {
  assert.equal(decide(FOLLOWING, { kind: 'release', by: 'program' }, 0), 'free by program');
  assert.equal(decide(BY_READER, { kind: 'release', by: 'program' }, 0), 'free by program');
  assert.equal(decide(BY_PROGRAM, { kind: 'release', by: 'reader' }, 0), 'free by program');
  assert.equal(decide(FOLLOWING, { kind: 'release', by: 'reader' }, 0), 'free by reader');
  assert.equal(decide(BY_READER, 'follow', 5000), 'following');
});

// ---- The viewport in jsdom -------------------------------------------------

// A ResizeObserver the test fires by hand.
function observers(w) {
  const all = [];
  w.ResizeObserver = class { constructor(callback) { this.callback = callback; this.targets = []; all.push(this) } observe(target) { this.targets.push(target) } unobserve() { } disconnect() { this.targets = [] } };
  return { fire(target, height) { for (const o of all) if (o.targets.includes(target)) o.callback([{ target, borderBoxSize: [{ blockSize: height }] }]) } };
}

// What is still scheduled, so an unmount can be shown to leave nothing behind.
// Timers with no delay are React's own scheduling stub and are not counted.
function track(w) {
  const frames = new Set(), timers = new Set(), listeners = [];
  const raf = w.requestAnimationFrame.bind(w), caf = w.cancelAnimationFrame.bind(w), st = w.setTimeout.bind(w), ct = w.clearTimeout.bind(w);
  w.requestAnimationFrame = callback => { const id = raf(time => { frames.delete(id); callback(time) }); frames.add(id); return id };
  w.cancelAnimationFrame = id => { frames.delete(id); caf(id) };
  w.setTimeout = (callback, ms, ...args) => { const id = st(() => { timers.delete(id); callback(...args) }, ms); if (ms > 0) timers.add(id); return id };
  w.clearTimeout = id => { timers.delete(id); ct(id) };
  const proto = w.EventTarget.prototype, add = proto.addEventListener, remove = proto.removeEventListener;
  const capture = options => typeof options === 'object' && options !== null ? Boolean(options.capture) : Boolean(options);
  proto.addEventListener = function(type, listener, options) { listeners.push({ target: this, type, listener, capture: capture(options) }); return add.call(this, type, listener, options) };
  proto.removeEventListener = function(type, listener, options) {
    const at = listeners.findIndex(e => e.target === this && e.type === type && e.listener === listener && e.capture === capture(options));
    if (at >= 0) listeners.splice(at, 1);
    return remove.call(this, type, listener, options);
  };
  return { frames, timers, listeners };
}

async function open(t, { options, scrollTop = 0, scrollHeight = 2000, clientHeight = 600 } = {}) {
  const dom = createDomFixture(code), w = dom.window, { act } = w.fixture;
  const ro = observers(w);
  const r = w.fixture.create();
  const pending = track(w);
  await act(async () => w.fixture.render(r, options));
  const scroller = w.document.querySelector('.chat-scroll'), content = scroller.firstElementChild;
  const geometry = { scrollHeight, clientHeight };
  Object.defineProperties(scroller, { scrollHeight: { get: () => geometry.scrollHeight }, clientHeight: { get: () => geometry.clientHeight } });
  scroller.scrollTo = () => { };
  scroller.scrollTop = scrollTop;
  let mounted = true;
  const unmount = async () => { if (mounted) { mounted = false; await act(async () => r.unmount()) } };
  t.after(async () => { try { await unmount(); assert.deepEqual(dom.blocked, []) } finally { dom.close() } });
  const frames = ms => new Promise(done => w.setTimeout(done, ms));
  return {
    w, act, scroller, content, geometry, ro, pending, unmount, frames, viewport: () => w.fixture.viewport(),
    // The reader's scroll event: the browser reports it after the position changed.
    scrollEvent: top => act(async () => { scroller.scrollTop = top; scroller.dispatchEvent(new w.Event('scroll')); await frames(15) })
  };
}

function touch(w, target, type, y, x = 100, touches = type === 'touchend' ? [] : [{ clientX: x, clientY: y }]) {
  const event = new w.Event(type, { bubbles: true, cancelable: true });
  event.touches = touches;
  target.dispatchEvent(event);
}

// A row inside the content whose place follows the scroll position, like a real one.
function stubRow(f) {
  const row = f.w.document.createElement('div');
  f.content.append(row);
  let shift = 0;
  row.getBoundingClientRect = () => ({ top: 300 + shift - f.scroller.scrollTop });
  return { row, layoutGrowsAbove(px) { shift += px; f.geometry.scrollHeight += px } };
}

test('reading places keep entry identity through replacement and include scrollTop zero', async t => {
  const f = await open(t);
  const makeRow = top => {
    const row = f.w.document.createElement('div');
    row.dataset.entryId = 'first:"row"';
    row.getBoundingClientRect = () => ({ top: top - f.scroller.scrollTop, bottom: top + 900 - f.scroller.scrollTop });
    return row;
  };
  const row = makeRow(0);
  f.content.append(row);
  assert.equal(f.viewport().readingPlace(), null, 'new opens follow the tail');
  await f.act(async () => f.viewport().release('program'));
  assert.equal(f.viewport().readingPlace()?.offset, 0);
  await f.scrollEvent(180);
  assert.equal(f.viewport().readingPlace()?.entryId, row.dataset.entryId);
  assert.equal(f.viewport().readingPlace()?.offset, -180, 'a tall row spans the whole view');
  await f.act(async () => {
    row.replaceWith(makeRow(86));
    f.geometry.scrollHeight += 86;
    f.ro.fire(f.content, f.geometry.scrollHeight);
    await f.frames(40);
  });
  assert.equal(f.scroller.scrollTop, 266);
});

test('the drawer scale and a prepended tool page keep the same line in view', async t => {
  const f = await open(t);
  let scale = 1;
  Object.defineProperty(f.scroller, 'offsetHeight', { value: 600 });
  f.scroller.getBoundingClientRect = () => ({ top: 16, height: scale * 600 });
  const makeRun = (first, top) => {
    const row = f.w.document.createElement('div');
    row.dataset.entryId = first;
    row.dataset.readingId = 'read-54-24';
    row.getBoundingClientRect = () => ({ top: 16 + (top - f.scroller.scrollTop) * scale, bottom: 16 + (top + 44 - f.scroller.scrollTop) * scale });
    return row;
  };
  const run = makeRun('read-54-22', 112);
  f.content.append(run);
  await f.act(async () => { f.viewport().release('program'); await f.frames(40); });
  scale = 0.95;
  assert.equal(f.viewport().readingPlace()?.entryId, 'read-54-24');
  assert.equal(f.viewport().readingPlace()?.offset, 112);
  await f.act(async () => {
    run.replaceWith(makeRun('read-54-0', 472));
    f.geometry.scrollHeight += 360;
    f.ro.fire(f.content, f.geometry.scrollHeight);
    await f.frames(50);
  });
  assert.equal(f.scroller.scrollTop, 360);
  scale = 1;
  assert.equal(f.viewport().readingPlace()?.offset, 112);
});

test('a page resolving above the reader does not apply the browser clamp twice', async t => {
  const f = await open(t, { scrollHeight: 3009, clientHeight: 844 });
  const row = f.w.document.createElement('div');
  let y = 1579;
  row.dataset.entryId = 'turn-54';
  row.getBoundingClientRect = () => ({ top: y - f.scroller.scrollTop, bottom: y + 44 - f.scroller.scrollTop });
  f.content.append(row);
  await f.act(async () => f.viewport().release('program'));
  await f.scrollEvent(1467);
  await f.frames(40);
  await f.act(async () => {
    y -= 938;
    f.geometry.scrollHeight -= 938;
    f.scroller.scrollTop = f.geometry.scrollHeight - f.geometry.clientHeight;
    f.ro.fire(f.content, f.geometry.scrollHeight);
    await f.frames(40);
  });
  assert.equal(f.scroller.scrollTop, 529);
  assert.equal(f.viewport().readingPlace()?.offset, 112);
});

function nestedScroller(f) {
  const nested = f.w.document.createElement('div');
  nested.style.overflowY = 'auto';
  Object.defineProperties(nested, { scrollHeight: { value: 500 }, clientHeight: { value: 100 } });
  const leaf = f.w.document.createElement('span');
  nested.append(leaf);
  f.content.append(nested);
  return leaf;
}

test('an upward drag frees the view even though streaming keeps resizing', async t => {
  const f = await open(t, { scrollTop: 1399 });
  // Streaming: the content grows every frame, so scroll events land inside resize windows.
  await f.act(async () => { f.ro.fire(f.content, 2000); f.geometry.scrollHeight = 2100; f.ro.fire(f.content, 2100) });
  assert.equal(f.viewport().isFollowing(), true);
  await f.act(async () => touch(f.w, f.content, 'touchstart', 100));
  await f.act(async () => touch(f.w, f.content, 'touchmove', 105));
  assert.equal(f.viewport().isFollowing(), true, 'tap jitter is not a scroll');
  await f.act(async () => touch(f.w, f.content, 'touchmove', 140));
  assert.equal(f.viewport().isFollowing(), false);
  assert.equal(f.viewport().following, false);
});

test('the reader heading follows their own input, including a drag that turns back, and nothing else', async t => {
  const f = await open(t, { scrollTop: 1000 });
  const seen = [];
  const off = f.viewport().onHeading(h => seen.push(h));
  assert.equal(f.viewport().heading(), null, 'no input yet');
  await f.act(async () => touch(f.w, f.content, 'touchstart', 100));
  await f.act(async () => touch(f.w, f.content, 'touchmove', 104));
  assert.equal(f.viewport().heading(), null, 'tap jitter sets no heading');
  await f.act(async () => touch(f.w, f.content, 'touchmove', 130));
  assert.equal(f.viewport().heading(), 'up', 'a finger moving down reads earlier messages');
  await f.act(async () => touch(f.w, f.content, 'touchmove', 110));
  assert.equal(f.viewport().heading(), 'down', 'the same drag turning back');
  await f.act(async () => touch(f.w, f.content, 'touchend', 110));
  f.scroller.dispatchEvent(new f.w.WheelEvent('wheel', { deltaY: -120, bubbles: true }));
  assert.equal(f.viewport().heading(), 'up');
  f.scroller.dispatchEvent(new f.w.WheelEvent('wheel', { deltaY: 120, bubbles: true }));
  assert.equal(f.viewport().heading(), 'down');
  // Program writes and layout are not the reader.
  f.viewport().scrollTo(10);
  await f.scrollEvent(10);
  await f.act(async () => { f.geometry.scrollHeight = 4000; f.ro.fire(f.content, 4000) });
  assert.equal(f.viewport().heading(), 'down');
  const leaf = nestedScroller(f);
  await f.act(async () => touch(f.w, leaf, 'touchstart', 100));
  await f.act(async () => touch(f.w, leaf, 'touchmove', 160));
  assert.equal(f.viewport().heading(), 'down', 'a nested scroller is not the transcript');
  await f.act(async () => touch(f.w, f.content, 'touchstart', 100));
  await f.act(async () => touch(f.w, f.content, 'touchmove', 120, 200));
  assert.equal(f.viewport().heading(), 'down', 'a sideways swipe sets no heading');
  assert.deepEqual(seen, ['up', 'down', 'up', 'down'], 'listeners hear each change once');
  off();
});

test('each new drag reports its heading once, and a touch scroll without moves still sets it', async t => {
  const f = await open(t, { scrollTop: 1000 });
  const seen = [];
  f.viewport().onHeading(h => seen.push(h));
  for (let i = 0; i < 2; i++) {
    await f.act(async () => touch(f.w, f.content, 'touchstart', 100));
    await f.act(async () => touch(f.w, f.content, 'touchmove', 130));
    await f.act(async () => touch(f.w, f.content, 'touchmove', 160));
    await f.act(async () => touch(f.w, f.content, 'touchend', 160));
  }
  assert.deepEqual(seen, ['up', 'up'], 'a second upward drag is a new request; its later moves are not');
  // The compositor can consume a touch scroll's moves; the scroll itself still counts.
  await f.act(async () => touch(f.w, f.content, 'touchstart', 300));
  await f.scrollEvent(1300);
  assert.equal(f.viewport().heading(), 'down');
  await f.act(async () => touch(f.w, f.content, 'touchend', 300));
  // A fling after the finger lifts is still the reader.
  await f.scrollEvent(900);
  assert.equal(f.viewport().heading(), 'up');
});

test('horizontal drags and drags inside a nested scroller keep following', async t => {
  const f = await open(t, { scrollTop: 1399 });
  const leaf = nestedScroller(f);
  await f.act(async () => touch(f.w, leaf, 'touchstart', 100));
  await f.act(async () => touch(f.w, leaf, 'touchmove', 160));
  assert.equal(f.viewport().isFollowing(), true, 'a nested tool-output scroller is not the transcript');
  await f.act(async () => touch(f.w, f.content, 'touchstart', 100));
  await f.act(async () => touch(f.w, f.content, 'touchmove', 120, 200));
  assert.equal(f.viewport().isFollowing(), true, 'a sideways swipe is not a scroll up');
});

test('an upward wheel frees the view; a downward wheel and a nested scroller do not', async t => {
  const f = await open(t, { scrollTop: 1399 });
  const leaf = nestedScroller(f);
  const wheel = (target, deltaY) => f.act(async () => target.dispatchEvent(new f.w.WheelEvent('wheel', { deltaY, bubbles: true })));
  await wheel(f.content, 50);
  assert.equal(f.viewport().isFollowing(), true);
  await wheel(leaf, -50);
  assert.equal(f.viewport().isFollowing(), true, 'wheeling a nested scroller is not wheeling the transcript');
  await wheel(f.content, -50);
  assert.equal(f.viewport().isFollowing(), false);
});

test('PageUp, ArrowUp, Home and Shift+Space free the view, unless typing or focused elsewhere', async t => {
  const f = await open(t, { scrollTop: 1400 });
  const field = f.w.document.createElement('textarea');
  f.content.append(field);
  const outside = f.w.document.createElement('button');
  f.w.document.body.append(outside);
  const press = (target, key, init = {}) => f.act(async () => target.dispatchEvent(new f.w.KeyboardEvent('keydown', { key, bubbles: true, ...init })));
  await press(field, 'ArrowUp');
  assert.equal(f.viewport().isFollowing(), true, 'typing in a field is not scrolling');
  await press(outside, 'PageUp');
  assert.equal(f.viewport().isFollowing(), true, 'focus outside the transcript is not scrolling it');
  await press(f.w.document.body, 'PageDown');
  await press(f.content, ' ');
  assert.equal(f.viewport().isFollowing(), true, 'downward keys never free the view');
  for (const [key, init] of [['PageUp', {}], ['ArrowUp', {}], ['Home', {}], [' ', { shiftKey: true }]]) {
    await press(f.w.document.body, key, init);
    assert.equal(f.viewport().isFollowing(), false, `${key} frees the view`);
    await f.act(async () => { await f.viewport().follow('instant') });
    assert.equal(f.viewport().isFollowing(), true);
  }
});

test('a scroll event that moved up frees the view; the reader coming back within 24 px follows again', async t => {
  const f = await open(t);
  await f.scrollEvent(1400);
  assert.equal(f.viewport().isFollowing(), true, 'scrolling down at the end changes nothing');
  await f.scrollEvent(1000);
  assert.equal(f.viewport().isFollowing(), false);
  await f.scrollEvent(1375);
  assert.equal(f.viewport().isFollowing(), false, '25 px from the end');
  await f.scrollEvent(1376);
  assert.equal(f.viewport().isFollowing(), true, '24 px from the end');
});

test('a scroll event that moved up inside a resize window is the layout, not the reader', async t => {
  const f = await open(t, { scrollTop: 1400 });
  await f.scrollEvent(1400);
  await f.act(async () => {
    f.ro.fire(f.content, 2000);
    // The content got shorter and the browser clamped scrollTop.
    f.geometry.scrollHeight = 1900;
    f.scroller.scrollTop = 1300;
    f.ro.fire(f.content, 1900);
    f.scroller.dispatchEvent(new f.w.Event('scroll'));
    await f.frames(5);
  });
  assert.equal(f.viewport().isFollowing(), true, 'a clamp is not the reader');
  await f.frames(60);
  await f.scrollEvent(1000);
  assert.equal(f.viewport().isFollowing(), false, 'once the window has closed, up is the reader again');
});

test('a clamp from the scroll area getting shorter with no content resize is not the reader either', async t => {
  const f = await open(t, { scrollTop: 1400 });
  await f.scrollEvent(1400);
  // The send anchor's end marker is taken away: the content observer sees nothing,
  // scrollHeight drops and the browser clamps scrollTop a few pixels up.
  await f.act(async () => {
    f.geometry.scrollHeight = 1980;
    f.scroller.scrollTop = 1380;
    f.scroller.dispatchEvent(new f.w.Event('scroll'));
    await f.frames(15);
  });
  assert.equal(f.viewport().isFollowing(), true, 'a clamp is not the reader');
  await f.scrollEvent(1000);
  assert.equal(f.viewport().isFollowing(), false, 'the next upward scroll is the reader again');
});

test('the blank room under a short reply is not the bottom: no distance to it, and jumping ends at the content', async t => {
  // The send anchor keeps a viewport of room under the sent message, so the scroll
  // area (3000) runs past where the content (2000) ends.
  const f = await open(t, { scrollTop: 1500, scrollHeight: 3000, clientHeight: 600 });
  f.content.getBoundingClientRect = () => ({ top: -f.scroller.scrollTop, bottom: 2000 - f.scroller.scrollTop, height: 2000 });
  assert.equal(f.viewport().distanceFromBottom(), 0, 'the content already ends inside the view');
  f.scroller.scrollTop = 800;
  assert.equal(f.viewport().distanceFromBottom(), 600, 'measured to the content, not to the room');
  await f.act(async () => { await f.viewport().follow('instant') });
  assert.equal(f.scroller.scrollTop, 1400, 'the content ends at the bottom of the view, not in blank room');
});

test('a program scrollTo is not the reader: it neither frees nor re-locks', async t => {
  const f = await open(t, { scrollTop: 1400 });
  await f.scrollEvent(1400);
  await f.act(async () => f.viewport().scrollTo(300));
  await f.scrollEvent(300);
  assert.equal(f.viewport().isFollowing(), true, 'moving up by a program write is not an escape');
  await f.act(async () => f.viewport().release('program'));
  await f.act(async () => f.viewport().scrollTo(1395));
  await f.scrollEvent(1395);
  assert.equal(f.viewport().isFollowing(), false, 'arriving at the end by a program write is not the reader returning');
});

test('a smooth program scroll is ignored for lock decisions until scrollend', async t => {
  const f = await open(t, { scrollTop: 1400 });
  await f.scrollEvent(1400);
  await f.act(async () => f.viewport().scrollTo(300, { smooth: true }));
  await f.scrollEvent(1000);
  assert.equal(f.viewport().isFollowing(), true, 'the animation travels up; that is not the reader');
  await f.act(async () => f.scroller.dispatchEvent(new f.w.Event('scrollend')));
  await f.scrollEvent(900);
  assert.equal(f.viewport().isFollowing(), false, 'after scrollend a move up is the reader again');
});

test('a program release stays through a content shrink; a reader release does not', async t => {
  const f = await open(t);
  const shrinkTo = (height, top) => f.act(async () => { f.geometry.scrollHeight = height; f.scroller.scrollTop = top; f.ro.fire(f.content, height) });
  await f.act(async () => f.ro.fire(f.content, 2000));
  assert.equal(f.scroller.scrollTop, 1400, 'opening went to the end');
  await f.act(async () => f.viewport().release('program'));
  // The browser clamps scrollTop to the new end before the observer reports.
  await shrinkTo(1900, 1300);
  assert.equal(f.viewport().isFollowing(), false, 'a shorter reply must not undo a program release');
  await f.act(async () => { await f.viewport().follow('instant') });
  await f.act(async () => f.viewport().release('reader'));
  assert.equal(f.viewport().isFollowing(), false);
  await shrinkTo(1800, 1200);
  assert.equal(f.viewport().isFollowing(), true, 'the reader left and the end came to them');
});

test('opening writes the end inside the first measurement and follows growth in the same callback until the reader acts', async t => {
  const f = await open(t, { scrollTop: 0 });
  const seen = [];
  await f.act(async () => {
    f.ro.fire(f.content, 2000);
    seen.push(f.scroller.scrollTop);
    f.geometry.scrollHeight = 2600;
    f.ro.fire(f.content, 2600);
    seen.push(f.scroller.scrollTop);
    touch(f.w, f.content, 'touchstart', 100);
    f.geometry.scrollHeight = 3200;
    f.ro.fire(f.content, 3200);
    seen.push(f.scroller.scrollTop);
  });
  assert.deepEqual(seen, [1400, 2000, 2000], 'nothing animates while opening; after the first gesture the spring takes over');
});

test('follow resolves true on arrival and false when the reader takes over', async t => {
  const f = await open(t, { scrollTop: 200 });
  await f.act(async () => f.viewport().release('program'));
  assert.equal(f.viewport().following, false);
  let arrived;
  await f.act(async () => { arrived = await f.viewport().follow('instant') });
  assert.equal(arrived, true);
  assert.equal(f.scroller.scrollTop, 1400);
  assert.equal(f.viewport().following, true);
  await f.act(async () => f.viewport().release('program'));
  f.scroller.scrollTop = 200;
  let interrupted;
  await f.act(async () => { interrupted = f.viewport().follow('smooth'); f.viewport().release('program') });
  assert.equal(await interrupted, false);
});

test('the keyboard opening keeps a following reader on the newest message', async t => {
  const f = await open(t, { scrollTop: 1400 });
  await f.act(async () => f.ro.fire(f.scroller));
  f.geometry.clientHeight = 300;
  await f.act(async () => f.ro.fire(f.scroller));
  assert.equal(f.scroller.scrollTop, 1700, 'pinned to the new end');
});

test('a reader within 48 px of the end before the resize is pinned to it', async t => {
  const f = await open(t, { scrollTop: 1360 });
  await f.act(async () => f.viewport().release('reader'));
  await f.act(async () => f.ro.fire(f.scroller));
  f.geometry.clientHeight = 540;
  await f.act(async () => f.ro.fire(f.scroller));
  assert.equal(f.scroller.scrollTop, 1460);
});

test('a reader scrolled up keeps the bottom edge of what they see when the scroller resizes', async t => {
  const f = await open(t, { scrollTop: 800 });
  await f.act(async () => f.viewport().release('program'));
  await f.act(async () => f.ro.fire(f.scroller));
  f.geometry.clientHeight = 300;
  await f.act(async () => f.ro.fire(f.scroller));
  assert.equal(f.scroller.scrollTop, 1100, 'the bottom edge stays at 1400: 800 + 600 before, 1100 + 300 after');
  f.geometry.clientHeight = 600;
  await f.act(async () => f.ro.fire(f.scroller));
  assert.equal(f.scroller.scrollTop, 800, 'and closing the keyboard puts it back');
});

test('restoring a code-heavy chat keeps its offset across a transient WebView clamp', async t => {
  const f = await open(t, { scrollHeight: 2000, clientHeight: 891 });
  const { row, layoutGrowsAbove } = stubRow(f);
  layoutGrowsAbove(3500);
  await f.act(async () => f.viewport().release('program'));
  const held = f.viewport().hold(row, 345, { restore: true });
  assert.equal(f.scroller.scrollTop, 3455);
  // Estimates above and below the reader shrink, clamping scrollTop. By
  // the next frame the last code block has already grown away from the end.
  layoutGrowsAbove(-733);
  f.geometry.scrollHeight = 4250;
  f.scroller.scrollTop = 3358;
  await f.act(async () => {
    f.ro.fire(f.content, f.geometry.scrollHeight);
    f.geometry.scrollHeight += 100;
    f.ro.fire(f.content, f.geometry.scrollHeight);
    await f.frames(60);
  });
  assert.equal(row.getBoundingClientRect().top, 345, 'a clamp is not a new reading position');
  f.scroller.dispatchEvent(new f.w.Event('pointerdown', { bubbles: true }));
  await held.done;
  await f.scrollEvent(2600);
  assert.equal(f.scroller.scrollTop, 2600, 'the next gesture always takes over');
});

test('a hold adopts a view somebody else moved instead of pulling it back', async t => {
  const f = await open(t, { scrollTop: 200 });
  await f.act(async () => f.viewport().release('reader'));
  const { row } = stubRow(f);
  f.viewport().hold(row, 100, { persistent: true });
  // A fling, or native scroll anchoring, moved the view; the row went with it.
  f.scroller.scrollTop = 260;
  await f.act(async () => { await f.frames(80) });
  assert.equal(f.scroller.scrollTop, 260, 'writing the old offset back is the 964 px yank');
});

test('an easing hold travels to its goal over several frames and then places it exactly; a plain hold goes at once', async t => {
  const plain = await open(t, { scrollTop: 0 });
  await plain.act(async () => plain.viewport().release('reader'));
  const plainRow = stubRow(plain).row;
  plain.viewport().hold(plainRow, 100, { persistent: true });
  assert.equal(plain.scroller.scrollTop, 200, 'the row is 300 from the top and wants 100: 200 in one write');
  const f = await open(t, { scrollTop: 0 });
  await f.act(async () => f.viewport().release('reader'));
  const { row } = stubRow(f);
  f.viewport().hold(row, 100, { persistent: true, ease: true });
  assert.equal(f.scroller.scrollTop, 0, 'it sets off on the next frame, not in this one');
  const seen = [];
  for (let i = 0; i < 4; i++) { await f.act(async () => { await f.frames(20) }); seen.push(f.scroller.scrollTop) }
  assert.ok(seen[0] > 0 && seen[0] < 200, `the first steps are part of the way: ${seen}`);
  assert.ok(seen.every((top, i) => i === 0 || top >= seen[i - 1]), `never backwards: ${seen}`);
  await f.act(async () => { await f.frames(600) });
  assert.ok(Math.abs(f.scroller.scrollTop - 200) <= 1, `then where a plain hold puts it, to the pixel: ${f.scroller.scrollTop}`);
});

test('a finger on the scroller keeps a hold from writing, and what it adopts becomes the goal', async t => {
  const f = await open(t, { scrollTop: 200 });
  await f.act(async () => f.viewport().release('reader'));
  const { row, layoutGrowsAbove } = stubRow(f);
  await f.act(async () => touch(f.w, row, 'touchstart', 100));
  f.viewport().hold(row, 100, { persistent: true });
  layoutGrowsAbove(120);
  await f.act(async () => { await f.frames(60) });
  assert.equal(f.scroller.scrollTop, 200, 'no write against a finger');
  await f.act(async () => touch(f.w, row, 'touchend', 100));
  layoutGrowsAbove(40);
  await f.act(async () => { await f.frames(60) });
  assert.equal(f.scroller.scrollTop, 240, 'only the drift after the finger lifted is corrected');
});

test('one hold at a time: a new hold, cancel() and follow() each end the previous one', async t => {
  const f = await open(t, { scrollTop: 200 });
  await f.act(async () => f.viewport().release('reader'));
  const { row } = stubRow(f);
  const ended = [];
  const watch = (name, hold) => hold.done.then(() => ended.push(name));
  watch('first', f.viewport().hold(row, 100, { persistent: true }));
  const second = f.viewport().hold(row, 100, { persistent: true });
  watch('second', second);
  await f.frames(1);
  assert.deepEqual(ended, ['first']);
  second.cancel();
  watch('third', f.viewport().hold(row, 100, { persistent: true }));
  await f.frames(1);
  assert.deepEqual(ended, ['first', 'second']);
  await f.act(async () => { await f.viewport().follow('instant') });
  await f.frames(1);
  assert.deepEqual(ended, ['first', 'second', 'third']);
});

test('unmounting leaves no frame, timer or listener, and settles what was pending', async t => {
  const f = await open(t, { scrollTop: 200 });
  const { row } = stubRow(f);
  assert.equal(f.pending.listeners.length > 0, true, 'the spy sees the listeners');
  let following, held;
  await f.act(async () => {
    following = f.viewport().follow('smooth');
    f.ro.fire(f.content, 2000);
    f.scroller.scrollTop = 1000;
    f.scroller.dispatchEvent(new f.w.Event('scroll'));
    f.viewport().scrollTo(100, { smooth: true });
    held = f.viewport().hold(row, 100, { persistent: true });
  });
  assert.equal(f.pending.frames.size > 0, true);
  assert.equal(f.pending.timers.size > 0, true);
  await f.unmount();
  assert.equal(f.pending.frames.size, 0, 'no animation frame');
  assert.equal(f.pending.timers.size, 0, 'no timer');
  // Focus-visible tracking from other components listens on the window for the
  // life of the page; the viewport's own targets are the scroller and document.
  const own = f.pending.listeners.filter(e => e.target !== f.w);
  assert.equal(own.length, 0, 'no listener');
  assert.equal(await following, false, 'a follow that never arrived is settled, not left hanging');
  await held.done;
});

test('a persistent hold parks its rAF loop once settled and wakes on resize', async t => {
  const f = await open(t, { scrollTop: 0 });
  await f.act(async () => f.viewport().release('reader'));
  const { row, layoutGrowsAbove } = stubRow(f);
  f.viewport().hold(row, 100, { persistent: true });
  assert.equal(f.scroller.scrollTop, 200);
  await f.act(async () => { await f.frames(250) });
  assert.equal(f.pending.frames.size, 0, 'a settled persistent hold must not spin rAF while idle');
  layoutGrowsAbove(60);
  await f.act(async () => {
    f.ro.fire(f.content, f.geometry.scrollHeight);
    await f.frames(60);
  });
  assert.equal(f.scroller.scrollTop, 260, 'resizing wakes the parked hold and restores the anchor');
  await f.act(async () => { await f.frames(250) });
  assert.equal(f.pending.frames.size, 0, 'and it parks again once layout settles');
});

test('an upward scroll much larger than a tiny shrink still frees the view', async t => {
  const f = await open(t, { scrollTop: 1400 });
  await f.scrollEvent(1400);
  await f.act(async () => {
    f.geometry.scrollHeight = 1998;
    f.scroller.scrollTop = 1100;
    f.scroller.dispatchEvent(new f.w.Event('scroll'));
    await f.frames(15);
  });
  assert.equal(f.viewport().isFollowing(), false, 'a 300 px upward scroll is not explained by a 2 px shrink');
});

test('tapping an inline disclosure trigger opens downward without scrolling when it fits, and gently reveals into view when clipped below the composer', async t => {
  // Case 1: Fits on screen -> scrollTop stays locked (0px scroll).
  const f = await open(t, { scrollTop: 1400 });
  assert.equal(f.viewport().following, true, 'starts following at bottom');
  const box = f.w.document.createElement('div');
  box.dataset.testid = 'turn-work';
  const trigger = f.w.document.createElement('button');
  trigger.setAttribute('aria-expanded', 'false');
  box.appendChild(trigger);
  f.content.appendChild(box);
  trigger.getBoundingClientRect = () => ({ top: 200 - (f.scroller.scrollTop - 1400), bottom: 236 - (f.scroller.scrollTop - 1400), left: 0, right: 200, width: 200, height: 36 });
  box.getBoundingClientRect = () => ({ top: 200 - (f.scroller.scrollTop - 1400), bottom: 340 - (f.scroller.scrollTop - 1400), left: 0, right: 200, width: 200, height: 140 });

  await f.act(async () => {
    trigger.click();
    f.geometry.scrollHeight = 2140;
    f.ro.fire(f.content, 2140);
    await f.frames(60);
  });
  assert.equal(f.viewport().following, false, 'follow released so pinEnd never flings the trigger upward');
  assert.equal(f.scroller.scrollTop, 1400, 'fits cleanly above bottom edge: 0 px scroll');

  // Case 2: Near the bottom (520px down a 600px viewport) expanding 300px downward -> gently glides to reveal while keeping trigger visible.
  const f2 = await open(t, { scrollTop: 1400 });
  const box2 = f2.w.document.createElement('div');
  box2.dataset.testid = 'turn-work';
  const trigger2 = f2.w.document.createElement('button');
  trigger2.setAttribute('aria-expanded', 'false');
  box2.appendChild(trigger2);
  f2.content.appendChild(box2);
  let expanded = false;
  trigger2.addEventListener('click', () => { expanded = true; f2.geometry.scrollHeight = 2300 });
  trigger2.getBoundingClientRect = () => ({ top: 520 - (f2.scroller.scrollTop - 1400), bottom: 556 - (f2.scroller.scrollTop - 1400), left: 0, right: 200, width: 200, height: 36 });
  box2.getBoundingClientRect = () => ({ top: 520 - (f2.scroller.scrollTop - 1400), bottom: (expanded ? 856 : 556) - (f2.scroller.scrollTop - 1400), left: 0, right: 200, width: 200, height: expanded ? 336 : 36 });

  await f2.act(async () => {
    trigger2.click();
    f2.ro.fire(f2.content, 2300);
    await f2.frames(500);
  });
  assert.equal(f2.viewport().following, false);
  assert.ok(f2.scroller.scrollTop > 1400, 'glides smoothly to reveal opened content instead of leaving it hidden off-screen');
  assert.ok(f2.scroller.scrollTop < 1700, 'capped reveal never flings the trigger off the top of the screen');
  const finalTriggerTop = trigger2.getBoundingClientRect().top;
  assert.ok(finalTriggerTop >= 140 && finalTriggerTop < 520, `trigger stays comfortably framed in view (top=${finalTriggerTop})`);
});


test('an active conversation shrinking to fit cannot opt a reader back into follow',async t=>{
  const f=await open(t,{options:{readerOwnsPosition:true,streaming:true}});
  await f.act(async()=>f.ro.fire(f.content,2000));
  await f.act(async()=>f.viewport().release('reader'));
  await f.act(async()=>{f.geometry.scrollHeight=560;f.scroller.scrollTop=0;f.ro.fire(f.content,560)});
  assert.equal(f.viewport().isFollowing(),false);
  await f.act(async()=>{f.geometry.scrollHeight=1800;f.ro.fire(f.content,1800)});
  assert.equal(f.scroller.scrollTop,0);
  await f.act(async()=>{await f.viewport().follow('instant')});
  assert.equal(f.viewport().isFollowing(),true);
});
