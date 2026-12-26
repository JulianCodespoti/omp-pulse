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
    fleetSubtitle,
    isDirectorSessionPath,
  } from ${src('app/director/director-state.ts')};
  import { DotActionCard, isDirectorToolPart } from ${src('app/director/DotActionCard.tsx')};
  import { JobsPage, JobReportCard } from ${src('app/director/DirectorJobs.tsx')};
  import { jobReport } from ${src('app/director/jobs.ts')};
  import { MainTabBar } from ${src('app/nav/MainTabBar.tsx')};
  import { captureReply } from ${src('app/director/source.ts')};
  import { writePairingToken } from ${src('platform/browser-storage.ts')};
  import { seedDraft } from ${src('app/composer/use-draft.ts')};
  import { NativeUpgradeBoundary } from ${src('app/NativeUpgradeBoundary.tsx')};

  function Host({ origin, extra }) {
    window.director = useDirector();
    useDirectorDestination(origin && { origin, insert: () => null });
    return extra ? extra() : null;
  }

  window.fixture = {
    act,
    fleetSubtitle,
    isDirectorSessionPath,
    isDirectorToolPart,
    captureReply,
    writePairingToken,
    seedDraft,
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
    renderActionCard(part, { live = false, onOpenChat, onSend, onWarm } = {}) {
      const view = createRoot(document.getElementById('root'));
      view.render(
        h(
          DirectorScope,
          { onOpenChat, onSend, onWarm },
          h(DotActionCard, { part, live }),
        ),
      );
      return { unmount: () => view.unmount() };
    },
    renderJobs({ report, onOpenChat, onSend } = {}) {
      const view = createRoot(document.getElementById('root'));
      view.render(h(DirectorScope, { onOpenChat, onSend },
        report ? h(JobReportCard, { report: jobReport(report) }) : h(JobsPage, { active: true })));
      return { unmount: () => view.unmount() };
    },
    jobReport,
    renderTabBar(props) {
      const view = createRoot(document.getElementById('root'));
      view.render(
        h(
          DirectorScope,
          { onEnterDirector: props.onEnterDirector },
          h(MainTabBar, props),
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
      async json() {
        return JSON.parse(JSON.stringify(res.body ?? { ok: true }));
      },
    };
  };
  return calls;
}

async function createEnv(t, options) {
  const dom = createDomFixture(code, options);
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
  assert.equal(f.fleetSubtitle({ total: 8, running: 0, awaiting: 0 }, false), '');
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

test('MainTabBar renders Chats and Director, and hides when keyboard is open', async (t) => {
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
  assert.ok(w.document.querySelector('[data-testid="tab-director"] [data-testid="director-mark"]'));
  assert.equal(w.document.querySelector('[data-testid="tab-inbox"]'), null);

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

const daemon = { memory: { rules: [], changes: [], limit: 9000, used: 0 }, drafts: { drafts: [], score: { asked: 0, first: 0 } }, jobs: [] };
const answer = (state) => ({ url }) => {
  if (url === '/api/director/memory') return { body: { ok: true, ...state.memory } };
  if (url === '/api/director/drafts') return { body: { ok: true, ...state.drafts } };
  if (url === '/api/director/jobs') return { body: { ok: true, jobs: state.jobs } };
  return { status: 404, body: { error: 'not found' } };
};
const seen = (w, id) => w.document.querySelector(`[data-testid="${id}"]`);

test('a draft is sent whole to the chat the daemon named, once, and a replaced one cannot be', async (t) => {
  const { w, f, act } = await createEnv(t);
  const path = '/sessions/--repo--/payments.jsonl';
  const state = structuredClone(daemon);
  const draft = (id, text, fate, open = false) => ({ id, at: 1, session: path, title: 'Payments API', text, rules: [], outcome: { fate }, open });
  state.drafts.drafts = [draft('d2', 'Add the test\nand ship it', 'waiting', true), draft('d1', 'Add a test', 'redrafted')];
  mockFetch(w, answer(state));
  // The model named the chat by its title, and its text was cut in the stream.
  const part = (id) => ({ kind: 'tool', callId: id, name: 'pulse_draft_message', state: 'ok',
    args: { sessionPath: 'Payments API', message: 'Add the te' },
    output: `Shown to the user as draft ${id} for "Payments API". Not sent.\npath: ${path}` });

  const sent = [];
  let finish;
  let view;
  await act(async () => {
    view = f.renderActionCard(part('d2'), { onSend: (...args) => { sent.push(args); return new Promise((done) => { finish = done; }); } });
  });
  assert.equal(seen(w, 'director-draft-text').textContent, 'Add the test\nand ship it');
  await act(async () => { seen(w, 'director-draft-send').click(); seen(w, 'director-draft-send').click(); });
  await act(async () => finish());
  assert.deepEqual(sent, [[path, 'Add the test\nand ship it']]);
  assert.equal(seen(w, 'director-draft').dataset.fate, 'sent');
  assert.equal(seen(w, 'director-draft-send'), null);
  await act(async () => view.unmount());

  await act(async () => { view = f.renderActionCard(part('d1'), { onSend: async () => {} }); });
  assert.equal(seen(w, 'director-draft').dataset.fate, 'redrafted');
  assert.equal(seen(w, 'director-draft-send'), null);
  await act(async () => view.unmount());
});

test('a draft can still be sent after something else was written to its chat, and says so', async (t) => {
  const { w, f, act } = await createEnv(t);
  const path = '/sessions/--repo--/payments.jsonl';
  const state = structuredClone(daemon);
  const draft = (id, open) => ({ id, at: 1, session: path, title: 'Payments API', text: 'Ship it', rules: [], outcome: { fate: 'other', sent: 'Is it live?' }, open });
  state.drafts.drafts = [draft('d2', true), draft('d1', false)];
  mockFetch(w, answer(state));
  const show = async (id) => {
    let view;
    await act(async () => {
      view = f.renderActionCard({ kind: 'tool', callId: id, name: 'pulse_draft_message', state: 'ok', args: { message: 'Ship it' },
        output: `Shown to the user as draft ${id} for "Payments API". Not sent.\npath: ${path}` }, { onSend: async () => {} });
    });
    return view;
  };
  let view = await show('d2');
  assert.ok(seen(w, 'director-draft-send'));
  assert.ok(seen(w, 'director-draft-since'));
  await act(async () => view.unmount());
  view = await show('d1');
  assert.equal(seen(w, 'director-draft-send'), null, 'a newer draft took its place');
  await act(async () => view.unmount());
});

test('the agent of the newest unsent draft starts while the draft is on screen, and is asked for once a minute at most', async (t) => {
  const { dom, w, f, act } = await createEnv(t, { standstill: true });
  const at = (name) => `/sessions/--repo--/${name}.jsonl`;
  const state = structuredClone(daemon);
  const draft = (id, name, fate) => ({ id, at: 1, session: at(name), title: name, text: 'Ship it', rules: [], outcome: { fate }, open: fate === 'waiting' });
  state.drafts.drafts = [draft('d3', 'billing', 'sent'), draft('d2', 'payments', 'waiting'), draft('d1', 'search', 'waiting')];
  mockFetch(w, answer(state));
  const part = (id, name) => ({
    kind: 'tool', callId: id, name: 'pulse_draft_message', state: 'ok', args: { message: 'Ship it' },
    output: `Shown to the user as draft ${id} for "${name}". Not sent.\npath: ${at(name)}`
  });
  let look = () => { };
  w.IntersectionObserver = class {
    constructor(tell) { this.tell = tell; }
    observe() { look = (isIntersecting) => this.tell([{ isIntersecting }]); }
    disconnect() { look = () => { }; }
  };
  let page = 'visible';
  Object.defineProperty(w.document, 'visibilityState', { configurable: true, get: () => page });
  const turn = async (to) => { page = to; await act(async () => w.document.dispatchEvent(new w.Event('visibilitychange'))); };
  const pass = (ms) => act(() => dom.clock.pass(ms));
  const warmed = [];
  const show = async (id, name) => {
    let view;
    await act(async () => { view = f.renderActionCard(part(id, name), { onWarm: (path) => warmed.push(path), onSend: async () => { } }); });
    return view;
  };

  for (const [id, name] of [['d3', 'billing'], ['d1', 'search']]) {
    const other = await show(id, name);
    await act(async () => look(true));
    await act(async () => other.unmount());
  }
  assert.deepEqual(warmed, [], 'neither one that has gone nor an older one');

  const view = await show('d2', 'payments');
  await act(async () => look(false));
  assert.deepEqual(warmed, [], 'not while it is out of sight');
  await turn('hidden');
  await act(async () => look(true));
  assert.deepEqual(warmed, [], 'nor behind a locked screen');
  await turn('visible');
  assert.deepEqual(warmed, [at('payments')]);
  await act(async () => { look(false); look(true); });
  await pass(59_000);
  await turn('visible');
  assert.equal(warmed.length, 1, 'not again within a minute');
  await pass(2_000);
  await turn('visible');
  assert.equal(warmed.length, 2, 'its agent may have stopped since');

  await act(async () => seen(w, 'director-draft-send').click());
  await pass(120_000);
  await turn('visible');
  assert.equal(warmed.length, 2, 'nothing is left to send');
  await act(async () => view.unmount());
});

test('editing a draft keeps what is already typed in that chat', async (t) => {
  const { w, f, act } = await createEnv(t);
  const path = '/sessions/--repo--/payments.jsonl';
  mockFetch(w, answer(daemon));
  const opened = [];
  f.seedDraft(path, 'Half a thought');
  let view;
  await act(async () => {
    view = f.renderActionCard({ kind: 'tool', callId: 'c', name: 'pulse_draft_message', state: 'ok', args: { message: 'Ship it' },
      output: `Shown to the user as draft d1 for "Payments API". Not sent.\npath: ${path}` }, { onOpenChat: (p) => opened.push(p) });
  });
  await act(async () => seen(w, 'director-draft-edit').click());
  assert.deepEqual(opened, [path]);
  const kept = Object.keys(w.localStorage).map((key) => w.localStorage.getItem(key));
  assert.ok(kept.some((text) => text.includes('Half a thought') && text.includes('Ship it')), kept.join(' | '));
  await act(async () => view.unmount());
});

test('a memory card shows the rule as it is now, and takes back only its own change', async (t) => {
  const { w, f, act } = await createEnv(t);
  const rule = (seq, state, text) => ({ seq, id: 'r1', state, by: 'director', changed: seq, kind: 'prompting', text, quote: 'too long' });
  const state = structuredClone(daemon);
  const set = (...changes) => { state.memory.changes = changes; state.memory.rules = changes.slice(-1); };
  const calls = mockFetch(w, ({ url, method, body }) => {
    if (method === 'POST') {
      if (body.action === 'keep') set(...state.memory.changes, rule(5, 'active', 'Keep it short'));
      return { body: { ok: true, rule: state.memory.rules[0] } };
    }
    return answer(state)({ url });
  });
  const part = (name, output) => ({ kind: 'tool', callId: 'c', name, state: 'ok', args: { text: 'Keep it short' }, output });

  set(rule(4, 'suggested', 'Keep it short'));
  let view;
  await act(async () => { view = f.renderActionCard(part('pulse_remember', 'r1 suggested (version 4)\nWaiting')); });
  assert.equal(seen(w, 'director-memory-card').dataset.state, 'suggested');
  await act(async () => seen(w, 'rule-keep').click());
  assert.deepEqual(calls.findLast((c) => c.method === 'POST').body, { action: 'keep', id: 'r1', seen: 4 });
  assert.equal(seen(w, 'director-memory-card').dataset.state, 'active');
  // The suggestion is what this card made; agreeing to it was a later change.
  assert.equal(seen(w, 'rule-undo'), null);
  await act(async () => view.unmount());

  set(rule(1, 'active', 'Keep it long'), rule(2, 'active', 'Keep it short'));
  await act(async () => { view = f.renderActionCard(part('pulse_remember', 'r1 active (version 2)\nIn force')); });
  await act(async () => seen(w, 'rule-undo').click());
  assert.deepEqual(calls.findLast((c) => c.method === 'POST').body, { action: 'restore', id: 'r1', seen: 2, to: 1 });
  await act(async () => view.unmount());

  set(rule(1, 'active', 'Keep it short'));
  await act(async () => { view = f.renderActionCard(part('pulse_remember', 'r1 active (version 1)\nIn force')); });
  await act(async () => seen(w, 'rule-undo').click());
  assert.deepEqual(calls.findLast((c) => c.method === 'POST').body, { action: 'remove', id: 'r1', seen: 1 }, 'a new rule is undone by dropping it');
  await act(async () => view.unmount());
});

const job = (more) => ({
  id: 'j1', title: 'Check running chats', task: 'Say which need steering', quote: 'every 30 minutes', when: 'Every 30 min',
  acts: false, state: 'active', why: '', next: Date.now() + 11.5 * 60_000, running: null, looks: 14, runs: 3, cost: 0.06,
  log: [{ at: Date.now(), outcome: 'told', text: 'Retries waits for you.', cost: 0.02 }], ...more,
});
/** A daemon whose one job does what it is told. */
function jobDaemon(w) {
  const state = { ...structuredClone(daemon), jobs: [job()] };
  const calls = mockFetch(w, ({ url, method, body }) => {
    if (method !== 'POST') return answer(state)({ url });
    if (body.action === 'remove') state.jobs = [];
    else state.jobs = [job({ state: body.action === 'pause' ? 'paused' : 'active' })];
    return { body: { ok: true, job: state.jobs[0] ?? job() } };
  });
  return { state, asked: () => calls.filter((call) => call.method === 'POST').map((call) => call.body) };
}

test('a job is seen, paused and removed from the list, and a removal is taken back as it was', async (t) => {
  const { w, f, act } = await createEnv(t);
  const { asked } = jobDaemon(w);
  let view;
  await act(async () => { view = f.renderJobs(); });
  assert.match(seen(w, 'job-row').textContent, /Check running chats.*Every 30 min · in 12m/);
  await act(async () => seen(w, 'job-pause').click());
  assert.match(seen(w, 'job-row').textContent, /Paused/);
  assert.ok(seen(w, 'job-resume'));
  await act(async () => seen(w, 'job-row').querySelector('button').click());
  assert.match(seen(w, 'job-looks').textContent, /3\/14.*\$0\.06/);
  assert.equal(seen(w, 'job-run-row').dataset.outcome, 'told');
  await act(async () => seen(w, 'job-remove').click());
  assert.ok(seen(w, 'director-jobs-empty'));
  assert.deepEqual(asked(), [{ action: 'pause', id: 'j1' }, { action: 'remove', id: 'j1' }]);
  await act(async () => view.unmount());
});

test('a job card shows the job as it is now', async (t) => {
  const { w, f, act } = await createEnv(t);
  const { asked } = jobDaemon(w);
  const part = (action, state) => ({ kind: 'tool', callId: 'c', name: 'pulse_job', state: 'ok', args: { action }, output: `j1 ${state}\nCheck running chats\nEvery 30 min` });
  let view;
  await act(async () => { view = f.renderActionCard(part('create', 'active')); });
  assert.match(seen(w, 'director-job-card').textContent, /Check running chats.*Every 30 min · in 12m/);
  await act(async () => seen(w, 'job-pause').click());
  assert.equal(seen(w, 'director-job-card').dataset.state, 'paused');
  await act(async () => seen(w, 'job-open').click());
  await act(async () => seen(w, 'job-remove').click());
  assert.equal(seen(w, 'director-job-card').dataset.state, 'removed', 'removed elsewhere, the card that made it says so');
  assert.equal(seen(w, 'job-undo'), null);
  await act(async () => view.unmount());
  await act(async () => { view = f.renderActionCard(part('remove', 'removed')); });
  await act(async () => seen(w, 'job-undo').click());
  assert.deepEqual(asked().at(-1), { action: 'resume', id: 'j1' });
  assert.equal(seen(w, 'director-job-card').dataset.state, 'active');
  await act(async () => view.unmount());
});

test('a report says which chat and why, and sends its message there', async (t) => {
  const { w, f, act } = await createEnv(t);
  jobDaemon(w);
  const path = '/sessions/--repo--/retries.jsonl';
  const report = { job: 'j1', title: 'Check running chats', at: 1, report: { chats: [
    { path, title: 'Retries', why: 'It waits for a go-ahead.', message: 'Yes, ship it', draft: 'd4' },
    { path: '/b.jsonl', title: 'Docs', why: 'It is stuck.' },
  ] } };
  const sent = [], opened = [];
  let view;
  await act(async () => { view = f.renderJobs({ report, onSend: async (...args) => sent.push(args), onOpenChat: (chat) => opened.push(chat) }); });
  const chats = [...w.document.querySelectorAll('[data-testid="job-report-chat"]')];
  assert.deepEqual(chats.map((chat) => /Retries.*go-ahead|Docs.*stuck/.test(chat.textContent)), [true, true]);
  assert.equal(chats[1].querySelector('[data-testid="director-draft"]'), null, 'no message, nothing to send');
  await act(async () => seen(w, 'director-draft-send').click());
  assert.deepEqual(sent, [[path, 'Yes, ship it']]);
  await act(async () => chats[1].querySelector('button').click());
  assert.deepEqual(opened, ['/b.jsonl']);
  await act(async () => view.unmount());
  assert.equal(f.jobReport({ job: 'j1', report: {} }), null);
  assert.equal(f.jobReport(undefined), null);
});
