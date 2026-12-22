import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
const code = await bundleDomFixture(`
  import { createElement as h, act, useState } from ${JSON.stringify(require.resolve('react'))};
  import { createRoot } from ${JSON.stringify(require.resolve('react-dom/client'))};
  import { Notices, showToast, showBanner, clearBanner } from ${JSON.stringify(resolve(root, 'web/src/app/Notices.tsx'))};
  import { SidePanel } from ${JSON.stringify(resolve(root, 'web/src/app/nav/SidePanel.tsx'))};
  import { ExtensionFeedback } from ${JSON.stringify(resolve(root, 'web/src/app/chat/ExtensionFeedback.tsx'))};
  import { CompactPill } from ${JSON.stringify(resolve(root, 'web/src/app/chat/CompactPill.tsx'))};
  import {
    EMPTY_EXTENSION_FEEDBACK,
    reduceExtensionFeedback,
    dismissExtensionNotice,
    dismissExtensionStatus,
    dismissExtensionWidget,
    expireExtensionNotices,
  } from ${JSON.stringify(resolve(root, 'web/src/runtime/extension-feedback.ts'))};

  const drawerChanges = [];
  const reader={current:null};
  let setFeedbackState, setCompactPhase;
  function App() {
    const [leftOpen, setLeftOpen] = useState(false);
    const [rightOpen, setRightOpen] = useState(false);
    const [feedback, setFeedback] = useState(EMPTY_EXTENSION_FEEDBACK);
    const [phase, setPhase] = useState(null);
    const [hiddenPhase, setHiddenPhase] = useState(null);
    setFeedbackState = setFeedback;
    setCompactPhase = (next) => { setHiddenPhase(null); setPhase(next); };
    return h('div', null,
      h(Notices),
      h(SidePanel, {
        open: leftOpen,
        onOpenChange: (next) => { drawerChanges.push(['left', next]); setLeftOpen(next); },
        label: 'Sessions',
        swipeOpen: true,
        side: 'left',
        testId: 'left-drawer',
        keepMounted: true,
      }, h('p', null, 'sessions')),
      h(SidePanel, {
        open: rightOpen,
        onOpenChange: (next) => { drawerChanges.push(['right', next]); setRightOpen(next); },
        label: 'Workspace',
        swipeOpen: true,
        side: 'right',
        testId: 'right-drawer',
        keepMounted: true,
      }, h('p', null, 'workspace')),
      h(ExtensionFeedback, {
        feedback, reader,
        onDismissNotice: (id) => setFeedback((cur) => dismissExtensionNotice(cur, id)),
        onDismissStatus: (key) => setFeedback((cur) => dismissExtensionStatus(cur, key)),
        onDismissWidget: (key) => setFeedback((cur) => dismissExtensionWidget(cur, key)),
      }),
      h('button', {id:'open-reader', onClick:()=>reader.current.open()}),
      h(CompactPill, {
        phase: phase === hiddenPhase ? null : phase,
        offer: null,
        onCompact: () => {},
        onDismissOutcome: () => setHiddenPhase(phase),
      }),
    );
  }
  window.fixture = {
    act,
    drawerChanges,
    showToast,
    showBanner,
    clearBanner,
    receiveFeedback: (event, now = 1000) => setFeedbackState((cur) => reduceExtensionFeedback(cur, event, 'ns', '/s', now)),
    expireFeedback: (now) => setFeedbackState((cur) => expireExtensionNotices(cur, now)),
    setCompactPhase: (next) => setCompactPhase(next),
    mount: () => { const r = createRoot(document.getElementById('root')); r.render(h(App)); return r; },
  };
`);

function touchEvent(w, type, x, y = 80) {
  const event = new w.Event(type, { bubbles: true });
  Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : [{ clientX: x, clientY: y }] });
  return event;
}

function pointerEvent(w, type, x, y = 80, timeStamp = 10) {
  const event = new w.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'pointerId', { value: 1 });
  Object.defineProperty(event, 'pointerType', { value: 'touch' });
  Object.defineProperty(event, 'button', { value: 0 });
  Object.defineProperty(event, 'clientX', { value: x });
  Object.defineProperty(event, 'clientY', { value: y });
  Object.defineProperty(event, 'timeStamp', { value: timeStamp });
  return event;
}

async function mountFixture(t) {
  const dom = createDomFixture(code), w = dom.window, f = w.fixture;
  Object.defineProperty(w, 'innerWidth', { configurable: true, value: 400 });
  w.requestAnimationFrame = (fn) => w.setTimeout(() => fn(w.performance.now()), 0);
  w.Element.prototype.setPointerCapture = () => {};
  w.Element.prototype.getAnimations = () => [];
  let mounted;
  const act = async (cb) => {
    await f.act(async () => { await cb?.(); });
    await f.act(async () => { await new Promise((r) => w.setTimeout(r, 20)); });
  };
  await act(() => { mounted = f.mount(); });
  t.after(async () => { await f.act(async () => { f.clearBanner(); mounted.unmount(); }); dom.close(); });
  return { w, f, act };
}

test('swiping a reply-ready toast sideways dismisses the toast without opening either SidePanel drawer', async (t) => {
  const { w, f, act } = await mountFixture(t);
  f.drawerChanges.length = 0;

  await act(() => {
    f.showToast('Reply ready', 'success', { label: 'Open', onClick: () => {} }, { title: 'Fix build', durationMs: 10_000, dismissible: true });
  });

  const toast = w.document.querySelector('[data-slot="toast"]');
  assert.ok(toast, 'reply-ready toast rendered');
  assert.ok(toast.querySelector('[aria-label="Dismiss notification"]'), 'reply-ready toast also exposes an explicit dismiss button');
  Object.defineProperty(toast, 'offsetWidth', { configurable: true, value: 320 });

  // Real mobile WebViews fire BOTH touchstart/touchmove AND pointerdown/pointermove.
  await act(() => {
    toast.dispatchEvent(touchEvent(w, 'touchstart', 200));
    toast.dispatchEvent(pointerEvent(w, 'pointerdown', 200, 80, 10));
    toast.dispatchEvent(touchEvent(w, 'touchmove', 140));
    toast.dispatchEvent(pointerEvent(w, 'pointermove', 140, 80, 30));
    toast.dispatchEvent(touchEvent(w, 'touchmove', 60));
    toast.dispatchEvent(pointerEvent(w, 'pointermove', 60, 80, 60));
    toast.dispatchEvent(touchEvent(w, 'touchend', 60));
    toast.dispatchEvent(pointerEvent(w, 'pointerup', 60, 80, 65));
  });

  // Neither left nor right drawer may claim a swipe that started on a toast.
  assert.deepEqual(Array.from(f.drawerChanges), []);
  assert.equal(w.document.querySelector('[data-testid="left-drawer"]').hidden, true);
  assert.equal(w.document.querySelector('[data-testid="right-drawer"]').hidden, true);

  await act(() => new Promise((r) => w.setTimeout(r, 400)));
  assert.equal(w.document.querySelector('[data-slot="toast"]'), null, 'swiped toast exited cleanly');
});

test('swiping a persistent app banner sideways or up dismisses it without opening drawers', async (t) => {
  const { w, f, act } = await mountFixture(t);
  f.drawerChanges.length = 0;

  await act(() => {
    f.showBanner('A new version is ready.', 'info', { label: 'Update', onClick: () => {} });
  });

  const banner = w.document.querySelector('[data-testid="app-banner"]');
  assert.ok(banner, 'banner rendered');
  const host = banner.closest('[data-slot="banner"]') ?? banner;
  Object.defineProperty(host, 'offsetWidth', { configurable: true, value: 320 });

  await act(() => {
    host.dispatchEvent(touchEvent(w, 'touchstart', 180));
    host.dispatchEvent(pointerEvent(w, 'pointerdown', 180, 80, 10));
    host.dispatchEvent(touchEvent(w, 'touchmove', 250));
    host.dispatchEvent(pointerEvent(w, 'pointermove', 250, 80, 40));
    host.dispatchEvent(touchEvent(w, 'touchmove', 310));
    host.dispatchEvent(pointerEvent(w, 'pointermove', 310, 80, 70));
    host.dispatchEvent(touchEvent(w, 'touchend', 310));
    host.dispatchEvent(pointerEvent(w, 'pointerup', 310, 80, 75));
  });

  assert.deepEqual(Array.from(f.drawerChanges), []);
  await act(() => new Promise((r) => w.setTimeout(r, 450)));
  assert.equal(w.document.querySelector('[data-testid="app-banner"]'), null, 'swiped banner dismissed');
});

test('extension/hook notices, statuses, and widgets can be dismissed and stay dismissed across snapshot replays until updated', async (t) => {
  const { w, f, act } = await mountFixture(t);
  const warnNotice = { type: 'extension_ui_request', id: 'hook-warn-1', method: 'notify', message: 'subagent-spawn-log: EACCES', notifyType: 'warning' };
  const infoNotice = { type: 'extension_ui_request', id: 'hook-info-1', method: 'notify', message: 'Hook loaded', notifyType: 'info' };
  const statusFrame = { type: 'extension_ui_request', id: 's-1', method: 'setStatus', statusKey: 'lint', statusText: 'Lint hook: 2 warnings' };
  const widgetFrame = { type: 'extension_ui_request', id: 'w-1', method: 'setWidget', widgetKey: 'Hook summary', widgetLines: ['line 1'], widgetPlacement: 'belowEditor' };

  await act(() => {
    f.receiveFeedback(warnNotice, 1000);
    f.receiveFeedback(infoNotice, 1000);
    f.receiveFeedback(statusFrame, 1000);
    f.receiveFeedback(widgetFrame, 1000);
  });

  assert.match(w.document.body.textContent, /subagent-spawn-log: EACCES/);
  assert.doesNotMatch(w.document.body.textContent, /Hook loaded|Lint hook|Hook summary/);
  assert.equal(w.document.querySelectorAll('[data-testid="extension-notice"]').length, 1);
  await act(() => w.document.querySelector('[data-testid="extension-notice"] [aria-label="Dismiss notice"]').click());
  assert.doesNotMatch(w.document.body.textContent, /subagent-spawn-log: EACCES/);

  // Dismissing the warning must not promote routine information into the dock.
  assert.doesNotMatch(w.document.body.textContent, /Hook loaded/);
  await act(() => f.expireFeedback(10_000));
  assert.doesNotMatch(w.document.body.textContent, /Hook loaded/);

  await act(() => w.document.getElementById('open-reader').click());
  assert.match(w.document.body.textContent, /Lint hook: 2 warnings/);
  assert.match(w.document.body.textContent, /Hook summary/);
  await act(() => w.document.querySelector('[aria-label="Dismiss status lint"]').click());
  assert.doesNotMatch(w.document.body.textContent, /Lint hook: 2 warnings/);

  await act(() => w.document.querySelector('[aria-label="Dismiss widget Hook summary"]').click());
  assert.doesNotMatch(w.document.body.textContent, /Hook summary/);

  // Snapshot replay carrying the identical frames must NOT resurrect dismissed items!
  await act(() => {
    f.receiveFeedback({ type: 'extension_ui_snapshot', requests: [infoNotice, warnNotice, statusFrame, widgetFrame] }, 11_000);
  });
  assert.match(w.document.querySelector('[data-testid="extension-sheet"]').textContent, /No extension updates/);
  assert.equal(w.document.querySelector('[data-testid="extension-notice"]'), null);

  // A genuinely changed status text or widget body with the same key DOES appear again.
  await act(() => {
    f.receiveFeedback({ ...statusFrame, id: 's-2', statusText: 'Lint hook: 0 warnings' }, 12_000);
    f.receiveFeedback({ ...widgetFrame, id: 'w-2', widgetLines: ['line 1', 'line 2'] }, 12_000);
  });
  assert.match(w.document.body.textContent, /Lint hook: 0 warnings/);
  assert.match(w.document.body.textContent, /Hook summary/);
});

test('CompactPill refused and failed outcomes expose a dismiss button', async (t) => {
  const { w, f, act } = await mountFixture(t);
  await act(() => f.setCompactPhase({ kind: 'refused', path: '/s', text: 'Nothing to compact' }));
  assert.match(w.document.body.textContent, /Nothing to compact/);
  const dismiss = w.document.querySelector('[data-testid="compact-pill-dismiss"]');
  assert.ok(dismiss, 'refused compact pill has a dismiss button');
  await act(() => dismiss.click());
  assert.equal(w.document.querySelector('[data-testid="compact-pill"]'), null);
});
