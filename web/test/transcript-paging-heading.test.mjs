import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

// LoadEarlier and LoadLater page only in the reader's heading. In a tool-heavy
// chat the bounded window renders short enough that both sentinels sit inside
// their preload distances at once; when either loader could fire, each page
// one loaded pushed the other end out of the window and the other loader
// loaded it straight back, for seconds after a single flick.
const require = createRequire(resolve(root, 'web/package.json'));
const reactPath = JSON.stringify(require.resolve('react'));
const domPath = JSON.stringify(require.resolve('react-dom/client'));

const code = await bundleDomFixture(`
  import { createElement as h, act } from ${reactPath};
  import { createRoot } from ${domPath};
  import { Conversation, ConversationContent } from ${JSON.stringify(resolve(root, 'web/src/components/ai-elements/conversation.tsx'))};
  import { LoadEarlier } from ${JSON.stringify(resolve(root, 'web/src/app/LoadEarlier.tsx'))};
  import { LoadLater } from ${JSON.stringify(resolve(root, 'web/src/app/LoadLater.tsx'))};
  const calls = { earlier: 0, later: 0, warmed: 0 };
  function Harness() {
    return h(Conversation, { streaming: false },
      h(ConversationContent, { scrollClassName: 'chat-scroll' },
        h(LoadEarlier, { hasEarlier: true, paused: false, loading: false, revealed: true, messageCount: 12,
          onPrefetchEarlier: () => { calls.warmed += 1; },
          onLoadEarlier: () => { calls.earlier += 1; return true; } }),
        Array.from({ length: 12 }, (_, i) => h('div', { key: i, 'data-entry-id': 'r-' + i }, 'row ' + i)),
        h(LoadLater, { hasLater: true, cursor: 500, paused: false,
          onLoadLater: () => { calls.later += 1; return true; } }),
      ),
    );
  }
  window.fixture = { act, calls, mount: () => { const r = createRoot(document.getElementById('root')); r.render(h(Harness)); return r; } };
`);

function touch(w, target, type, y) {
  const event = new w.Event(type, { bubbles: true, cancelable: true });
  event.touches = type === 'touchend' ? [] : [{ clientX: 100, clientY: y }];
  target.dispatchEvent(event);
}

test('the earlier and later loaders page only in the reader heading, so neither undoes the other', async (t) => {
  const dom = createDomFixture(code), w = dom.window, { act, calls } = w.fixture;
  w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  let idle;
  w.requestIdleCallback = (run) => { idle = run; return 1; };
  w.cancelIdleCallback = () => { idle = undefined; };
  const observers = [];
  w.IntersectionObserver = class {
    constructor(cb) { this.cb = cb; this.targets = []; observers.push(this); }
    observe(el) { this.targets.push(el); }
    disconnect() { this.targets = []; }
  };
  let mounted;
  await act(async () => { mounted = w.fixture.mount(); });
  t.after(async () => { await act(async () => mounted.unmount()); dom.close(); });
  const scroller = w.document.querySelector('.chat-scroll');
  const content = scroller.firstElementChild;
  // A short window: both sentinels are in range, as in a tool-heavy chat.
  Object.defineProperties(scroller, { scrollHeight: { get: () => 1400 }, clientHeight: { get: () => 800 } });
  scroller.scrollTo = () => {};
  scroller.scrollTop = 600;
  // Less than PRELOAD_PX above the fold, but the viewport is already full.
  // A callback that mounts these rows drops frames on every short chat open.
  await act(async () => { idle(); });
  assert.equal(calls.warmed, 1);
  assert.equal(calls.earlier, 0, 'a speculative read never mounts older rows');
  scroller.scrollTop = 300;
  const bothInRange = () => act(async () => {
    for (const io of observers) if (io.targets.length > 0) io.cb([{ isIntersecting: true }]);
  });
  const settle = () => act(async () => { await new Promise((done) => w.setTimeout(done, 5)); });

  // Before any input (the opening fill) only the earlier loader may page.
  await bothInRange();
  assert.equal(calls.later, 0, 'no heading yet: nothing loads below');

  // Heading up: older history, never the newer rows the page just pushed out.
  const earlierBefore = calls.earlier;
  await act(async () => { scroller.dispatchEvent(new w.WheelEvent('wheel', { deltaY: -200, bubbles: true })); });
  await bothInRange();
  await settle();
  assert.ok(calls.earlier > earlierBefore, 'heading up pages earlier');
  assert.equal(calls.later, 0, 'heading up never pages later');

  // Heading down: the later loader pages at once (its sentinel was already in
  // range, so its observer would not report again), the earlier one not at all.
  const earlierAtTurn = calls.earlier;
  await act(async () => { scroller.dispatchEvent(new w.WheelEvent('wheel', { deltaY: 200, bubbles: true })); });
  await bothInRange();
  await settle();
  assert.ok(calls.later >= 1, 'turning down pages later');
  assert.equal(calls.earlier, earlierAtTurn, 'heading down never pages earlier');

  // A touch that turns upward mid-drag pages earlier once, and only earlier.
  const laterAtTurn = calls.later;
  await act(async () => { touch(w, content, 'touchstart', 100); });
  assert.equal(calls.earlier, earlierAtTurn, 'a touch alone goes by the last heading (down)');
  await act(async () => { touch(w, content, 'touchmove', 140); });
  await settle();
  assert.equal(calls.earlier, earlierAtTurn + 1, 'the drag turning up pages earlier once');
  assert.equal(calls.later, laterAtTurn);
});
