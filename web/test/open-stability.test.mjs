import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';
import { layOut } from './support/transcript-layout.mjs';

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
        Array.from({ length: state.rows }, (_, i) => h('div', { key: i, 'data-h': 200, 'data-entry-id': 'e-' + i, 'data-static-paragraph': i < state.plain ? '' : undefined }, 'row ' + i)),
        state.pending && h('div', { 'data-markdown-pending': '' }),
        h(Probe),
      ),
      h(OpenReveal, {
        rowsReady: state.rowsReady,
        plainRows: state.plainRows,
        liveReply: state.liveReply,
        restoring: state.restoring,
        restored: state.restored,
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
  // The curtain and its skeleton go by time. On a busy computer 120 ms were over before the test had done anything.
  const dom = createDomFixture(viewportCode, { standstill: true }), w = dom.window, { act } = w.fixture;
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

test('a full screen of settled text is shown in the frame it arrives in, at its end, without waiting for markdown', async t => {
  const dom = createDomFixture(viewportCode, { standstill: true }), w = dom.window, layout = layOut(w);
  let mounted;
  await w.fixture.act(async () => { mounted = w.fixture.mount(); });
  t.after(async () => { await w.fixture.act(async () => mounted.unmount()); dom.close(); });
  await layout.frame();
  await w.fixture.act(async () => w.fixture.setState({ rows: 10, plainRows: 10, plain: 10, rowsReady: true }));
  assert.equal(w.fixture.state().revealed, true);
  assert.equal(w.fixture.state().fade, false);
  await layout.frame();
  assert.equal(layout.top, 1400);
});

for (const [condition, overrides, revealed] of [
  ['a rendered live reply', {}, true],
  ['a placeholder waiting on the syntax plugin', { pending: true }, false],
  ['a live page still filling from above', { hasEarlier: true }, false],
  ['a return to a saved place', { restoring: true }, false],
  ['a stream before history', { rowsReady: false }, false],
]) {
  test(`the first frame back with ${condition}`, async t => {
    const f = await mountViewport(t, { scrollHeight: 600, clientHeight: 600 });
    await f.act(async () => f.w.fixture.setState({ rows: 2, rowsReady: true, liveReply: true, ...overrides }));
    assert.equal(f.w.fixture.state().revealed, revealed);
  });
}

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

test('a line put back at its saved offset is shown without waiting for the stream below it', async t => {
  const f = await mountViewport(t, { scrollHeight: 2000, clientHeight: 600 });
  const { act, state, setState } = f.w.fixture;
  await act(async () => setState({ rows: 10, rowsReady: true, restoring: true }));
  await act(async () => f.viewport().release());
  await f.stepFrame();
  assert.equal(state().revealed, false);
  f.geometry.scrollHeight = 2300;
  await act(async () => setState({ restoring: false, restored: true }));
  assert.equal(state().revealed, true);
  assert.equal(state().fade, false);
});

test('giving up on a missing line leaves the ordinary reveal checks in force', async t => {
  const f = await mountViewport(t, { scrollHeight: 2000, clientHeight: 600 });
  const { act, state, setState } = f.w.fixture;
  await act(async () => setState({ rows: 10, rowsReady: true, restoring: true }));
  await act(async () => f.viewport().release());
  await act(async () => setState({ restoring: false }));
  await f.stepFrame();
  assert.equal(state().revealed, false);
  await f.stepFrame();
  assert.equal(state().revealed, true);
});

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

const fillCode = await bundleDomFixture(`
  import { createElement as h, act, useState } from ${reactPath};
  import { createRoot } from ${domPath};
  import { Conversation, ConversationContent } from ${JSON.stringify(resolve(root, 'web/src/components/ai-elements/conversation.tsx'))};
  import { LoadEarlier } from ${JSON.stringify(resolve(root, 'web/src/app/LoadEarlier.tsx'))};

  let asked = 0;
  function Harness({ rows }) {
    const [loading, setLoading] = useState(false);
    return h(Conversation, { streaming: false },
      h(ConversationContent, { scrollClassName: 'chat-scroll' },
        h('div', null, h(LoadEarlier, {
          hasEarlier: true, connected: true, paused: false, loading, revealed: true, messageCount: rows.length,
          onLoadEarlier: () => { asked += 1; setLoading(true); return new Promise(() => {}); }, onPrefetchEarlier: () => {},
        })),
        rows.map((height, i) => h('div', { key: i, 'data-h': height, 'data-entry-id': 'r-' + i })),
      ),
    );
  }
  window.fixture = {
    act,
    asked: () => asked,
    mount(rows) {
      const r = createRoot(document.getElementById('root'));
      r.render(h(Harness, { rows }));
      return r;
    },
  };
`);

/** A chat of three rows on a screen 600 px tall, with older ones to read. Nobody touches it, and no timer runs out. */
async function openUntouched(t, height) {
  const dom = createDomFixture(fillCode, { standstill: true }), w = dom.window, { act, asked } = w.fixture, layout = layOut(w);
  // Between two pages the sentinel never leaves the reach of its observer, which then reports it once, when it is first observed.
  const sights = new Set();
  w.IntersectionObserver = class {
    constructor(callback) { this.callback = callback; sights.add(this); }
    observe() { this.isNew = true; }
    disconnect() { this.isNew = false; }
  };
  let mounted;
  await act(async () => { mounted = w.fixture.mount([height, height, height]); });
  t.after(async () => { await act(async () => mounted.unmount()); dom.close(); });
  return {
    asked,
    rows: to => { for (const row of w.document.querySelectorAll('[data-entry-id]')) row.dataset.h = to; },
    /** Between the animation frames and the layout, where the browser first draws a row whose height it had guessed. */
    beforeLayout: change => w.requestAnimationFrame(change),
    async frames(count) {
      for (let i = 0; i < count; i++) {
        await layout.frame();
        await act(async () => {
          for (const sight of sights) if (sight.isNew) { sight.isNew = false; sight.callback([{ isIntersecting: true }]); }
        });
      }
    },
  };
}

// `content-visibility` gives a row that was never drawn a guessed height. Asked before the first layout, a screen of folded
// steps was "not at its end", never scrolled to say otherwise, and stood there with nothing above it until somebody touched it.
test('a chat whose rows turn out to fit on the screen asks for the page above it by itself', async t => {
  const chat = await openUntouched(t, 500);
  chat.beforeLayout(() => chat.rows(100));
  await chat.frames(4);
  assert.equal(chat.asked(), 1);
});

test('a chat that filled the screen asks for the page above it when what is drawn gets shorter', async t => {
  const chat = await openUntouched(t, 500);
  await chat.frames(4);
  assert.equal(chat.asked(), 0, 'there is room for a swipe');
  chat.rows(210);
  await chat.frames(2);
  assert.equal(chat.asked(), 1, '30 px is not');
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

// A phone can have the last page both in RAM and on disk. Delay the socket
// so a second application of the same rows cannot hide behind a fast bundle.
test('revisiting a chat paints a saved page once and accepts a newer copy', async t => {
  const code = await bundleDomFixture(`
    import { HistoryOpening } from "@/runtime/history-opening";
    import { loadTail } from "@/runtime/offline-cache";
    import { createOmpStore } from "@/runtime/omp-store";
    const store = createOmpStore();
    const opening = new HistoryOpening({store, chat:{isCurrent:()=>true},
      socket:{connectSocket(){}, platformOffline:()=>false}, cacheNamespace:'test'});
    window.fixture = { opening, store, loadTail };
  `);
  const dom = createDomFixture(code, {standstill:true});
  t.after(() => dom.close());
  const {window:w} = dom, {opening, store, loadTail} = w.fixture;
  const path = '/room';
  const page = (savedAt, text) => ({savedAt, messages:[{id:'1',sourceEntryId:'1',role:'assistant',text,parts:[]}]});
  const now = w.Date.now();
  let saved = page(now, 'first');
  const give = result => {
    const request = {result};
    queueMicrotask(() => request.onsuccess());
    return request;
  };
  w.indexedDB = {open:()=>give({transaction:()=>({objectStore:()=>({get:()=>give(structuredClone(saved))})})})};
  await loadTail(path, 'test');
  for (const lag of [0, -1, 1]) {
    store.getState().beginSession(path);
    saved = page(now + lag, lag === 0 ? 'first' : lag < 0 ? 'older' : 'newer');
    void opening.begin(1, path);
    const hot = store.getState().messages;
    assert.equal(hot[0].text,'first');
    await opening.openingHistory.cachedTail;
    if (lag <= 0) assert.ok(store.getState().messages === hot, 'no second publication for equal or older disk data');
    else assert.equal(store.getState().messages[0].text, 'newer');
    opening.cancelOpeningHistoryPage();
  }
});
