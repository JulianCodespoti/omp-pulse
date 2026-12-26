import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';
import { layOut, touch } from './support/transcript-layout.mjs';

// The real TranscriptViewport over a model of layout. What it does with real text, a real finger and a phone's dropped frames is
// judged frame by frame in e2e/browser/verify-reading-position.mjs.
const require = createRequire(resolve(root, 'web/package.json'));
const reactPath = JSON.stringify(require.resolve('react'));
const domPath = JSON.stringify(require.resolve('react-dom/client'));

const code = await bundleDomFixture(`
 import {createElement as h,act,useState} from ${reactPath};
 import {createRoot} from ${domPath};
 import {TranscriptViewportRoot,TranscriptViewportContent,useTranscriptViewport} from ${JSON.stringify(resolve(root, 'web/src/components/ai-elements/transcript-viewport.tsx'))};
 import {takeRows} from ${JSON.stringify(resolve(root, 'web/src/platform/telemetry.ts'))};
 let viewport,change;
 function Probe(){viewport=useTranscriptViewport();return null}
 // A row is its id and the heights of its paragraphs. The live reply has no id yet.
 // A paragraph given as [height] is a box with a picture in it; [] is the box before the picture has loaded.
 function Row({row}){return h('div',{'data-testid':'chat-message','data-entry-id':row.live?undefined:row.id},row.parts.map((height,i)=>Array.isArray(height)
  ?h('div',{key:i,'data-b':row.id+'.'+i},height.length?h('img',{'data-h':height[0]}):null)
  :h('p',{key:i,'data-b':row.id+'.'+i,'data-h':height})))}
 // What the app shows above the chat to someone who has left its end.
 function Hint(){return h('div',{'data-h':useTranscriptViewport().following?0:230})}
 function Chat({first}){const [state,set]=useState(first);change=set;
  return h(TranscriptViewportRoot,{streaming:state.streaming,working:!!state.working},h(TranscriptViewportContent,{scrollClassName:state.curtain?'chat-scroll curtain':'chat-scroll'},
   state.hint?h(Hint,{key:'hint'}):null,
   state.rows.map(row=>[state.date===row.id?h('div',{key:'date','data-h':40}):null,h('div',{key:row.key??row.id},h(Row,{row}))]),
   state.working?h('div',{key:'working','data-h':30}):null,h(Probe)))}
 window.fixture={act,takeRows,viewport:()=>viewport,change:f=>act(async()=>change(f)),mount:first=>{const r=createRoot(document.getElementById('root'));r.render(h(Chat,{first}));return r}};
`);

const rows = (from, to, parts = [100, 100]) => Array.from({ length: to - from }, (_, i) => ({ id: `e${from + i}`, parts: [...parts] }));

/** Ten messages of two paragraphs each, 2000 px of chat on a 600 px screen, opened at the end. */
async function open(t, { rows: held = rows(0, 10), view, pixels, recording = false, ...state } = {}) {
  // Whether Pulse records how it behaves is read as the module loads.
  const dom = createDomFixture(recording ? `localStorage.setItem('omp-telemetry','1');${code}` : code, { standstill: true }), w = dom.window;
  const listeners = [];
  const add = w.EventTarget.prototype.addEventListener;
  w.EventTarget.prototype.addEventListener = function(type, listener, options) {
    if (this === w.document || this.classList?.contains('chat-scroll')) listeners.push({ type, signal: options?.signal });
    return add.call(this, type, listener, options);
  };
  const layout = layOut(w, { view, pixels });
  w.document.head.innerHTML = '<style>.curtain { opacity: 0 }</style>';
  let mounted;
  await w.fixture.act(async () => { mounted = w.fixture.mount({ rows: held, streaming: false, ...state }) });
  await layout.frame();
  const unmount = async () => { const r = mounted; mounted = null; if (r) await w.fixture.act(async () => r.unmount()) };
  t.after(async () => { try { await unmount(); assert.deepEqual(dom.blocked, []) } finally { dom.close() } });
  const f = {
    w, layout, unmount, listeners, scroller: w.document.querySelector('.chat-scroll'), content: w.document.querySelector('.chat-scroll').firstElementChild,
    viewport: () => w.fixture.viewport(),
    block: id => w.document.querySelector(`[data-b="${id}"]`),
    at: id => layout.at(f.block(id)),
    change: patch => w.fixture.change(state => ({ ...state, ...(typeof patch === 'function' ? patch(state) : patch) })),
    /** A paragraph changes height with nothing in the page changing: a picture loads, a font arrives. */
    grow: (id, by) => { const block = f.block(id); block.dataset.h = Number(block.dataset.h) + by },
    /** The browser leaves a message out from now on, with `guess` for its height. */
    leaveOut: (id, guess) => { const row = f.block(`${id}.0`).parentElement; row.dataset.guess = guess; row.style.contentVisibility = 'auto' },
    touch: (type, y, x) => w.fixture.act(async () => touch(w, f.content, type, y, x)),
    act: run => w.fixture.act(run),
  };
  // Past the first moments, in which nothing animates.
  layout.wait(2000);
  return f;
}

// ---- Following -------------------------------------------------------------

test('a chat opens at its newest message, and stays there while its first rows still change height', async t => {
  const f = await open(t);
  assert.equal(f.layout.top, 1400);
  f.grow('e9.1', 300);
  await f.layout.frame();
  assert.equal(f.layout.left, 0, 'a late picture does not send the view gliding');
});

test('a chat whose reply is being written is at its end in every frame behind the curtain, which can lift in any', async t => {
  const f = await open(t, { curtain: true, streaming: true });
  await f.change({ rows: rows(0, 15) });
  await f.layout.frame();
  assert.equal(f.layout.left, 0);
});

test('rows that arrive long after the chat opened are at the end in the frame they arrive in', async t => {
  const f = await open(t, { rows: [] });
  f.layout.wait(900);
  await f.change({ rows: rows(0, 18) });
  await f.layout.frame();
  assert.equal(f.layout.top, 3000);
});

test('an older page arriving above a follower leaves the end in view, streaming or not', async t => {
  for (const streaming of [false, true]) {
    const f = await open(t, { streaming });
    await f.change(state => ({ rows: [...rows(-14, 0), ...state.rows] }));
    await f.layout.frame();
    assert.equal(f.layout.left, 0);
  }
});

test('a reply being written slides into sight and ends at the end, without going back', async t => {
  const f = await open(t, { streaming: true });
  const tops = [];
  f.grow('e9.1', 200);
  for (let i = 0; i < 40; i++) { await f.layout.frame(); tops.push(f.layout.top) }
  assert.ok(tops[2] > 1400 && tops[2] < 1600, `it is seen going there: ${tops.slice(0, 5)}`);
  assert.ok(tops.every((top, i) => i === 0 || top >= tops[i - 1]), 'never backwards');
  assert.equal(f.layout.left, 0);
});

test('a picture loading above the line in a reply being written does not push the text down first', async t => {
  const f = await open(t, { streaming: true });
  const before = f.at('e8.1');
  f.grow('e7.0', 150);
  await f.layout.frame();
  assert.equal(f.at('e8.1'), before);
});

test('what was at the end going away brings the end to the view at once', async t => {
  const f = await open(t);
  await f.change(state => ({ rows: state.rows.slice(0, 8) }));
  await f.layout.frame();
  assert.equal(f.layout.top, 1000);
  assert.equal(f.viewport().isFollowing(), true, 'a shorter chat is not the reader leaving');
});

test('while following, space taken by Steer and Queue is not new text or a folding thought', async t => {
  const f = await open(t, { working: true, streaming: true });
  // Model the floating editor's clearance in the fixture's stacked heights.
  const reserve = px => {
    f.content.style.paddingBottom = `${px}px`;
    f.block('e9.1').dataset.h = String(100 + px);
  };
  reserve(96);
  await f.layout.resize({ view: 655 }); // Tabs disappear in the same frame.
  assert.equal(f.layout.left, 0, 'the editor never covers the reply');
  reserve(0);
  await f.layout.frame();
  assert.equal(f.layout.left, 0, 'no hole after blur');
  await f.layout.resize({ view: 600 });
  assert.equal(f.layout.left, 0);
});

test('reaching the end just before the tabs go does not keep a tab bar of blank room', async t => {
  const f = await open(t, { working: true, streaming: true });
  f.content.style.paddingBottom = '96px';
  f.grow('e9.1', 96);
  f.scroller.scrollTop = f.scroller.scrollHeight;
  await f.layout.resize({ view: 655 });
  assert.equal(f.layout.left, 0);
  assert.ok(f.viewport().isFollowing());
});

test('the editor takes up the space left by a folded step before it moves the live text', async t => {
  const f = await open(t, { working: true, streaming: true });
  const top = f.layout.top;
  f.grow('e9.1', -56);
  await f.layout.frame();
  f.content.style.paddingBottom = '48px';
  f.grow('e9.1', 48);
  await f.layout.frame();
  assert.equal(f.layout.top, top);
  f.content.style.paddingBottom = '96px';
  f.grow('e9.1', 48);
  await f.layout.frame();
  assert.equal(f.layout.left, 0);
  assert.equal(f.layout.top, top + 40);
});

test('focusing the editor does not move a reader or take the chat from a finger', async t => {
  for (const reading of [true, false]) {
    const f = await open(t, { working: true, streaming: true });
    if (reading) await f.layout.scrollTo(700);
    else await f.touch('touchstart', 300);
    const top = f.layout.top;
    f.content.style.paddingBottom = '96px';
    f.grow('e9.1', 96);
    await f.layout.frame();
    assert.equal(f.layout.top, top);
    assert.equal(f.viewport().isFollowing(), !reading);
  }
});

test('a thought that folds while the agent works leaves the text where it is, also as the app comes back', async t => {
  const f = await open(t, { working: true, streaming: true });
  const folds = async () => { const before = f.at('e9.0'); f.grow('e9.1', -40); await f.layout.frame(); assert.equal(f.at('e9.0'), before); };
  await folds();
  f.grow('e9.1', 40);
  for (let i = 0; i < 40; i++) await f.layout.frame();
  await f.act(async () => f.w.document.dispatchEvent(new f.w.Event('visibilitychange')));
  await folds();
});

test('the next thought takes the room of one that filled the whole screen without a trip back up', async t => {
  for (const [was, now] of [[700, 420], [1300, 60]]) {
    const f = await open(t, { working: true, streaming: true, rows: [...rows(0, 9), ...rows(9, 10, [was])] });
    const before = f.layout.top;
    await f.change({ rows: [...rows(0, 9), ...rows(9, 10, [24, now])] });
    await f.layout.frame();
    assert.ok(f.layout.left <= 0, `all of the new step fits: ${f.layout.left}px below the screen`);
    assert.ok(f.at('e9.1') + now > 0, 'even when staying put would leave the screen blank');
    if (was === 700) assert.equal(f.layout.top, before, 'no need to move');
    const top = f.layout.top;
    await f.layout.frames(500);
    assert.equal(f.layout.top, top);
    assert.ok(f.viewport().isFollowing());
  }
});

test('scrolling up frees the view; the reader coming back within 24 px follows again, and is not moved for it', async t => {
  const f = await open(t);
  await f.layout.scrollTo(1000);
  assert.equal(f.viewport().isFollowing(), false);
  await f.layout.scrollTo(1375);
  assert.equal(f.viewport().isFollowing(), false, '25 px from the end');
  await f.layout.scrollTo(1376);
  assert.equal(f.viewport().isFollowing(), true, '24 px from the end');
  await f.layout.frames(200);
  assert.equal(f.layout.top, 1376, 'where they stopped, until something arrives');
  await f.change(state => ({ rows: [...state.rows, ...rows(10, 11)] }));
  await f.layout.frame();
  assert.equal(f.layout.left, 0);
});

test('a chat shrinking to fit the screen does not make a reader follow it', async t => {
  const f = await open(t, { streaming: true });
  await f.layout.scrollTo(900);
  await f.change(state => ({ rows: state.rows.slice(0, 2) }));
  await f.layout.frames(100);
  assert.equal(f.viewport().isFollowing(), false);
  await f.act(async () => { void f.viewport().follow() });
  await f.layout.frames(700);
  assert.equal(f.viewport().isFollowing(), true);
});

test('follow resolves true on arrival, and false when the reader takes over', async t => {
  const f = await open(t);
  await f.layout.scrollTo(200);
  let there;
  await f.act(async () => { void f.viewport().follow().then(value => { there = value }) });
  await f.layout.frame();
  assert.equal(there, undefined, 'it travels');
  await f.layout.frames(700);
  assert.equal(there, true);
  assert.equal(f.layout.left, 0);
  await f.layout.scrollTo(200);
  await f.act(async () => { void f.viewport().follow().then(value => { there = value }) });
  await f.layout.frame();
  await f.layout.scrollTo(f.layout.top - 60);
  assert.equal(there, false);
  assert.equal(f.viewport().isFollowing(), false);
});

// ---- Reading ---------------------------------------------------------------

// The reader is on e5.0, which covers the reading line (240 px down).
const CHANGES = {
  'an older page arrives above': f => f.change(state => ({ rows: [...rows(-5, 0, [300]), ...state.rows] })),
  'an older page arrives and as much goes at the other end': f => f.change(state => ({ rows: [...rows(-2, 0), ...state.rows.slice(0, -2)] })),
  'newer messages arrive': f => f.change(state => ({ rows: [...state.rows, ...rows(10, 14)] })),
  'the oldest rows are dropped': f => f.change(state => ({ rows: state.rows.slice(3) })),
  'a picture loads far above': f => f.grow('e1.0', 340),
  'a block above gets shorter': f => f.grow('e4.1', -60),
  'its own row is drawn afresh and something above it with another height': f => f.change(state => ({ rows: state.rows.map(row => row.id === 'e5' ? { ...row, key: 'saved' } : row.id === 'e4' ? { ...row, key: 'new', parts: [10, 10] } : row) })),
};
for (const [what, happens] of Object.entries(CHANGES)) {
  test(`the text being read stays where it is when ${what}`, async t => {
    const f = await open(t);
    await f.layout.scrollTo(800);
    assert.equal(f.at('e5.0'), 200);
    await happens(f);
    await f.layout.frame();
    assert.equal(f.at('e5.0'), 200, 'in the first frame painted');
    await f.layout.frames(100);
    assert.equal(f.at('e5.0'), 200);
    assert.equal(f.viewport().isFollowing(), false);
  });
}

test('a date at the reading line is not what stays: it moves to the top of the page that arrives', async t => {
  const f = await open(t, { date: 'e5' });
  await f.layout.scrollTo(780);
  assert.equal(f.at('e5.0'), 260, 'the date is from 220 to 260, the reading line at 240');
  await f.change(state => ({ date: 'e-5', rows: [...rows(-5, 0), ...state.rows] }));
  await f.layout.frame();
  assert.equal(f.at('e5.0'), 260);
});

test('an older page that arrives in the very frame the reader jumps to the top lands above them', async t => {
  const f = await open(t);
  f.scroller.scrollTop = 0;
  await f.change(state => ({ rows: [...rows(-20, 0), ...state.rows] }));
  await f.layout.frame();
  assert.equal(f.at('e0.0'), 0);
});

test('a fling that comes down among rows that were never drawn has them drawn in that frame', async t => {
  // It had gone on behind another app, and the whole screen was blank for a frame on the way back.
  const f = await open(t, { rows: rows(0, 20) });
  for (let i = 0; i < 15; i++) f.leaveOut(`e${i}`, 80);
  await f.layout.frame();
  await f.layout.scrollTo(400);
  assert.equal(f.at('e5.0'), 0, 'the topmost one stays where it is as the others get their height');
  assert.deepEqual(['e4', 'e5', 'e6', 'e7', 'e8'].map(id => f.block(`${id}.0`).checkVisibility()), [false, true, true, true, false], 'the ones on the screen, and no more');
});

test('a reply above the one being read that is replaced by its saved copy moves nothing, not even within the frame', async t => {
  const f = await open(t, { rows: rows(0, 20) });
  await f.layout.scrollTo(1900);
  assert.equal(f.at('e10.0'), 100);
  // A write that is taken back in the same frame is not seen, but it stops a fling.
  const writes = [];
  const { get, set } = Object.getOwnPropertyDescriptor(f.w.HTMLElement.prototype, 'scrollTop');
  Object.defineProperty(f.scroller, 'scrollTop', { configurable: true, get, set(value) { writes.push(value); set.call(this, value) } });
  f.leaveOut('e9', 80);
  await f.layout.frame();
  assert.equal(f.at('e10.0'), 100);
  assert.equal(f.block('e9.1').checkVisibility(), true);
  assert.deepEqual(writes, []);
});

test('a row the browser leaves out is measured as it will be drawn, when a picture has loaded in it meanwhile', async t => {
  const f = await open(t, { rows: [...rows(0, 5), { id: 'e5', parts: [200, 100, 50] }, ...rows(6, 12)] });
  await f.layout.scrollTo(1000);
  assert.equal(f.at('e5.1'), 200);
  // The rows above go, the browser takes this one for far away, and a picture loads in it: all in one frame.
  await f.change(state => ({ rows: state.rows.slice(3) }));
  f.leaveOut('e5', 350);
  f.grow('e5.2', 200);
  await f.layout.frame();
  assert.equal(f.at('e5.1'), 200, 'and not lower by as much as the paragraph over it had been squeezed');
  assert.equal(f.block('e5.1').checkVisibility(), true);
});

test('inside a long reply it is the paragraph that stays, whatever loads above it in that reply', async t => {
  const f = await open(t, { rows: [...rows(0, 2), { id: 'e2', parts: Array(20).fill(100) }, ...rows(3, 8)] });
  await f.layout.scrollTo(1200);
  assert.equal(f.at('e2.10'), 200);
  f.grow('e2.3', 280);
  await f.layout.frame();
  assert.equal(f.at('e2.10'), 200);
});

test('a reply drawn afresh, its picture not loaded yet, is held where it was being read and not by its top', async t => {
  // Held by its top, 1,800 px up, the first of these saved copies ended above the screen, which stayed empty.
  for (const [tall, saved, next, at] of [[300, [60, 60, []], 'e3.0', 260], [300, [840, 900, [], 500], 'e2.3', 260], [1000, [840, 900, [], 500], 'e2.3', 240]]) {
    const f = await open(t, { rows: [...rows(0, 2), { id: 'e2', parts: [900, 900, [tall], 500] }, ...rows(3, 8)] });
    await f.layout.scrollTo(2240);
    assert.equal(f.at('e2.2'), -40, 'the picture is at the reading line');
    await f.change(state => ({ rows: state.rows.map(row => row.id === 'e2' ? { id: 'e2', key: 'saved', parts: saved } : row) }));
    await f.layout.frame();
    assert.equal(f.at(next), at, 'what comes after it is where the picture ended, or at the reading line when that was off the screen');
  }
});

test('the app hears that the reader has left the end in time to draw what it shows then without moving them', async t => {
  const f = await open(t, { hint: true });
  await f.layout.scrollTo(1000);
  const read = f.at('e6.0');
  assert.equal(read, 200);
  for (let frame = 0; frame < 3; frame++) {
    await f.layout.frame();
    assert.equal(f.at('e6.0'), read, `${frame + 1} frames later`);
  }
  assert.equal(f.layout.top, 1230, 'it was drawn above them');
});

test('a line more in the text being read and a line less above it, in one frame, move nothing', async t => {
  const f = await open(t);
  f.block('e5.1').textContent = 'one line';
  await f.layout.scrollTo(800);
  await f.layout.frames(100);
  // The content is as tall as it was, so no resize observer says a word.
  f.block('e5.1').firstChild.data = 'one line more';
  f.grow('e5.1', 28);
  f.grow('e4.0', -28);
  await f.layout.frame();
  assert.equal(f.at('e5.0'), 200);
});

test('a reply growing above the "Working" line does not push up the reader who has both in view', async t => {
  // The reply ends at 230, above the reading line. What is at the line is only the line that says it is being written.
  const f = await open(t, { rows: [...rows(0, 10), { id: 'live', live: true, parts: [130] }], working: true, streaming: true });
  await f.act(async () => { void f.viewport().hold(f.block('live.0'), 100, { room: true }) });
  await f.layout.frame();
  await f.touch('touchstart', 300);
  await f.touch('touchend');
  await f.layout.frame();
  f.grow('live.0', 60);
  await f.layout.frame();
  assert.equal(f.at('live.0'), 100);
});

test('a page resolving above a reader near the end does not move them through the browser clamping the position', async t => {
  const f = await open(t);
  await f.layout.scrollTo(1370);
  const before = f.at('e8.1');
  await f.change(state => ({ rows: state.rows.map((row, i) => i < 5 ? { ...row, parts: [6, 6] } : row) }));
  await f.layout.frame();
  assert.equal(f.at('e8.1'), before);
});

test('the sessions drawer scaling the chat down is not a change of layout', async t => {
  const f = await open(t);
  await f.layout.scrollTo(800);
  f.layout.scale = 0.95;
  assert.equal(f.viewport().readingPlace()?.offset, 200);
  await f.change(state => ({ rows: [...rows(-2, 0), ...state.rows] }));
  await f.layout.frame();
  f.layout.scale = 1;
  assert.equal(f.at('e5.0'), 200);
});

test('the keyboard takes the text with it and puts it back, and covers blank room first', async t => {
  const f = await open(t);
  await f.layout.resize({ view: 300 });
  assert.equal(f.layout.left, 0, 'a follower stays on the newest message');
  await f.layout.resize({ view: 600 });
  await f.layout.scrollTo(800);
  const before = f.at('e5.0');
  await f.layout.resize({ view: 300 });
  assert.equal(f.at('e5.0'), before - 300);
  await f.layout.resize({ view: 600 });
  assert.equal(f.at('e5.0'), before);
  // A short reply under a message at the top of the screen, and nothing below it.
  await f.act(async () => { void f.viewport().hold(f.block('e9.0'), 50, { room: true }) });
  await f.layout.frame();
  await f.touch('touchstart', 300);
  await f.touch('touchend');
  await f.layout.frame();
  await f.layout.resize({ view: 300 });
  assert.equal(f.at('e9.0'), 50);
});

test('turning the phone keeps the reader as far down the paragraph as they were', async t => {
  const f = await open(t, { rows: [...rows(0, 3), { id: 'e3', parts: [1000] }, ...rows(4, 8)] });
  await f.layout.scrollTo(860);
  assert.equal(f.at('e3.0'), -260, 'half of it is above the reading line');
  f.block('e3.0').dataset.h = 400;
  await f.layout.resize({ view: 300, width: 700 });
  assert.equal(f.at('e3.0'), -80);
});

test('turning the phone does not cut off a short message with room under it', async t => {
  const f = await open(t, { rows: [...rows(0, 9), { id: 'e9', parts: [80] }] });
  await f.act(async () => { void f.viewport().hold(f.block('e9.0'), 40, { room: true }) });
  await f.layout.frames(60);
  assert.equal(f.at('e9.0'), 40);
  // Their finger has been on it: it is not held where it was put any more.
  await f.touch('touchstart', 300);
  await f.touch('touchend');
  await f.layout.frame();
  f.block('e9.0').dataset.h = 60;
  await f.layout.resize({ view: 300, width: 700 });
  assert.equal(f.at('e9.0'), 0, 'its end was 120 px above a reading line at 240, and is 60 px above one at 120');
});

test('turning the phone keeps the reader at the folded turn they were looking at, not at the message above it', async t => {
  const f = await open(t);
  const folds = Array.from({ length: 5 }, () => Object.assign(f.w.document.createElement('div'), { className: 'fold' }));
  for (const fold of folds) fold.dataset.h = 80;
  f.block('e4.0').closest('[data-testid="chat-message"]').parentElement.after(...folds);
  await f.layout.frame();
  await f.layout.scrollTo(900);
  assert.equal(f.at('e4.1'), 0, '140 px above the reading line, and the next message is 260 below it');
  assert.equal(f.layout.at(folds[1]), 180, 'the reading line at 240 is three quarters of the way down this one');
  f.block('e4.1').dataset.h = 60;
  await f.layout.resize({ view: 300, width: 700 });
  assert.equal(f.layout.at(folds[1]), 60, 'and so it is at 120');
  await f.layout.frame();
  assert.equal(f.layout.at(folds[1]), 60);
});

test('between two messages the nearer one is held', async t => {
  const f = await open(t);
  const line = f.w.document.createElement('div');
  line.dataset.h = 300;
  f.block('e4.0').closest('[data-testid="chat-message"]').parentElement.after(line);
  await f.layout.frame();
  await f.layout.scrollTo(800);
  assert.equal(f.at('e4.1'), 100, '40 px above the reading line, and the next message is 260 below it');
  line.dataset.h = 40;
  await f.layout.frame();
  assert.equal(f.at('e4.1'), 100);
  line.dataset.h = 300;
  await f.layout.frame();
  await f.layout.scrollTo(1000);
  assert.equal(f.at('e5.0'), 300);
  line.dataset.h = 40;
  await f.layout.frame();
  assert.equal(f.at('e5.0'), 300);
});

// ---- The finger ------------------------------------------------------------

test('a finger holds nothing in a chat that is not shown yet', async t => {
  // The computer's page landed on top of the saved copy meanwhile, and the chat appeared 7,000 px from its newest message.
  const f = await open(t, { curtain: true });
  await f.touch('touchstart', 300);
  await f.change({ rows: rows(0, 15) });
  await f.layout.frame();
  assert.equal(f.layout.left, 0);
  await f.change({ curtain: false });
  await f.layout.frame();
  assert.equal(f.layout.left, 0, 'shown at its newest message');
  await f.change({ rows: rows(0, 16) });
  await f.layout.frame();
  assert.equal(f.layout.left, 200, 'from now on there is text under the finger');
});

test('nothing moves under a finger: not the end, not the keyboard, not a jump', async t => {
  const f = await open(t, { streaming: true });
  await f.touch('touchstart', 300);
  await f.layout.frame();
  const before = f.at('e8.0');
  const still = async what => { await f.layout.frames(60); assert.equal(f.at('e8.0'), before, what) };
  f.grow('e9.1', 200);
  await still('a reply grows');
  await f.layout.resize({ view: 400 });
  await still('the keyboard opens');
  await f.act(async () => { void f.viewport().hold(f.block('e2.0'), 12) });
  await still('something jumps');
});

test('a finger on a chat that follows counts as reading: no step is folded away under it', async t => {
  const f = await open(t, { streaming: true });
  assert.equal(f.viewport().isReading(), false);
  await f.touch('touchstart', 300);
  assert.equal(f.viewport().isReading(), true);
  assert.equal(f.viewport().isFollowing(), true);
  await f.touch('touchend');
  assert.equal(f.viewport().isReading(), false);
});

test('a finger that lifts without having scrolled is caught up with', async t => {
  const f = await open(t, { streaming: true });
  await f.touch('touchstart', 300);
  f.grow('e9.1', 200);
  await f.layout.frames(100);
  assert.equal(f.layout.left, 200);
  await f.touch('touchend');
  await f.layout.frames(700);
  assert.equal(f.layout.left, 0);
});

test('a finger whose row is redrawn under it is still seen to lift', async t => {
  const f = await open(t, { streaming: true });
  const pressed = f.block('e9.0');
  await f.act(async () => touch(f.w, pressed, 'touchstart', 300));
  await f.change(state => ({ rows: state.rows.map(row => row.id === 'e9' ? { ...row, key: 'saved', parts: [100, 300] } : row) }));
  await f.layout.frame();
  await f.act(async () => touch(f.w, pressed, 'touchend'));
  await f.layout.frames(700);
  assert.equal(f.layout.left, 0);
});

test('an upward drag frees the view even though streaming keeps resizing', async t => {
  const f = await open(t, { streaming: true });
  await f.touch('touchstart', 100);
  await f.touch('touchmove', 105);
  assert.equal(f.viewport().isFollowing(), true, 'tap jitter is not a scroll');
  f.grow('e9.1', 100);
  await f.touch('touchmove', 140);
  assert.equal(f.viewport().isFollowing(), false);
  assert.equal(f.viewport().following, false);
});

/** A tool's own scroller inside the chat. */
function nestedScroller(f) {
  const nested = f.w.document.createElement('div');
  nested.style.overflowY = 'auto';
  Object.defineProperties(nested, { scrollHeight: { value: 500 }, clientHeight: { value: 100 } });
  const leaf = f.w.document.createElement('span');
  nested.append(leaf);
  f.content.append(nested);
  return leaf;
}

test('horizontal drags and drags inside a nested scroller keep following', async t => {
  const f = await open(t);
  const leaf = nestedScroller(f);
  await f.act(async () => { touch(f.w, leaf, 'touchstart', 100); touch(f.w, leaf, 'touchmove', 160); touch(f.w, leaf, 'touchend') });
  assert.equal(f.viewport().isFollowing(), true, 'a nested tool-output scroller is not the transcript');
  await f.touch('touchstart', 100);
  await f.touch('touchmove', 120, 200);
  assert.equal(f.viewport().isFollowing(), true, 'a sideways swipe is not a scroll up');
});

test('an upward wheel frees the view; a downward wheel and a nested scroller do not', async t => {
  const f = await open(t);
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
  const f = await open(t);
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
    await f.act(async () => { void f.viewport().follow() });
    assert.equal(f.viewport().isFollowing(), true);
  }
});

test('the reader heading follows their own input, including a drag that turns back, and nothing else', async t => {
  const f = await open(t);
  await f.layout.scrollTo(1000);
  const seen = [];
  const off = f.viewport().onHeading(heading => seen.push(heading));
  assert.equal(f.viewport().heading(), 'up');
  await f.touch('touchstart', 100);
  await f.touch('touchmove', 70);
  assert.equal(f.viewport().heading(), 'down', 'a finger moving up reads later messages');
  await f.touch('touchmove', 95);
  assert.equal(f.viewport().heading(), 'up', 'the same drag turning back');
  await f.touch('touchend');
  f.scroller.dispatchEvent(new f.w.WheelEvent('wheel', { deltaY: 120, bubbles: true }));
  assert.equal(f.viewport().heading(), 'down');
  // Neither the layout nor the app's own movement is the reader.
  f.grow('e0.0', 500);
  await f.layout.frame();
  await f.act(async () => { void f.viewport().hold(f.block('e2.0'), 12) });
  await f.layout.frames(100);
  assert.equal(f.viewport().heading(), 'down');
  const leaf = nestedScroller(f);
  await f.act(async () => { touch(f.w, leaf, 'touchstart', 100); touch(f.w, leaf, 'touchmove', 160); touch(f.w, leaf, 'touchend') });
  await f.touch('touchstart', 100);
  await f.touch('touchmove', 120, 200);
  await f.touch('touchend');
  assert.deepEqual(seen, ['down', 'up', 'down'], 'listeners hear each change once; a nested scroller and a sideways swipe are not one');
  off();
});

test('each new drag reports its heading once, and a touch scroll without moves still sets it', async t => {
  const f = await open(t);
  await f.layout.scrollTo(1000);
  const seen = [];
  f.viewport().onHeading(heading => seen.push(heading));
  for (let i = 0; i < 2; i++) {
    await f.touch('touchstart', 100);
    await f.touch('touchmove', 130);
    await f.touch('touchmove', 160);
    await f.touch('touchend');
  }
  assert.deepEqual(seen, ['up', 'up'], 'a second upward drag is a new request; its later moves are not');
  // The compositor can consume a touch scroll's moves; the scroll itself still counts.
  await f.touch('touchstart', 300);
  await f.layout.scrollTo(1300);
  assert.equal(f.viewport().heading(), 'down');
  await f.touch('touchend');
  // A fling after the finger lifts is still the reader.
  await f.layout.scrollTo(900);
  assert.equal(f.viewport().heading(), 'up');
});

// ---- What the reader asked for ---------------------------------------------

test('a hold goes there at once, or glides, and stays there while the layout changes', async t => {
  const f = await open(t);
  await f.act(async () => { void f.viewport().hold(f.block('e3.0'), 12) });
  await f.layout.frame();
  assert.equal(f.at('e3.0'), 12);
  f.grow('e1.0', 90);
  await f.layout.frame();
  assert.equal(f.at('e3.0'), 12, 'a picture above it');
  let there;
  await f.act(async () => { void f.viewport().hold(f.block('e5.0'), 12, { glide: true }).then(value => { there = value }) });
  const seen = [];
  for (let i = 0; i < 45; i++) { await f.layout.frame(); seen.push(f.at('e5.0')) }
  assert.ok(seen[2] > 12 && seen[2] < 412, `seen on its way: ${seen.slice(0, 4)}`);
  assert.ok(seen.every((at, i) => i === 0 || at <= seen[i - 1]), 'in one direction');
  assert.equal(seen.at(-1), 12);
  assert.equal(there, true);
});

test('the reader scrolling, or asking for something else, ends a hold', async t => {
  const f = await open(t);
  const ended = [];
  const hold = (id, options) => f.act(async () => { void f.viewport().hold(f.block(id), 12, options).then(there => ended.push([id, there])) });
  await hold('e2.0', { glide: true });
  await f.layout.frame();
  await hold('e4.0', { glide: true });
  assert.deepEqual(ended, [['e2.0', false]]);
  await f.layout.frame();
  await f.layout.scrollTo(f.layout.top - 90);
  assert.deepEqual(ended.at(-1), ['e4.0', false]);
  const before = f.layout.top;
  await f.layout.frames(200);
  assert.equal(f.layout.top, before, 'pulling the row back is the yank readers reported');
});

test('the blank room under a sent message is not the bottom of the chat', async t => {
  const f = await open(t);
  await f.act(async () => { void f.viewport().hold(f.block('e9.0'), 50, { room: true }) });
  await f.layout.frame();
  assert.equal(f.at('e9.0'), 50);
  assert.equal(f.viewport().distanceFromBottom(), 0, 'the whole of it is in view');
  await f.change(state => ({ rows: [...state.rows, { id: 'live', live: true, parts: [500] }] }));
  await f.layout.frame();
  assert.equal(f.at('e9.0'), 50, 'the reply fills the room');
  assert.equal(f.viewport().distanceFromBottom(), 150, 'measured to the text, not to the room');
});

test('a fling into the blank room under a sent message does not carry the message off', async t => {
  // 2,099 of the screen's own pixels at 3.5 to one of the page: a view that says it is 600 high.
  const f = await open(t, { view: 2099 / 3.5, pixels: 3.5 });
  await f.act(async () => { void f.viewport().hold(f.block('e9.1'), 12, { room: true }) });
  await f.layout.frame();
  const sent = f.at('e9.1');
  assert.ok(Math.abs(sent - 12) < 0.5, `the message is where a sent one goes: ${sent}`);
  for (let frame = 0; frame < 30; frame++) await f.layout.scrollTo(1e6);
  assert.ok(Math.abs(f.at('e9.1') - sent) <= 1, `30 frames of it moved the message by ${f.at('e9.1') - sent} px`);
});

test('a tapped fold keeps its title under the thumb, and rises only as far as its content needs', async t => {
  const tap = async (offset, opened, above = 0) => {
    const f = await open(t);
    const work = f.w.document.createElement('div'), title = f.w.document.createElement('button'), body = f.w.document.createElement('div');
    work.dataset.testid = 'turn-work';
    title.setAttribute('aria-expanded', 'false');
    title.dataset.h = 40;
    body.dataset.h = 0;
    work.append(title, body);
    f.block('e8.0').parentElement.append(work);
    f.block('e9.1').dataset.h = 600 - 40 - offset - 100;
    await f.layout.frame();
    assert.equal(f.layout.at(title), offset);
    title.addEventListener('click', () => { body.dataset.h = opened; f.grow('e1.0', above) });
    await f.act(async () => title.click());
    await f.layout.frame();
    const seen = [f.layout.at(title)];
    for (let i = 0; i < 40; i++) { await f.layout.frame(); seen.push(f.layout.at(title)) }
    assert.equal(f.viewport().isFollowing(), false);
    assert.ok(seen.every((at, i) => i === 0 || at <= seen[i - 1]), 'the title never drops');
    return seen.at(-1);
  };
  assert.equal(await tap(120, 140), 120, 'what opened fits: nothing moves');
  const low = await tap(440, 300);
  assert.ok(low >= 150 && low < 440, `what opened would be off the screen: ${low}`);
  assert.equal(await tap(440, 300, 1100), low, 'a picture that loads above it in that very frame makes no difference');
});

test('a tap is for what the finger came down on, whatever has slid under it since', async t => {
  const f = await open(t, { rows: rows(0, 4) });
  const done = [];
  const button = (id, name) => {
    const made = f.w.document.createElement('button');
    made.addEventListener('click', () => done.push(name));
    f.block(id).append(made);
    return made;
  };
  const allow = button('e1.0', 'allow'), deny = button('e2.0', 'deny'), text = f.block('e3.0');
  // `under`: what is there by the time the finger lifts, which is what the browser clicks.
  const tap = async (down, under) => f.act(async () => {
    touch(f.w, down, 'touchstart', 300);
    touch(f.w, down, 'touchend', 300);
    f.w.document.elementFromPoint = () => under;
    under?.dispatchEvent(new f.w.MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  await tap(deny, deny);
  await tap(deny, allow);
  await tap(deny, text);
  assert.deepEqual(done.splice(0), ['deny', 'deny', 'deny']);
  await tap(text, allow);
  assert.deepEqual(done, [], 'a tap on text presses nothing that slides under it');
  // Right beside a button, which the browser gives the tap to: with the text there still in its place, and going by.
  for (const later of [text, f.block('e2.0')]) for (const was of [allow, deny]) {
    await f.act(async () => {
      const start = new f.w.Event('touchstart', { bubbles: true });
      start.touches = [{ clientX: 100, clientY: 300 }];
      f.w.document.elementFromPoint = (x, y) => (y > 304 ? was : text);
      text.dispatchEvent(start);
      f.w.document.elementFromPoint = (x, y) => (y > 304 ? allow : later);
      allow.dispatchEvent(new f.w.MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    assert.deepEqual(done.splice(0), was === allow ? ['allow'] : [], 'only if it was there when the finger came down');
  }
  // The browser had looked at a page that had changed since it was painted, and was not put right yet.
  const start = new f.w.Event('touchstart', { bubbles: true });
  start.touches = [{ clientX: 100, clientY: 300 }];
  f.w.document.elementFromPoint = () => deny;
  await f.act(async () => {
    allow.dispatchEvent(start);
    deny.dispatchEvent(new f.w.MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  assert.deepEqual(done.splice(0), ['deny'], 'the click was right');
  // The button that goes to the end is beside the scroller. After a drag it did nothing.
  const down = f.w.document.createElement('button');
  down.addEventListener('click', () => done.push('down'));
  f.scroller.parentElement.append(down);
  await tap(text, null);
  await tap(down, down);
  assert.deepEqual(done, ['down']);
});

test('a touch that was no tap has no say in a later click', async t => {
  const f = await open(t, { rows: rows(0, 4) });
  const done = [];
  const button = (id, name) => {
    const made = f.w.document.createElement('button');
    made.addEventListener('click', () => done.push(name));
    f.block(id).append(made);
    return made;
  };
  const deny = button('e2.0', 'deny'), allow = button('e1.0', 'allow');
  // Of a key, or a screen reader. No finger is anywhere near it, and what was touched last is elsewhere by now.
  const press = (after = 0) => {
    const click = new f.w.MouseEvent('click', { bubbles: true, cancelable: true });
    Object.defineProperty(click, 'timeStamp', { value: click.timeStamp + after });
    f.w.document.elementFromPoint = () => allow;
    allow.dispatchEvent(click);
  };
  for (const [what, rest] of [['scrolled', ['touchmove', 'touchend']], ['was taken by the system', ['touchcancel']]]) {
    await f.act(async () => { touch(f.w, deny, 'touchstart', 300); for (const type of rest) touch(f.w, deny, type, 340); press() });
    assert.deepEqual(done.splice(0), ['allow'], `after a touch that ${what}`);
  }
  await f.act(async () => { touch(f.w, deny, 'touchstart', 300); touch(f.w, deny, 'touchend', 300); press(1000) });
  assert.deepEqual(done.splice(0), ['allow'], 'a second after a touch that was held too long to be a tap');
});

test('"Show all" gives way to the first of what it shows, and a reader at the end is not taken past it', async t => {
  for (const testId of ['show-all', 'made-files-all']) {
    const f = await open(t);
    const list = f.w.document.createElement('div'), all = f.w.document.createElement('button');
    const file = () => { const made = f.w.document.createElement('button'); made.dataset.h = 56; return made };
    all.dataset.testid = testId;
    all.dataset.h = 44;
    list.append(file(), file(), file(), all);
    f.block('e9.1').parentElement.append(list);
    await f.layout.frame();
    const at = f.layout.at(all);
    assert.equal(at, 556, 'at the end, above the composer');
    const fourth = file();
    all.addEventListener('click', () => all.replaceWith(fourth, ...Array.from({ length: 30 }, file)));
    await f.act(async () => all.click());
    const seen = [];
    for (let i = 0; i < 60; i++) { await f.layout.frame(); seen.push(f.layout.at(fourth)) }
    assert.ok(seen.every((top, i) => top <= (i ? seen[i - 1] : at)), `it never drops: ${seen}`);
    assert.ok(seen.at(-1) >= 150, `${testId}: the fourth file is ${Math.round(at - seen.at(-1))} px up from where the finger was`);
  }
});

// ---- More than one finger, and an iPhone's stretch ----

test('a thumb left on the composer does not keep the chat held once the finger on it has lifted', async t => {
  const f = await open(t, { streaming: true });
  const composer = f.w.document.createElement('div');
  f.w.document.body.append(composer);
  const block = f.block('e8.0');
  for (const [first, second] of [['the thumb', 'the finger'], ['the finger', 'the thumb']]) {
    await f.act(async () => {
      if (first === 'the finger') touch(f.w, block, 'touchstart', 300);
      touch(f.w, composer, 'touchstart', 800, 20, first === 'the finger' ? [block] : []);
      if (second === 'the finger') touch(f.w, block, 'touchstart', 300, 100, [composer]);
    });
    assert.equal(f.viewport().isReading(), true, 'under a finger nothing moves');
    await f.act(async () => touch(f.w, block, 'touchend', 300, 100, [composer]));
    f.grow('e9.1', 300);
    await f.layout.frames(2000);
    assert.ok(f.layout.left <= 1, `${first} came down first: ${f.layout.left} px of the reply are below the screen`);
    await f.act(async () => touch(f.w, composer, 'touchend', 800));
  }
});

/** An iPhone's scroller: whole pixels, and positions beyond either end for as long as it is stretched. */
function iphone(f) {
  let stretch = 0;
  const own = Object.getOwnPropertyDescriptor(f.w.HTMLElement.prototype, 'scrollTop'), rect = f.w.HTMLElement.prototype.getBoundingClientRect;
  Object.defineProperty(f.scroller, 'scrollTop', {
    configurable: true,
    get() { return Math.round(own.get.call(this) + stretch) },
    set(value) { stretch = 0; own.set.call(this, Math.trunc(value)) },
  });
  f.w.HTMLElement.prototype.getBoundingClientRect = function() {
    const box = rect.call(this);
    return f.content.contains(this) ? { ...box, top: box.top - stretch, bottom: box.bottom - stretch, y: box.y - stretch } : box;
  };
  return async (value) => {
    stretch = value;
    await f.act(async () => f.scroller.dispatchEvent(new f.w.Event('scroll')));
    await f.layout.frame();
  };
}

test('an iPhone coming back from beyond the end is still at the end', async t => {
  for (const back of [[9, 4, 2, 1, 0], [9, 4, 2, 0]]) {
    const f = await open(t, { streaming: true }), stretch = iphone(f);
    for (const top of [900, 1390, 1400]) await f.layout.scrollTo(top);
    for (const px of [14, 22, 15, ...back]) await stretch(px);
    assert.equal(f.viewport().isFollowing(), true, `by way of ${back}`);
    f.grow('e9.1', 300);
    await f.layout.frames(900);
    assert.ok(f.layout.left <= 1, `${f.layout.left} px of the reply are below the screen`);
  }
});

test('an older page that lands while an iPhone is stretched at the top leaves the line where it was', async t => {
  const f = await open(t), stretch = iphone(f);
  const at = () => f.block('e0.0').getBoundingClientRect().top;
  await f.layout.scrollTo(300);
  await f.layout.scrollTo(0);
  await stretch(-40);
  assert.equal(at(), 40);
  await f.change(state => ({ rows: [...rows(-15, 0), ...state.rows] }));
  await f.layout.frame();
  assert.ok(Math.abs(at() - 40) <= 1, `the line was at 40 px and is at ${at()}`);
});

// ---- Leaving and coming back -----------------------------------------------

test('a reply drawn afresh the moment the chat is left does not take the place with it', async t => {
  const f = await open(t);
  await f.layout.scrollTo(790);
  await f.layout.frame();
  const place = f.viewport().readingPlace();
  assert.ok(place);
  const message = f.w.document.querySelector(`[data-entry-id="${place.entryId}"]`);
  message.replaceWith(message.cloneNode(true));
  assert.deepEqual(f.viewport().readingPlace(), place);
});

test('a place is not there yet when the rows above it turn out shorter than they were guessed', async t => {
  const f = await open(t);
  await f.layout.scrollTo(100);
  await f.layout.frame();
  const place = f.viewport().readingPlace(), at = f.at('e1.1');
  assert.deepEqual([place.entryId, at], ['e1', 200]);
  // The newest page begins with that very message, and its first paragraph has not been drawn yet.
  const again = await open(t, { rows: [{ id: 'e1', parts: [400, 100] }, ...rows(2, 10)] }), told = [];
  await again.act(async () => { again.viewport().resume(place, there => told.push(there)) });
  await again.layout.frame();
  assert.deepEqual([told, again.at('e1.1')], [[true], at]);
  again.block('e1.0').dataset.h = 100;
  await again.layout.frame();
  assert.deepEqual(told, [true, false], 'there is less above it than it needs, and the chat stays hidden');
  await again.change(state => ({ rows: [...rows(0, 1), ...state.rows] }));
  await again.layout.frame();
  assert.deepEqual([told, again.at('e1.1')], [[true, false, true], at]);
});

test('a place outlives its rows: other heights, other elements, another page above', async t => {
  const f = await open(t);
  assert.equal(f.viewport().readingPlace(), null, 'a reader at the end comes back to the end');
  await f.layout.scrollTo(790);
  const place = f.viewport().readingPlace();
  assert.equal(place.entryId, 'e5');
  await f.unmount();
  const again = await open(t, { rows: [...rows(-3, 0, [70]), ...rows(0, 5, [33]), ...rows(5, 10)] });
  let there = false;
  await again.act(async () => { again.viewport().resume(place, () => { there = true }) });
  await again.layout.frame();
  assert.equal(there, true);
  assert.equal(again.at('e5.0'), 210);
  assert.equal(again.viewport().isFollowing(), false);
});

test('a place in a reply that was still being written is found in the saved one', async t => {
  const live = { id: 'live', live: true, parts: [300, 60, 900] };
  const f = await open(t, { rows: [...rows(0, 10), live], streaming: true });
  await f.layout.scrollTo(2300);
  assert.equal(f.at('live.2'), 60);
  const place = f.viewport().readingPlace();
  await f.unmount();
  // Its first picture has not loaded yet this time.
  const again = await open(t, { rows: [...rows(0, 10), { id: 'e10', parts: [40, 60, 900, 200] }, ...rows(11, 14)] });
  await again.act(async () => { again.viewport().resume(place, () => { }) });
  await again.layout.frame();
  assert.equal(again.at('e10.2'), 60);
  again.grow('e10.0', 260);
  await again.layout.frame();
  assert.equal(again.at('e10.2'), 60);
});

test('a place whose row is not loaded yet is gone to when it is, unless that was called off', async t => {
  const f = await open(t);
  await f.layout.scrollTo(210);
  const place = f.viewport().readingPlace();
  await f.unmount();
  const again = await open(t, { rows: rows(5, 10) });
  let there = 0, callOff;
  await again.act(async () => { callOff = again.viewport().resume(place, () => { there++ }) });
  await again.layout.frame();
  assert.equal(there, 0);
  assert.equal(again.viewport().isFollowing(), true, 'until then the newest messages');
  await again.change({ rows: rows(0, 10) });
  await again.layout.frame();
  assert.equal(there, 1);
  assert.equal(again.at('e2.0'), 190);
  await again.unmount();
  const last = await open(t, { rows: rows(5, 10) });
  await last.act(async () => { callOff = last.viewport().resume(place, () => { there++ }) });
  await last.act(async () => callOff());
  await last.change({ rows: rows(0, 10) });
  await last.layout.frame();
  assert.equal(there, 1);
  assert.equal(last.layout.left, 0);
});

test('a reader who has scrolled on is not taken back to their place', async t => {
  const f = await open(t);
  await f.layout.scrollTo(790);
  const place = f.viewport().readingPlace();
  await f.unmount();
  const again = await open(t);
  await again.act(async () => { again.viewport().resume(place, () => { }) });
  await again.layout.frame();
  await again.layout.scrollTo(500);
  const before = again.at('e3.1');
  await again.change(state => ({ rows: state.rows.map(row => ({ ...row, key: `${row.id}-saved` })) }));
  await again.layout.frame();
  again.grow('e4.0', 50);
  await again.layout.frames(60);
  assert.equal(again.at('e3.1'), before);
});

test('a chat shorter than the screen fills from the top while older rows arrive, and is not taken for a full one', async t => {
  const f = await open(t, { rows: [{ id: 'e9', parts: [200] }] });
  assert.ok(f.layout.left < 0);
  for (const id of ['e8', 'e7']) {
    await f.change(state => ({ rows: [{ id, parts: [60] }, ...state.rows] }));
    await f.layout.frame();
    assert.equal(f.layout.top, 0);
    assert.equal(f.scroller.scrollHeight, f.scroller.clientHeight, 'nothing to scroll: the opening curtain goes by it');
  }
});

test('the recording tells a correction nobody saw from text that was painted out of place', async t => {
  const f = await open(t, { recording: true });
  const seen = () => [...f.w.fixture.takeRows().rows].filter(row => row.k === 'scroll.fix' || row.k === 'scroll.seen').map(row => `${row.k} ${row.px}`);
  // What the browser draws after the last chance to put the text right.
  let late = 0;
  new f.w.ResizeObserver(() => { f.grow('e2.0', late); late = 0 }).observe(f.content);
  await f.layout.scrollTo(1000);
  await f.layout.frame();
  seen();
  f.grow('e1.0', 300);
  await f.layout.frame();
  assert.deepEqual(seen(), ['scroll.fix 300'], 'put right before the paint');
  await f.layout.frame();
  f.grow('e1.0', 40);
  late = 200;
  await f.layout.frame();
  assert.deepEqual(seen(), ['scroll.fix 40', 'scroll.seen 200'], 'the reader saw the second one, for a frame');
  await f.layout.frame();
  seen();
  f.grow('e1.0', 60);
  await f.layout.hitTest();
  await f.layout.scrollTo(f.layout.top + 120);
  assert.deepEqual(seen(), ['scroll.fix 60'], 'what was only laid out was not seen, and the finger moved the text since');
});

test('the recording does not count text that was off the screen before it moved, and is so after', async t => {
  const f = await open(t, { recording: true, rows: rows(0, 20) });
  for (let i = 0; i < 15; i++) f.leaveOut(`e${i}`, 80);
  await f.layout.frame();
  f.w.fixture.takeRows();
  await f.layout.scrollTo(400);
  await f.layout.frame();
  assert.deepEqual([...f.w.fixture.takeRows().rows].filter(row => row.k === 'scroll.seen').map(row => row.px), [], 'rows that were drawn on the way pushed it');
});

test('the recording says so when it is the view that goes somewhere else, or everything on the screen has gone', async t => {
  const f = await open(t, { recording: true, rows: rows(0, 40) });
  const seen = () => [...f.w.fixture.takeRows().rows].filter(row => row.k === 'scroll.seen').map(row => `${row.px}${row.gone ? ' gone' : ''}`);
  await f.layout.scrollTo(1200);
  await f.layout.frame();
  const place = f.viewport().readingPlace();
  await f.layout.scrollTo(3000);
  await f.layout.frame();
  assert.deepEqual(seen(), [], 'the finger did that');
  // Not something the app does to a chat that is shown. The last time it did, the recording was as clean as before.
  await f.act(async () => { f.viewport().resume(place, () => {})() });
  await f.layout.frame();
  assert.deepEqual(seen(), ['1800']);
  await f.act(async () => { f.viewport().hold(f.block('e2.0'), 0) });
  await f.layout.frame();
  await f.layout.frame();
  assert.deepEqual(seen(), [], 'they had asked for that');
  const title = f.w.document.createElement('button');
  title.setAttribute('aria-expanded', 'false');
  title.dataset.h = 40;
  f.block('e2.0').after(title);
  await f.layout.frame();
  title.addEventListener('click', () => { title.dataset.h = 2040 });
  await f.act(async () => title.click());
  await f.layout.frame();
  assert.deepEqual(seen(), [], 'nor did a fold that pushed it away, for they had opened that');
  await f.change({ rows: rows(100, 120) });
  await f.layout.frame();
  assert.deepEqual(seen(), ['600 gone']);
  f.scroller.style.opacity = '0';
  await f.change({ rows: rows(200, 220) });
  await f.layout.frame();
  assert.deepEqual(seen(), [], 'behind the opening curtain nobody sees it');
});

test('an idle chat runs nothing, and an unmounted one leaves nothing behind', async t => {
  const f = await open(t);
  await f.layout.scrollTo(700);
  await f.layout.frames(100);
  assert.equal(f.layout.scheduled, 0, 'no frame is asked for once everything is in place');
  let followed;
  await f.act(async () => { void f.viewport().follow().then(value => { followed = value }) });
  await f.layout.frame();
  assert.ok(f.layout.scheduled > 0);
  const own = f.listeners.filter(({ signal }) => signal);
  assert.ok(own.length > 0);
  await f.unmount();
  assert.equal(f.layout.scheduled, 0);
  assert.ok(own.every(({ signal }) => signal.aborted), 'no listener');
  assert.equal(followed, false, 'a follow that never arrived is settled, not left hanging');
});
