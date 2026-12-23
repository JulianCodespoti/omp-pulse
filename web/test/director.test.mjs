import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
const src = path => JSON.stringify(resolve(root, 'web/src', path));

const code = await bundleDomFixture(`
  import { act, createElement as h } from ${JSON.stringify(require.resolve('react'))};
  import { createRoot } from ${JSON.stringify(require.resolve('react-dom/client'))};
  import { DirectorScope, useDirector, useDirectorDestination } from ${src('app/director/DirectorScope.tsx')};
  import {
    DOT_ACCENTS,
    dotAccentStyle,
    fleetSubtitle,
    isDirectorSessionPath,
  } from ${src('app/director/director-state.ts')};
  import { DotActionCard, isDirectorToolPart } from ${src('app/director/DotActionCard.tsx')};
  import { MainTabBar } from ${src('app/nav/MainTabBar.tsx')};
  import { captureReply } from ${src('app/director/source.ts')};
  import { writePairingToken } from ${src('platform/browser-storage.ts')};
  import { NativeUpgradeBoundary } from ${src('app/NativeUpgradeBoundary.tsx')};

  function Host({ origin, extra }) {
    window.director = useDirector();
    useDirectorDestination(origin && { origin, insert: () => null });
    return extra ? extra() : null;
  }

  window.fixture = {
    act,
    DOT_ACCENTS,
    dotAccentStyle,
    fleetSubtitle,
    isDirectorSessionPath,
    isDirectorToolPart,
    captureReply,
    writePairingToken,
    mount({ origin = null, onEnterDirector, onOpenChat, directorActive = false, extra = null } = {}) {
      const view = createRoot(document.getElementById('root'));
      const render = (props = {}) =>
        view.render(
          h(
            DirectorScope,
            {
              directorActive: props.directorActive ?? directorActive,
              onEnterDirector: props.onEnterDirector ?? onEnterDirector,
              onOpenChat: props.onOpenChat ?? onOpenChat,
            },
            h(Host, { origin: 'origin' in props ? props.origin : origin, extra: props.extra ?? extra }),
          ),
        );
      render();
      return { render, unmount: () => view.unmount() };
    },
    renderActionCard(part, { live = false, onOpenChat } = {}) {
      const view = createRoot(document.getElementById('root'));
      view.render(
        h(
          DirectorScope,
          { onOpenChat },
          h(DotActionCard, { part, live }),
        ),
      );
      return { unmount: () => view.unmount() };
    },
    renderTabBar(props) {
      // Two chats with finished work, one of them approved.
      const finished = (n, toCheck) => ({ notificationId: 'd-' + n, kind: 'agent_end', sessionPath: '/' + n, title: '', body: '', at: n, arrivedAt: n, read: false, dismissed: false, toCheck });
      const inbox = { phase: 'ready', daemonId: 'd', items: [finished(1, true), finished(2, false)], pending: new Map(), canMutate: true };
      const store = { sessions: [] };
      const tabBarController = {
        notificationInbox: { subscribe: () => () => {}, getSnapshot: () => inbox, view: () => ({ visible: [], unread: 0 }) },
        getStore: () => ({ subscribe: () => () => {}, getState: () => store, getInitialState: () => store }),
      };
      const view = createRoot(document.getElementById('root'));
      view.render(
        h(
          DirectorScope,
          { onEnterDirector: props.onEnterDirector },
          h(MainTabBar, { controller: tabBarController, ...props }),
        ),
      );
      return { unmount: () => view.unmount() };
    },
    renderUpgradeBoundary(sessionPath) {
      const view = createRoot(document.getElementById('root'));
      view.render(
        h(
          NativeUpgradeBoundary,
          { token: 'tok', sessionPath, onBack: () => {} },
          h('div', { 'data-testid': 'upgrade-child' }, 'Director ready'),
        ),
      );
      return { unmount: () => view.unmount() };
    },
  };
`);

function mockFetch(w, handler) {
  const calls = [];
  w.fetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), method, body, headers: init.headers || {} });
    const res = await handler({ url: String(url), method, body });
    return {
      ok: (res.status ?? 200) >= 200 && (res.status ?? 200) < 300,
      status: res.status ?? 200,
      headers: { get: () => res.etag },
      async text() {
        return JSON.stringify(res.body ?? { ok: true });
      },
    };
  };
  return calls;
}

async function createEnv(t) {
  const dom = createDomFixture(code);
  const w = dom.window;
  const f = w.fixture;
  w.Element.prototype.getAnimations = () => [];
  w.HTMLElement.prototype.scrollIntoView = () => {};
  f.writePairingToken('test-token-1');
  t.after(() => {
    try {
      assert.deepEqual(dom.blocked, []);
    } finally {
      dom.close();
    }
  });
  return { dom, w, f, act: f.act };
}

test('director path detection and fleet subtitle formatting', async (t) => {
  const { f } = await createEnv(t);
  assert.equal(f.isDirectorSessionPath('/tmp/sessions/.pulse-director/2026_abc.jsonl'), true);
  assert.equal(f.isDirectorSessionPath('C:\\sessions\\.pulse-director\\dir.jsonl'), true);
  assert.equal(f.isDirectorSessionPath('/tmp/sessions/--repo--/chat.jsonl'), false);
  assert.equal(f.isDirectorSessionPath(null), false);

  assert.equal(f.fleetSubtitle({ total: 8, running: 2, awaiting: 1 }, true, 'Checking chats…'), 'Checking chats…');
  assert.equal(f.fleetSubtitle({ total: 8, running: 2, awaiting: 1 }, false), '1 needs you · 2 running');
  assert.equal(f.fleetSubtitle({ total: 8, running: 0, awaiting: 0 }, false), 'Ready');
  assert.equal(f.fleetSubtitle({ total: 0, running: 0, awaiting: 0 }, false), 'Ready');

  assert.equal(f.DOT_ACCENTS.length, 7);
  const violet = f.dotAccentStyle('violet');
  assert.equal(violet['--dot-accent'], '#7c3aed');
});

test('DirectorScope bootstraps persistent session, hands off quoted reply context, resets and opens target chats', async (t) => {
  const { w, f, act } = await createEnv(t);
  const calls = mockFetch(w, ({ url, method }) => {
    if (url === '/api/director/session' && method === 'GET') {
      return {
        body: {
          ok: true,
          sessionPath: '/sessions/.pulse-director/existing.jsonl',
          exists: true,
          running: false,
          model: 'claude',
          fleet: { total: 5, running: 2, awaiting: 1 },
        },
      };
    }
    if (url === '/api/director/session' && method === 'POST') {
      return {
        body: {
          ok: true,
          sessionPath: '/sessions/.pulse-director/ensured.jsonl',
          created: false,
          running: false,
          model: 'claude',
          fleet: { total: 5, running: 2, awaiting: 1 },
        },
      };
    }
    if (url === '/api/director/reset' && method === 'POST') {
      return {
        body: {
          ok: true,
          sessionPath: '/sessions/.pulse-director/fresh.jsonl',
          created: true,
          running: false,
          model: 'claude',
          fleet: { total: 5, running: 2, awaiting: 1 },
        },
      };
    }
    return { status: 404, body: { error: 'not found' } };
  });

  const entered = [];
  const openedChats = [];
  const origin = { path: '/sessions/--app--/chat-a.jsonl', id: 'a', title: 'Payments API', visit: {} };
  let view;
  await act(async () => {
    view = f.mount({
      origin,
      directorActive: true,
      onEnterDirector: (p) => entered.push(p),
      onOpenChat: (p) => openedChats.push(p),
    });
  });

  assert.equal(w.director.sessionPath, '/sessions/.pulse-director/existing.jsonl');
  assert.deepEqual(JSON.parse(JSON.stringify(w.director.fleet)), { total: 5, running: 2, awaiting: 1 });

  // "Discuss with Director" navigates into Director and attaches quoted context once.
  const source = { id: 'm1', text: 'Timeout retry bug in checkout', images: [], missing: false };
  await act(async () => {
    w.director.open(source);
  });
  assert.equal(entered.at(-1), '/sessions/.pulse-director/existing.jsonl');
  assert.equal(w.director.pendingContext.origin.title, 'Payments API');
  assert.equal(w.director.pendingContext.source.text, 'Timeout retry bug in checkout');

  // A send that is saved uses up its own quote, never one attached meanwhile.
  const sent = w.director.pendingContext;
  await act(async () => w.director.open({ ...source, text: 'A newer question' }));
  await act(async () => w.director.clearPendingContext(sent));
  assert.equal(w.director.pendingContext.source.text, 'A newer question');
  await act(async () => w.director.clearPendingContext(w.director.pendingContext));
  assert.equal(w.director.pendingContext, null);

  // Reset creates a fresh Director session and navigates to it.
  let freshPath;
  await act(async () => {
    freshPath = await w.director.resetSession();
  });
  assert.equal(freshPath, '/sessions/.pulse-director/fresh.jsonl');
  assert.equal(w.director.sessionPath, '/sessions/.pulse-director/fresh.jsonl');
  assert.equal(entered.at(-1), '/sessions/.pulse-director/fresh.jsonl');

  // openChat routes cleanly out of Director into the requested coding chat.
  await act(async () => {
    w.director.openChat('/sessions/--app--/chat-b.jsonl');
  });
  assert.deepEqual(openedChats, ['/sessions/--app--/chat-b.jsonl']);
  assert.ok(calls.some((c) => c.url === '/api/director/reset' && c.method === 'POST'));

  await act(async () => view.unmount());
});

test('DotActionCard renders cross-chat actions and jumps directly to the target chat', async (t) => {
  const { w, f, act } = await createEnv(t);
  mockFetch(w, () => ({ body: { ok: true, sessionPath: null, exists: false, running: false, model: '', fleet: { total: 0, running: 0, awaiting: 0 } } }));

  const jumped = [];
  const part = {
    kind: 'tool',
    callId: 'call-1',
    name: 'pulse_send_message',
    args: {
      sessionPath: '/sessions/--repo--/payments.jsonl',
      chatTitle: 'Payments API',
      message: 'Add an idempotency test for double charges.',
      delivery: 'steer',
    },
    state: 'ok',
    output: 'Sent to Payments API (sent, steer)',
  };

  assert.equal(f.isDirectorToolPart(part), true);
  assert.equal(f.isDirectorToolPart({ kind: 'tool', name: 'bash' }), false);

  let view;
  await act(async () => {
    view = f.renderActionCard(part, { onOpenChat: (p) => jumped.push(p) });
  });

  const card = w.document.querySelector('[data-testid="dot-action-card"]');
  assert.ok(card);
  assert.equal(card.dataset.tool, 'pulse_send_message');
  assert.equal(card.dataset.status, 'done');
  assert.match(card.textContent, /Sent to Payments API/);
  assert.match(card.textContent, /Add an idempotency test/);

  const openBtn = w.document.querySelector('[data-testid="dot-action-open"]');
  assert.ok(openBtn);
  await act(async () => openBtn.click());
  assert.deepEqual(jumped, ['/sessions/--repo--/payments.jsonl']);

  await act(async () => view.unmount());
});

test('MainTabBar renders Chats, the count to check and the Director orb, and hides when keyboard is open', async (t) => {
  const { w, f, act } = await createEnv(t);
  mockFetch(w, () => ({ body: { ok: true, sessionPath: null, exists: false, running: false, model: '', fleet: { total: 0, running: 0, awaiting: 0 } } }));

  const events = [];
  let view;
  await act(async () => {
    view = f.renderTabBar({
      activeTab: 'director',
      hidden: false,
      onSelectChats: () => events.push('chats'),
      onSelectDirector: () => events.push('director'),
      onEnterDirector: () => events.push('enter-director'),
    });
  });

  assert.ok(w.document.querySelector('[data-testid="main-tab-bar"]'));
  assert.equal(w.document.querySelector('[data-testid="tab-director"]').getAttribute('aria-current'), 'page');
  assert.ok(w.document.querySelector('[data-testid="tab-director"] [data-testid="dot-orb"]'));
  assert.equal(w.document.querySelector('[data-testid="tab-to-check"]').getAttribute('aria-label'), 'To check, 1 finished');

  await act(async () => w.document.querySelector('[data-testid="tab-chats"]').click());
  await act(async () => w.document.querySelector('[data-testid="tab-director"]').click());
  assert.deepEqual(events, ['chats', 'enter-director']);
  await act(async () => view.unmount());

  await act(async () => {
    view = f.renderTabBar({
      activeTab: 'chats',
      hidden: true,
      onSelectChats: () => {},
      onSelectDirector: () => {},
    });
  });
  assert.equal(w.document.querySelector('[data-testid="main-tab-bar"]'), null);
  await act(async () => view.unmount());
});

test('captureReply excludes tool output, thinking, image addresses and pixels from another reply', async (t) => {
  const { w, f } = await createEnv(t);
  const box = w.document.createElement('div');
  box.dataset.replyId = 'different';
  box.innerHTML = '<button data-testid="image-open"><img src="data:image/png;base64,aaaa"></button>';
  w.document.body.append(box);
  const reply = {
    id: 'this',
    text: 'See ![sidebar](https://example.invalid/screen.jpg?secret) and <img src="data:image/png;base64,abc">',
    parts: [{ kind: 'image' }, { kind: 'tool', output: 'secret' }, { kind: 'thinking', text: 'secret' }],
  };
  assert.deepEqual(JSON.parse(JSON.stringify(f.captureReply(reply, box))), {
    id: 'this',
    text: 'See [Image: sidebar] and [Image]',
    missing: true,
    images: [],
  });
});

test('NativeUpgradeBoundary never hangs on null or Director session paths', async (t) => {
  const { w, f, act } = await createEnv(t);
  for (const sessionPath of [null, '/sessions/.pulse-director/2026_abc.jsonl']) {
    let view;
    await act(async () => {
      view = f.renderUpgradeBoundary(sessionPath);
    });
    assert.equal(w.document.querySelector('[data-testid="upgrade-child"]')?.textContent, 'Director ready');
    assert.equal(w.document.body.textContent.includes('Bringing over your saved work'), false);
    await act(async () => view.unmount());
  }
});

test('a conditional Director refresh retains state on 304 and coalesces overlapping checks', async t => {
  const {w, f, act} = await createEnv(t);
  const calls = mockFetch(w, () => calls.length === 1 ? {etag:'"snapshot"', body:{ok:true, fleet:{total:25,running:1,awaiting:0}}} : {status:304});
  let view;
  await act(async () => { view = f.mount({directorActive:true}); });
  const fleet = w.director.fleet;
  assert.equal(fleet.running, 1);
  await act(async () => { await Promise.all([w.director.refresh(), w.director.refresh()]); });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].headers['If-None-Match'], '"snapshot"');
  assert.equal(w.director.fleet, fleet);
  await act(async () => view.unmount());
});
