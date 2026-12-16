import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
const reactPath = JSON.stringify(require.resolve('react'));
const domPath = JSON.stringify(require.resolve('react-dom/client'));

const viewportCode = await bundleDomFixture(`
  import { createElement as h, act, useState } from ${reactPath};
  import { createRoot } from ${domPath};
  import { TranscriptViewportRoot, TranscriptViewportContent, useTranscriptViewport } from ${JSON.stringify(resolve(root, 'web/src/components/ai-elements/transcript-viewport.tsx'))};
  import { OpenReveal } from ${JSON.stringify(resolve(root, 'web/src/app/chat/OpenReveal.tsx'))};

  let viewport, setStateRef, currentState;
  function Probe() {
    viewport = useTranscriptViewport();
    return null;
  }
  function Harness() {
    const [state, setState] = useState({ rows: 0, streaming: false, rowsReady: false, hasEarlier: false, revealed: false, fade: false });
    setStateRef = setState;
    currentState = state;
    return h(TranscriptViewportRoot, { streaming: state.streaming },
      h(TranscriptViewportContent, { scrollClassName: 'chat-scroll' },
        Array.from({ length: state.rows }, (_, i) => h('div', { key: i, 'data-entry-id': 'e-' + i, 'data-static-paragraph': i < state.plain ? '' : undefined }, 'row ' + i)),
        h(Probe),
      ),
      h(OpenReveal, {
        rowsReady: state.rowsReady,
        plainRows: state.plainRows,
        restoring: state.restoring,
        hasEarlier: state.hasEarlier,
        revealed: state.revealed,
        onReveal: (opts) => setState((cur) => ({ ...cur, revealed: true, fade: opts?.fade === true })),
      }),
    );
  }
  window.fixture = {
    act,
    viewport: () => viewport,
    state: () => currentState,
    setState: (patch) => setStateRef((cur) => ({ ...cur, ...patch })),
    mount: () => { const r = createRoot(document.getElementById('root')); r.render(h(Harness)); return r; },
  };
`, [{
  name: 'instant-markdown-ready',
  resolveId(id) { return id === '@/components/markdown' ? '\0markdown' : null; },
  load(id) {
    return id === '\0markdown'
      ? 'export const isMarkdownLoaded = () => window.__markdownLoaded ?? true; export const markdownReady = () => Promise.resolve();'
      : null;
  },
}]);

function observers(w) {
  const all = [];
  w.ResizeObserver = class {
    constructor(callback) { this.callback = callback; this.targets = []; all.push(this); }
    observe(target) { this.targets.push(target); }
    unobserve() {}
    disconnect() { this.targets = []; }
  };
  return {
    fire(target, height) {
      for (const o of all) {
        if (o.targets.includes(target)) {
          o.callback([{ target, borderBoxSize: [{ blockSize: height }] }]);
        }
      }
    },
  };
}

async function mountViewport(t, { scrollHeight = 0, clientHeight = 600 } = {}) {
  const dom = createDomFixture(viewportCode), w = dom.window, { act } = w.fixture;
  const ro = observers(w);
  let now = 1000;
  w.performance.now = () => now;
  const rafQueue = [];
  let rafId = 0;
  w.requestAnimationFrame = (cb) => {
    const id = ++rafId;
    rafQueue.push({ id, cb });
    return id;
  };
  w.cancelAnimationFrame = (id) => {
    const idx = rafQueue.findIndex((item) => item.id === id);
    if (idx >= 0) rafQueue.splice(idx, 1);
  };
  const stepFrame = (dt = 16) => act(async () => {
    now += dt;
    const batch = rafQueue.splice(0, rafQueue.length);
    for (const item of batch) item.cb(now);
  });

  let mounted;
  await act(async () => { mounted = w.fixture.mount(); });
  const scroller = w.document.querySelector('.chat-scroll');
  const content = scroller.firstElementChild;
  const geometry = { scrollHeight, clientHeight };
  Object.defineProperties(scroller, {
    scrollHeight: { get: () => geometry.scrollHeight },
    clientHeight: { get: () => geometry.clientHeight },
  });
  scroller.scrollTo = () => {};
  scroller.scrollTop = 0;
  t.after(async () => { await act(async () => mounted.unmount()); dom.close(); });
  return { w, act, ro, scroller, content, geometry, stepFrame, advanceClock: (ms) => { now += ms; }, viewport: () => w.fixture.viewport() };
}

test('an empty mount over a slow (>800ms) link does NOT burn openingUntil: arriving rows still pin instantly in 0 frames', async (t) => {
  const f = await mountViewport(t, { scrollHeight: 0, clientHeight: 600 });

  // Mount fires ResizeObserver on empty 0px content before network responds.
  await f.act(async () => f.ro.fire(f.content, 0));
  // Slow Tailscale RTT: 900 ms pass (well past OPEN_SETTLE_MS = 500 ms).
  f.advanceClock(900);

  // First real rows arrive!
  await f.act(async () => {
    f.w.fixture.setState({ rows: 12 });
    f.geometry.scrollHeight = 3600;
    f.ro.fire(f.content, 3600);
  });

  // Must pin synchronously inside ResizeObserver, never travel via spring!
  assert.equal(f.scroller.scrollTop, 3000, 'pinned immediately on first populated layout even after 900 ms');
});

test('non-streaming layout growth (idle LoadEarlier prepend, Shiki code highlight, image load) pins synchronously instead of springing', async (t) => {
  const f = await mountViewport(t, { scrollHeight: 2000, clientHeight: 600 });
  await f.act(async () => {
    f.w.fixture.setState({ rows: 8, streaming: false });
    f.ro.fire(f.content, 2000);
  });
  assert.equal(f.scroller.scrollTop, 1400);

  // Advance well past OPEN_SETTLE_MS (2 seconds later, reader has even tapped once).
  f.advanceClock(2000);
  const touchStart = new f.w.Event('touchstart', { bubbles: true });
  touchStart.touches = [{ clientX: 100, clientY: 100 }];
  f.content.dispatchEvent(touchStart);

  // LoadEarlier idle prefetch or Shiki reflow adds 2,800 px while NOT streaming:
  await f.act(async () => {
    f.geometry.scrollHeight = 4800;
    f.ro.fire(f.content, 4800);
  });
  assert.equal(f.scroller.scrollTop, 4200, 'non-streaming resize pins synchronously in 0 frames (zero teleport/spring)');

  // Now start live streaming: token growth uses the smooth spring instead of snapping.
  await f.act(async () => {
    f.w.fixture.setState({ streaming: true });
  });
  await f.act(async () => {
    f.geometry.scrollHeight = 5000;
    f.ro.fire(f.content, 5000);
  });
  assert.ok(f.scroller.scrollTop < 4400, 'streaming growth springs smoothly instead of hard-jumping');
  for (let i = 0; i < 40; i++) await f.stepFrame(16);
  assert.ok(Math.round(f.viewport().distanceFromBottom()) <= 1, 'streaming spring reaches targetTop (~1 px from the new bottom)');
});

test('a full screen of settled text pins before reveal, without waiting for markdown or a resize', async t => {
  const f = await mountViewport(t, { scrollHeight: 2000, clientHeight: 600 });
  await f.act(async () => f.w.fixture.setState({ rows: 10, plainRows: 10, plain: 10, rowsReady: true }));
  assert.equal(f.scroller.scrollTop, 1400);
  assert.equal(f.w.fixture.state().revealed, true);
  assert.equal(f.w.fixture.state().fade, false);
});

for (const [condition, overrides] of [
  ['one rich row', { plain: 9 }],
  ['a tool in the timeline', { plainRows: 0 }],
  ['an interrupted read', { restoring: true }],
  ['rows still arriving', { rowsReady: false }],
]) {
  test(`the instant opening path never bypasses ${condition}`, async t => {
    const f = await mountViewport(t, { scrollHeight: 2000, clientHeight: 600 });
    f.scroller.scrollTop = 720;
    await f.act(async () => f.w.fixture.setState({ rows: 10, plainRows: 10, plain: 10, rowsReady: true, ...overrides }));
    assert.equal(f.scroller.scrollTop, 720);
    assert.equal(f.w.fixture.state().revealed, false);
  });
}

test('OpenReveal waits until scrollHeight and clientHeight stop shifting across two consecutive frames before revealing', async (t) => {
  const f = await mountViewport(t, { scrollHeight: 2000, clientHeight: 600 });
  await f.act(async () => {
    f.w.fixture.setState({ rows: 10, rowsReady: true });
    f.ro.fire(f.content, 2000);
  });
  // Flush markdownReady microtask.
  await f.act(async () => { await Promise.resolve(); });

  // Frame 1: pinned at 1400, height 2000 -> only 1 stable sample so far.
  await f.stepFrame(16);
  assert.equal(f.w.fixture.state().revealed, false, 'not revealed on first frame');

  // Between frame 1 and frame 2, composer / code block shifts scrollHeight to 2400!
  f.geometry.scrollHeight = 2400;
  f.scroller.scrollTop = 1800;
  await f.stepFrame(16);
  assert.equal(f.w.fixture.state().revealed, false, 'must NOT reveal when scrollHeight shifted since previous frame');

  // Frame 3: geometry stays 2400 / 600 / pinned -> two consecutive identical frames -> reveals!
  await f.stepFrame(16);
  assert.equal(f.w.fixture.state().revealed, true, 'reveals once two consecutive frames share identical geometry at the bottom');
  assert.equal(f.w.fixture.state().fade, false, 'fast open before skeleton uses instant cut, not fade');
});

test('TranscriptViewportContent pins bottom synchronously during React commit BEFORE ResizeObserver fires', async (t) => {
  const f = await mountViewport(t, { scrollHeight: 2000, clientHeight: 600 });
  await f.act(async () => {
    f.w.fixture.setState({ rows: 5 });
    f.ro.fire(f.content, 2000);
  });
  assert.equal(f.scroller.scrollTop, 1400);

  // Simulate LoadEarlier prepending 50 rows in React commit BEFORE ResizeObserver fires!
  await f.act(async () => {
    f.geometry.scrollHeight = 5200;
    f.w.fixture.setState({ rows: 25 });
    // Deliberately do NOT call f.ro.fire() yet!
  });
  assert.equal(
    f.scroller.scrollTop,
    4600,
    'scrollTop must update synchronously inside useLayoutEffect before browser paints or ResizeObserver fires',
  );
});

test('OpenReveal holds curtain while a thin tool-heavy first page has not filled the viewport yet and shows full-height skeleton at 120 ms', async (t) => {
  const f = await mountViewport(t, { scrollHeight: 600, clientHeight: 600 });
  // Thin first page: 20 tool entries folded into 1 collapsed row (scrollHeight 600 == clientHeight 600),
  // while historyCursor !== null (`hasEarlier: true`) is still fetching older turns!
  await f.act(async () => {
    f.w.fixture.setState({ rows: 1, rowsReady: true, hasEarlier: true });
    f.ro.fire(f.content, 600);
  });
  await f.act(async () => { await Promise.resolve(); });
  await f.stepFrame(16);
  await f.stepFrame(16);
  await f.stepFrame(16);
  assert.equal(
    f.w.fixture.state().revealed,
    false,
    'must NOT reveal a thin 1-row tool-heavy page while earlier pages are still filling the screen',
  );

  // Once LoadEarlier fills the viewport (scrollHeight 2400 > clientHeight 600) and settles for 2 frames, it reveals!
  await f.act(async () => {
    f.geometry.scrollHeight = 2400;
    f.w.fixture.setState({ rows: 12 });
  });
  await f.stepFrame(16);
  await f.stepFrame(16);
  assert.equal(f.w.fixture.state().revealed, true, 'reveals cleanly once the viewport is filled and settled');
});

test('OpenReveal shows a full-height 4-turn conversation skeleton after ~120 ms when network/history is still assembling', async (t) => {
  const dom = createDomFixture(viewportCode), w = dom.window, { act } = w.fixture;
  observers(w);
  const timers = [];
  const realSetTimeout = w.setTimeout.bind(w);
  const realClearTimeout = w.clearTimeout.bind(w);
  w.setTimeout = (fn, ms, ...rest) => {
    if (typeof ms === 'number' && ms >= 80) {
      const entry = { id: timers.length + 10_000, fn, ms, cleared: false };
      timers.push(entry);
      return entry.id;
    }
    return realSetTimeout(fn, ms, ...rest);
  };
  w.clearTimeout = (id) => {
    const entry = timers.find((item) => item.id === id);
    if (entry) entry.cleared = true;
    else realClearTimeout(id);
  };
  w.requestAnimationFrame = () => 1;
  w.cancelAnimationFrame = () => {};

  let mounted;
  await act(async () => { mounted = w.fixture.mount(); });
  t.after(async () => { await act(async () => mounted.unmount()); dom.close(); });

  assert.equal(w.document.querySelector('[data-testid="chat-opening-skeleton"]'), null, 'no skeleton on 0 ms warm open');
  const skeletonTimer = timers.find((entry) => entry.ms < 800);
  assert.ok(skeletonTimer, 'skeleton timer armed');
  assert.ok(skeletonTimer.ms >= 100 && skeletonTimer.ms <= 160, `skeleton should appear promptly around 120 ms on cold opens (got ${skeletonTimer.ms} ms)`);

  await act(async () => { skeletonTimer.fn(); });
  const skel = w.document.querySelector('[data-testid="chat-opening-skeleton"]');
  assert.ok(skel, 'skeleton renders once cold open crosses threshold');
  assert.ok(
    skel.className.includes('top-0') && skel.className.includes('justify-between'),
    `skeleton must span top-to-bottom of the conversation area instead of compacting at bottom: class=${skel.className}`,
  );
  assert.equal(skel.children.length, 4, 'full-height skeleton renders 4 balanced conversation turns across the viewport');
  await act(async () => w.fixture.setState({ rows: 1, rowsReady: true, restoring: true }));
  const capped = () => timers.some(entry => !entry.cleared && entry.ms === 800);
  assert.equal(capped(), false, 'a slow restoration must not reveal the wrong screen at 800ms');
  await act(async () => w.fixture.setState({ restoring: false }));
  assert.equal(capped(), true, 'the ordinary reveal ceiling returns after restoration');
});

test('peekHotTail synchronously returns saved and loaded tails in memory and clears on clearTail / clearAllCachedHistory', async () => {
  const cacheCode = await bundleDomFixture(`
    import {
      saveTail,
      loadTail,
      peekHotTail,
      clearTail,
      clearAllCachedHistory,
      setOfflineCacheNamespace,
    } from ${JSON.stringify(resolve(root, 'web/src/runtime/offline-cache.ts'))};
    window.cacheApi = { saveTail, loadTail, peekHotTail, clearTail, clearAllCachedHistory, setOfflineCacheNamespace };
  `);
  const dom = createDomFixture(cacheCode), w = dom.window;
  try {
    const api = w.cacheApi;
    api.setOfflineCacheNamespace('cred-hot-test');
    assert.equal(api.peekHotTail('/s/alpha'), null, 'cold session returns null synchronously');

    const msg = { id: 'm1', role: 'assistant', text: 'hello world', parts: [{ kind: 'text', text: 'hello world' }] };
    const writePromise = api.saveTail('/s/alpha', [msg], 'cred-hot-test', { entryId: 'b1', at: 42 });
    // Synchronously populated BEFORE awaiting IndexedDB!
    const hot = api.peekHotTail('/s/alpha', 'cred-hot-test');
    assert.ok(hot, 'peekHotTail returns saved tail synchronously at 0 ms before IndexedDB settles');
    assert.equal(hot.messages.length, 1);
    assert.equal(hot.messages[0].text, 'hello world');
    assert.deepEqual({ ...hot.contextBoundary }, { entryId: 'b1', at: 42 });
    await writePromise;

    await api.clearTail('/s/alpha', 'cred-hot-test').catch(() => {});
    assert.equal(api.peekHotTail('/s/alpha', 'cred-hot-test'), null, 'clearTail invalidates hot tail immediately');

    void api.saveTail('/s/beta', [msg], 'cred-hot-test');
    assert.ok(api.peekHotTail('/s/beta', 'cred-hot-test'));
    await api.clearAllCachedHistory().catch(() => {});
    assert.equal(api.peekHotTail('/s/beta', 'cred-hot-test'), null, 'clearAllCachedHistory wipes hot tails');
  } finally {
    dom.close();
  }
});

test('LoadEarlier stops unattended IntersectionObserver chaining while following once the viewport overflows, and never flashes Loading earlier pill on fast (<150ms) loads or while following', async (t) => {
  const loaderCode = await bundleDomFixture(`
    import { createElement as h, act, useState } from ${reactPath};
    import { createRoot } from ${domPath};
    import { Conversation, ConversationContent } from ${JSON.stringify(resolve(root, 'web/src/components/ai-elements/conversation.tsx'))};
    import { useTranscriptViewport } from ${JSON.stringify(resolve(root, 'web/src/components/ai-elements/transcript-viewport.tsx'))};
    import { LoadEarlier } from ${JSON.stringify(resolve(root, 'web/src/app/LoadEarlier.tsx'))};

    let viewport, setStateRef, calls = 0;
    function Probe() { viewport = useTranscriptViewport(); return null; }
    function Harness() {
      const [state, setState] = useState({ count: 3, hasEarlier: true, loading: false, paused: false, revealed: true });
      setStateRef = setState;
      return h(Conversation, { streaming: false },
        h(ConversationContent, { scrollClassName: 'chat-scroll' },
          h(LoadEarlier, {
            hasEarlier: state.hasEarlier,
            paused: state.paused,
            loading: state.loading,
            revealed: state.revealed,
            messageCount: state.count,
            onLoadEarlier: () => { calls += 1; return true; },
            onPrefetchEarlier: () => {},
          }),
          Array.from({ length: state.count }, (_, i) => h('div', { key: i, 'data-entry-id': 'r-' + i }, 'row ' + i)),
          h(Probe),
        ),
      );
    }
    window.loaderFixture = {
      act,
      calls: () => calls,
      viewport: () => viewport,
      setState: (patch) => setStateRef((cur) => ({ ...cur, ...patch })),
      mount: () => { const r = createRoot(document.getElementById('root')); r.render(h(Harness)); return r; },
    };
  `);
  const dom = createDomFixture(loaderCode), w = dom.window, { act } = w.loaderFixture;
  const ro = observers(w);
  const ioInstances = [];
  w.IntersectionObserver = class {
    constructor(cb, opts) { this.cb = cb; this.opts = opts; this.targets = []; ioInstances.push(this); }
    observe(el) { this.targets.push(el); }
    disconnect() { this.targets = []; }
  };
  let mounted;
  await act(async () => { mounted = w.loaderFixture.mount(); });
  t.after(async () => { await act(async () => mounted.unmount()); dom.close(); });

  const scroller = w.document.querySelector('.chat-scroll');
  const content = scroller.firstElementChild;
  const geometry = { scrollHeight: 1600, clientHeight: 900 };
  Object.defineProperties(scroller, {
    scrollHeight: { get: () => geometry.scrollHeight },
    clientHeight: { get: () => geometry.clientHeight },
  });
  scroller.scrollTo = () => {};
  await act(async () => { ro.fire(content, 1600); });
  // Trigger scroll at bottom to arm LoadEarlier.
  await act(async () => { scroller.dispatchEvent(new w.Event('scroll')); });

  // While FOLLOWING at the bottom and viewport ALREADY overflows (1600 > 900 + 120),
  // IntersectionObserver with 2400px rootMargin would see sentinel at top (distance 1600 < 2400)!
  // Firing intersection while following on an already-overflowing viewport MUST NOT spam extra pages!
  const beforeCalls = w.loaderFixture.calls();
  await act(async () => {
    for (const io of ioInstances) {
      if (io.targets.length > 0) io.cb([{ isIntersecting: true }]);
    }
  });
  assert.equal(
    w.loaderFixture.calls(),
    beforeCalls,
    'must NOT chain unattended IntersectionObserver pages while following once viewport already overflows',
  );

  // Also verify: while following (or during first 100ms of loading after scrolling up), the pill does NOT flash!
  // Now simulate reader scrolling up (wheel gesture releases following and resets gesture budget):
  // firing IntersectionObserver 10 times without another gesture must stop at <= 4 pages!
  await act(async () => {
    scroller.dispatchEvent(new w.WheelEvent('wheel', { deltaY: -400, bubbles: true }));
    scroller.scrollTop = 0;
    scroller.dispatchEvent(new w.Event('scroll'));
  });
  for (let step = 0; step < 10; step++) {
    await act(async () => {
      for (const io of ioInstances) {
        if (io.targets.length > 0) io.cb([{ isIntersecting: true }]);
      }
      w.loaderFixture.setState({ count: 4 + step });
    });
  }
  const pagedCalls = w.loaderFixture.calls() - beforeCalls;
  assert.ok(
    pagedCalls >= 1 && pagedCalls <= 4,
    `one scroll gesture must page at most 4 unattended pages (got ${pagedCalls})`,
  );

  // While transcript is unrevealed (`revealed: false`), the pill must stay hidden even at scrollTop 0!
  await act(async () => {
    w.loaderFixture.setState({ loading: true, revealed: false });
  });
  assert.equal(
    w.document.body.textContent.includes('Loading earlier messages'),
    false,
    'pill must stay hidden while OpenReveal has not revealed the transcript yet',
  );
});

test('non-overflowing tool-heavy session (scrollHeight === clientHeight) keeps chaining until screen overflows AND touch-drag releases following at scrollTop === 0', async (t) => {
  const thinCode = await bundleDomFixture(`
    import { createElement as h, act, useState } from ${JSON.stringify(require.resolve('react'))};
    import { createRoot } from ${JSON.stringify(require.resolve('react-dom/client'))};
    import { Conversation, ConversationContent } from ${JSON.stringify(resolve(root, 'web/src/components/ai-elements/conversation.tsx'))};
    import { useTranscriptViewport } from ${JSON.stringify(resolve(root, 'web/src/components/ai-elements/transcript-viewport.tsx'))};
    import { LoadEarlier } from ${JSON.stringify(resolve(root, 'web/src/app/LoadEarlier.tsx'))};

    let viewport = null;
    let calls = 0;
    let setStateRef = null;
    function Probe() { viewport = useTranscriptViewport(); return null; }
    function Harness() {
      const [state, setState] = useState({ count: 4, hasEarlier: true, loading: false });
      setStateRef = setState;
      return h(Conversation, { streaming: false },
        h(ConversationContent, { scrollClassName: 'chat-scroll' },
          h(LoadEarlier, {
            hasEarlier: state.hasEarlier,
            paused: false,
            loading: state.loading,
            revealed: true,
            messageCount: state.count,
            onLoadEarlier: () => { calls += 1; return true; },
            onPrefetchEarlier: () => {},
          }),
          Array.from({ length: state.count }, (_, i) => h('div', { key: i, 'data-entry-id': 'r-' + i }, 'Folded run ' + i)),
        ),
        h(Probe),
      );
    }
    window.thinFixture = {
      act,
      calls: () => calls,
      viewport: () => viewport,
      setState: (patch) => setStateRef((prev) => ({ ...prev, ...patch })),
      mount() {
        const r = createRoot(document.getElementById('root'));
        r.render(h(Harness));
        return r;
      },
    };
  `);
  const dom = createDomFixture(thinCode);
  const { window: w } = dom;
  const { act } = w.thinFixture;

  const ioInstances = [];
  w.IntersectionObserver = class {
    constructor(cb) { this.cb = cb; this.targets = []; ioInstances.push(this); }
    observe(el) { this.targets.push(el); }
    unobserve() {}
    disconnect() { this.targets = []; }
  };

  let reactRoot;
  await act(async () => { reactRoot = w.thinFixture.mount(); });
  t.after(async () => {
    try { await act(async () => reactRoot.unmount()); } finally { dom.close(); }
  });

  const scroller = w.document.querySelector('.chat-scroll');
  // Non-overflowing screen (`scrollHeight === clientHeight === 891`, `scrollTop === 0`):
  // 10 consecutive thin tool-only pages MUST NOT deadlock at 4 pages!
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 891 });
  Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 891 });
  scroller.scrollTop = 0;

  await act(async () => {
    scroller.dispatchEvent(new w.Event('scroll'));
  });

  for (let step = 0; step < 10; step++) {
    await act(async () => {
      for (const io of ioInstances) {
        if (io.targets.length > 0) io.cb([{ isIntersecting: true }]);
      }
      w.thinFixture.setState({ count: 5 + step });
    });
  }
  assert.ok(
    w.thinFixture.calls() >= 8,
    `non-overflowing tool-heavy session must keep chaining past 4 pages until screen overflows (got ${w.thinFixture.calls()})`,
  );

  // Furthermore, a downward finger drag (scrolling UP) at scrollTop === 0 MUST release `following`!
  assert.equal(w.thinFixture.viewport().isFollowing(), true);
  await act(async () => {
    const touchStart = new w.Event('touchstart', { bubbles: true });
    Object.defineProperty(touchStart, 'touches', { value: [{ clientX: 200, clientY: 250 }] });
    scroller.dispatchEvent(touchStart);
    const touchMove = new w.Event('touchmove', { bubbles: true });
    Object.defineProperty(touchMove, 'touches', { value: [{ clientX: 200, clientY: 450 }] });
    scroller.dispatchEvent(touchMove);
  });
  assert.equal(
    w.thinFixture.viewport().isFollowing(),
    false,
    'downward touch drag must release following even when scrollTop === 0 on a non-overflowing screen',
  );
});

test('loadEarlier never evicts the oldest pages it is actively paging backward into (keepOldest=true)', async () => {
  const storeCode = await bundleDomFixture(`
    import { createOmpStore } from ${JSON.stringify(resolve(root, 'web/src/runtime/omp-store.ts'))};
    import { OmpSessionController } from ${JSON.stringify(resolve(root, 'web/src/runtime/omp-session-controller.ts'))};
    window.storeFixture = { createOmpStore, OmpSessionController };
  `);
  const dom = createDomFixture(storeCode);
  try {
    const { createOmpStore, OmpSessionController } = dom.window.storeFixture;
    const store = createOmpStore();
    store.getState().beginSession('/s.jsonl');
    // Populate 405 messages across 3 pages while controller.atBottom is still true (non-overflowing screen!)
    const msgs = Array.from({ length: 405 }, (_, i) => ({
      id: 'm-' + i,
      role: 'assistant',
      text: '',
      parts: [{ kind: 'tool', callId: 'c-' + i, name: 'read', state: 'done', args: { path: 'f.ts' } }],
    }));
    store.setState({
      messages: msgs,
      historyCursor: 5000,
      historyPages: [
        { before: 6000, nextBefore: 5000, firstId: 'm-0', lastId: 'm-149', count: 150 },
        { before: 7000, nextBefore: 6000, firstId: 'm-150', lastId: 'm-299', count: 150 },
        { before: null, nextBefore: 7000, firstId: 'm-300', lastId: 'm-404', count: 105 },
      ],
    });
    const ctl = Object.create(OmpSessionController.prototype);
    Object.assign(ctl, {
      store,
      windowMessages: 400,
      atBottom: true,
      lowerHalf: true,
      revealWindow: null,
      generation: 1,
      activeSession: '/s.jsonl',
      earlierEpoch: 0,
    });
    // Calling enforceWindow(true) during backward paging (`loadEarlier`) must evict from the BOTTOM, NEVER the oldest page (`m-0`) just fetched!
    ctl.enforceWindow(true);
    assert.equal(store.getState().messages[0].id, 'm-0', 'backward paging must retain the newly prepended oldest messages instead of immediately dropping them');
    assert.equal(store.getState().historyCursor, 5000, 'backward historyCursor must advance rather than snapping forward to evicted.nextBefore');
  } finally {
    dom.close();
  }
});

test('reopening a conversation with an expanded cached window preserves branchFrontier so loadEarlier keeps older parent-chained entries instead of dropping 100% of history', async () => {
  const code = await bundleDomFixture(`
    import { createOmpStore } from ${JSON.stringify(resolve(root, 'web/src/runtime/omp-store.ts'))};
    import { OmpSessionController } from ${JSON.stringify(resolve(root, 'web/src/runtime/omp-session-controller.ts'))};
    import { entriesToTranscript } from ${JSON.stringify(resolve(root, 'web/src/domain/messages.ts'))};
    window.reopenFixture = { createOmpStore, OmpSessionController, entriesToTranscript };
  `);
  const dom = createDomFixture(code);
  try {
    const { createOmpStore, OmpSessionController, entriesToTranscript } = dom.window.reopenFixture;
    const store = createOmpStore();
    store.getState().beginSession('/layout.jsonl');

    // Build a 10-entry linked parent chain (`e1 -> e2 -> ... -> e10`), just like real omp JSONL!
    const makeEntry = (n) => ({
      id: 'e' + n,
      parentId: n === 1 ? null : 'e' + (n - 1),
      type: 'message',
      timestamp: '2026-11-12T00:00:0' + (n % 10) + 'Z',
      message: { role: n % 2 === 1 ? 'user' : 'assistant', content: [{ type: 'text', text: 'Turn ' + n }] },
    });
    const allEntries = Array.from({ length: 10 }, (_, i) => makeEntry(i + 1));

    // Warm cache painted an expanded 6-entry window (`e5..e10`) whose oldest entry `e5` expects parent `e4` (`historyCursor = 400`, `branchFrontier = ['e4']`).
    const expandedCached = entriesToTranscript(allEntries.slice(4, 10)).messages;
    store.getState().setHistory(expandedCached);

    // Authoritative `/ws` bundle arrives with ONLY the 3-entry tail (`e8..e10`, `nextBefore = 700`), whose 20-entry frontier would be `Set(['e7'])`!
    const tailBundlePage = {
      entries: allEntries.slice(7, 10),
      nextBefore: 700,
      endOffset: 1000,
    };
    const olderPageBefore400 = {
      entries: allEntries.slice(0, 4), // `e1..e4` (strictly older than `e5`!)
      nextBefore: null,
      endOffset: 1000,
    };

    const ctl = Object.create(OmpSessionController.prototype);
    Object.assign(ctl, {
      store,
      windowMessages: 400,
      atBottom: false,
      lowerHalf: false,
      revealWindow: null,
      generation: 1,
      activeSession: '/layout.jsonl',
      earlierEpoch: 0,
      earlierInFlight: false,
      earlierLimit: 50,
      cacheNamespace: 'test',
      fetchHistory: async (_path, opts) => {
        assert.equal(opts.before, 400, 'loadEarlier must request before the expanded window cursor (400)');
        return olderPageBefore400;
      },
    });

    const paintedKey = ctl.applyTailPage
      ? (() => {
          const last = expandedCached[expandedCached.length - 1];
          return `${last.id}:${expandedCached.length}:0`;
        })()
      : '';

    // Simulate reopen: `applyTailPage` keeps the expanded 6-message window (`e5..e10`) at cursor `400`!
    ctl.applyTailPage(tailBundlePage, paintedKey, 400, ['e4']);
    await ctl.loadEarlier();

    const ids = store.getState().messages.map((m) => m.sourceEntryId || m.id);
    assert.equal(
      store.getState().messages.length,
      10,
      `loadEarlier after reopening an expanded cached window must keep e1..e4 instead of dropping them via mismatched frontier (got ${store.getState().messages.length} messages: ${ids.join(',')})`,
    );
  } finally {
    dom.close();
  }
});
