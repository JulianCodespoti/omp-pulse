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
    directorSubtitle,
    isDirectorSessionPath,
  } from ${src('app/director/director-state.ts')};
  import { exposedDraft, useDirectorDrafts } from ${src('app/director/knowledge.ts')};
  import { takeRows } from ${src('platform/telemetry.ts')};
  import { Notices } from ${src('app/Notices.tsx')};
  import { ChatDetail } from ${src('app/nav/ChatDetail.tsx')};
  import { DotActionCard, isDirectorToolPart } from ${src('app/director/DotActionCard.tsx')};
  import { directorTranscript } from ${src('app/director/transcript.ts')};
  import { JobsPage, JobReportCard } from ${src('app/director/DirectorJobs.tsx')};
  import { jobReport } from ${src('app/director/jobs.ts')};
  import { MainTabBar } from ${src('app/nav/MainTabBar.tsx')};
  import { createOmpStore } from ${src('runtime/omp-store.ts')};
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
    directorTranscript,
    directorSubtitle,
    isDirectorSessionPath,
    isDirectorToolPart,
    captureReply,
    writePairingToken,
    seedDraft,
    mount({ origin = null, onEnterDirector, onOpenChat, directorActive = false, activeSessionPath = null, onCall, extra = null } = {}) {
      const view = createRoot(document.getElementById('root'));
      const render = (props = {}) =>
        view.render(
          h(
            DirectorScope,
            {
              directorActive: props.directorActive ?? directorActive,
              onEnterDirector: props.onEnterDirector ?? onEnterDirector,
              onOpenChat: props.onOpenChat ?? onOpenChat,
              activeSessionPath: props.activeSessionPath ?? activeSessionPath,
              onCall,
            },
            h(Host, { origin: 'origin' in props ? props.origin : origin, extra: props.extra ?? extra }),
          ),
        );
      render();
      return { render, unmount: () => view.unmount() };
    },
    takeRows,
    exposedDraft,
    readDrafts() {
      const view = createRoot(document.getElementById('root'));
      function List() { useDirectorDrafts(); return null; }
      view.render(h(List));
      return view;
    },
    renderInline(draft, { onSend, onOpenChat }) {
      const view = createRoot(document.getElementById('root'));
      view.render(h(DirectorScope, { onSend, onOpenChat }, h(Notices), h(ChatDetail, {
        id: 'row', draft, state: 'idle', session: { path: draft.session, activeAt: 1 }, remote: false,
      })));
      return view;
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
        report ? h(JobReportCard, { report: jobReport(report) }) : h(JobsPage, { active: true, toolbar: document.body })));
      return { unmount: () => view.unmount() };
    },
    jobReport,
    renderTabBar(props) {
      const view = createRoot(document.getElementById('root'));
      view.render(
        h(
          DirectorScope,
          { onEnterDirector: props.onEnterDirector },
          h(MainTabBar, { ...props, workspace: { store: createOmpStore(), current: null, select() {} } }),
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

test('director path detection and what stands beside its name', async (t) => {
  const { f } = await createEnv(t);
  assert.equal(f.isDirectorSessionPath('/tmp/sessions/.pulse-director/2026_abc.jsonl'), true);
  assert.equal(f.isDirectorSessionPath('C:\\sessions\\.pulse-director\\dir.jsonl'), true);
  assert.equal(f.isDirectorSessionPath('/tmp/sessions/--repo--/chat.jsonl'), false);
  assert.equal(f.isDirectorSessionPath(null), false);

  assert.equal(f.directorSubtitle(1, 2, true), 'Thinking…');
  assert.equal(f.directorSubtitle(1, 2, false), '1 needs you · 2 running');
  assert.equal(f.directorSubtitle(0, 0, false), '');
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
  mockFetch(w, () => ({ body: { ok: true, sessionPath: null, exists: false, running: false, model: '' } }));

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

test('New chat leads the scrolling list even with no chats in Director, but is absent on the new chat screen', async (t) => {
  const { w, f, act } = await createEnv(t);
  mockFetch(w, () => ({ body: { ok: true, sessionPath: null, exists: false, running: false, model: '' } }));

  const events = [];
  let view;
  await act(async () => {
    view = f.renderTabBar({
      activeTab: 'director',
      onNewChat: () => events.push('new'),
      onSelectChats: () => events.push('chats'),
      onSelectDirector: () => events.push('director'),
      onEnterDirector: () => events.push('enter-director'),
    });
  });

  const bar = w.document.querySelector('[data-testid="main-tab-bar"]');
  const rail = bar.querySelector('[data-testid="working-set"]');
  assert.equal(rail.firstElementChild.getAttribute('aria-label'), 'New chat');
  assert.equal(bar.lastElementChild.dataset.testid, 'tab-chats');
  await act(async () => rail.firstElementChild.click());
  assert.equal(w.document.querySelector('[data-testid="tab-director"]'), null);
  assert.equal(w.document.querySelector('[data-testid="tab-inbox"]'), null);

  await act(async () => w.document.querySelector('[data-testid="tab-chats"]').click());
  await act(async () => view.unmount());

  await act(async () => {
    view = f.renderTabBar({
      activeTab: 'chats',
      onSelectChats: () => {},
      onSelectDirector: () => events.push('director'),
      onEnterDirector: () => events.push('enter-director'),
    });
  });
  assert.equal(w.document.querySelector('[data-testid="tab-chats"]'), null);
  assert.equal(w.document.querySelector('[data-testid="tab-new-chat"]'), null);
  assert.ok(w.document.querySelector('[data-testid="tab-director"] [data-testid="director-mark"]'));
  await act(async () => w.document.querySelector('[data-testid="tab-director"]').click());
  assert.deepEqual(events, ['new', 'chats', 'enter-director']);
  await act(async () => view.unmount());
});

/** The Android app: `saved` are the computers that it is paired with; it keeps what the pages have in common. */
function androidApp(w, saved) {
  const app = { went: [], shared: {} };
  w.OmpLocal = {
    state: () => JSON.stringify({ mode: 'laptop', computers: saved }),
    shared: (name) => app.shared[name] ?? '',
    share: (name, value) => { app.shared[name] = value; },
    openChatOn: (url, path) => { app.went.push([url, path]); return ''; },
    otherChats: () => '',
  };
  return app;
}
const DESK = { id: 'desk', name: 'desk', url: 'https://desk.example.ts.net', reach: 'online' };
const answers = (computers, more = {}) => ({ url }) => ({
  body: url === '/api/computers' ? { ok: true, here: 'laptop', home: null, computers: [], ...computers } : more[url] ?? { ok: true } });

test('where Director lives on another computer, that page is gone to with the reply and the way back', async (t) => {
  const { w, f, act } = await createEnv(t);
  const app = androidApp(w, ['https://desk.example.ts.net/app/', `${w.location.origin}/app/`]);
  mockFetch(w, answers({ home: { name: 'desk', url: DESK.url } }));
  const entered = [], source = { id: 'm1', text: 'It retries twice', images: ['data:x'], missing: false };
  const path = '/s/--app--/a.jsonl';
  let view;
  await act(async () => { view = f.mount({ activeSessionPath: path, origin: { path, id: 'a', title: 'Payments', visit: {} }, onEnterDirector: (p) => entered.push(p) }); });
  await act(async () => w.director.open(source));
  await act(async () => new Promise((done) => setTimeout(done, 20)));
  assert.deepEqual(app.went, [['https://desk.example.ts.net/app/', 'director']]);
  assert.deepEqual(entered, [], 'this computer has no Director of its own for as long');
  const taken = JSON.parse(app.shared.handover);
  assert.equal(taken.to, 'desk.example.ts.net');
  assert.deepEqual(taken.quote, { origin: { path, id: 'a', title: 'Payments' }, source });
  assert.deepEqual(taken.from, { url: w.location.origin, name: 'laptop', path });
  await act(async () => view.unmount());
});

test('what was taken along is there once: a reply, a message to go on with, a call, and the way back', async (t) => {
  const { w, f, act } = await createEnv(t);
  const app = androidApp(w, ['https://desk.example.ts.net/app/', `${w.location.origin}/app/`]);
  mockFetch(w, answers({ computers: [DESK] }));
  const source = { id: 'm1', text: 'It retries twice', images: [], missing: false };
  const from = { url: DESK.url, name: 'desk', path: '/s/there.jsonl' };
  const bring = (what, at = Date.now()) => { app.shared.handover = JSON.stringify({ to: w.location.host, at, ...what }); };
  bring({ quote: { origin: { path: '/s/there.jsonl', title: 'Printer' }, source }, from, call: true, draft: { path: '/s/b.jsonl', text: 'Go on' } });
  const calls = [];
  const director = '/s/.pulse-director/d.jsonl';
  let view;
  await act(async () => { view = f.mount({ directorActive: true, activeSessionPath: director, onCall: () => calls.push(1) }); });
  assert.equal(w.director.pendingContext.origin.title, 'Printer');
  assert.equal(w.director.pendingContext.source.text, 'It retries twice');
  assert.equal(calls.length, 1);
  assert.ok(Object.entries({ ...w.localStorage }).some(([key, value]) => key.includes('/s/b.jsonl') && value === 'Go on'));
  assert.equal(app.shared.handover, '');
  assert.equal(w.director.goBack(), true);
  await act(async () => new Promise((done) => setTimeout(done, 20)));
  assert.deepEqual(app.went, [['https://desk.example.ts.net/app/', '/s/there.jsonl']]);
  assert.equal(w.director.goBack(), false, 'the way back is there once');

  // Hours later it is about something else, and one for another page is not this one's.
  bring({ from }, Date.now() - 3_600_000);
  await act(async () => w.document.dispatchEvent(new w.Event('visibilitychange')));
  assert.equal(w.director.goBack(), false);
  bring({ to: 'attic.example.ts.net', from });
  await act(async () => w.document.dispatchEvent(new w.Event('visibilitychange')));
  assert.equal(w.director.goBack(), false);
  assert.notEqual(app.shared.handover, '');
  await act(async () => view.unmount());
});

test('a chat on another computer is opened there, and a message for it goes through this one', async (t) => {
  const { w, f, act } = await createEnv(t);
  const app = androidApp(w, ['https://desk.example.ts.net/app/', `${w.location.origin}/app/`]);
  const there = String.raw`C:\Users\Sam Lee\b.jsonl`, path = `pulse://desk/${there}`;
  let reach = false, state = 'forwarded';
  const calls = mockFetch(w, (request) => request.url !== '/api/computers/desk/prompt' ? answers({ computers: [DESK] })(request)
    : reach ? { body: { ok: true, receipt: { state, error: 'No agent is free' } } } : { status: 502, body: { ok: false, error: 'desk is out of reach.' } });
  const opened = [];
  let view;
  await act(async () => { view = f.mount({ directorActive: true, onOpenChat: (p) => opened.push(p) }); });
  await act(async () => w.director.edit(path, 'Use the new spooler'));
  await act(async () => new Promise((done) => setTimeout(done, 20)));
  assert.deepEqual(app.went, [['https://desk.example.ts.net/app/', there]]);
  assert.deepEqual(opened, []);
  assert.deepEqual(JSON.parse(app.shared.handover).draft, { path: there, text: 'Use the new spooler' });

  // Nobody knows if one without an answer arrived: the second try must not be a second message.
  const prompts = () => calls.filter(({ url }) => url === '/api/computers/desk/prompt').map(({ body }) => body);
  await assert.rejects(w.director.send(path, 'Go'), /out of reach/);
  reach = true;
  await w.director.send(path, 'Go');
  await w.director.send(path, 'Go');
  const [first, second, third] = prompts();
  assert.equal(first.sessionPath, there);
  assert.equal(first.commandId, second.commandId);
  assert.notEqual(second.commandId, third.commandId);
  state = 'failed';
  await assert.rejects(w.director.send(path, 'Go'), /No agent is free/);
  await act(async () => view.unmount());

  await act(async () => { view = f.renderActionCard({ kind: 'tool', callId: 'c', name: 'pulse_send_message', state: 'ok',
    args: { sessionPath: 'Printer', chatTitle: 'Printer', message: 'Go' }, output: `Sent to Printer.\npath: ${path}` }); });
  assert.match(w.document.querySelector('[data-testid="dot-action-card"]').textContent, /Sent to Printer · desk/);
  await act(async () => w.document.querySelector('[data-testid="dot-action-open"]').click());
  await act(async () => new Promise((done) => setTimeout(done, 20)));
  assert.deepEqual(app.went.at(-1), ['https://desk.example.ts.net/app/', there]);
  await act(async () => view.unmount());
});

test('what Director did stands in one line with how it came off, and "sent" is never said of what was not', async (t) => {
  const { w, f, act } = await createEnv(t);
  mockFetch(w, () => ({ body: { ok: true, here: 'laptop', home: null, computers: [] } }));
  const line = async (name, args, output, state = 'ok') => {
    let view;
    await act(async () => { view = f.renderActionCard({ kind: 'tool', callId: 'c', name, state, args, output }); });
    const said = w.document.querySelector('[data-testid="dot-action-card"]').textContent;
    await act(async () => view.unmount());
    return said;
  };
  const chat = { sessionPath: '/s/a.jsonl', chatTitle: 'Web' };
  assert.equal(await line('pulse_send_message', { ...chat, draft: 'd3' }, 'To Web: It arrived: the agent has it.\npath: /s/a.jsonl'), 'Sent to Web');
  assert.match(await line('pulse_send_message', { ...chat, message: 'Go' }, 'To Web: NOT THERE YET: every agent is at work.'), /Web · waits for an agent/);
  assert.match(await line('pulse_send_message', { ...chat, message: 'Go' }, 'To Web: NOBODY KNOWS WHETHER IT ARRIVED: the link went.'), /may not have arrived/);
  assert.match(await line('pulse_send_message', { ...chat, message: 'Go' }, 'Nothing was sent. «List» was asked the same.', 'error'), /^Not sent to Web.*Nothing was sent\. «List»/);
  assert.match(await line('pulse_start_chat', { cwd: '/w/web', model: 'astra', worktree: true }, 'Started a new chat in web, id 1.\nIt runs on codex/gpt-6.3-astra, thinking xhigh, fast.\n'),
    /^Started chat in web · worktreegpt-6\.3-astra, thinking xhigh, fast$/);
  assert.match(await line('pulse_set_chat', { ...chat, model: 'opus' }, 'Web: It ran on a/b. Now it runs on anthropic/claude-opus-5-6, thinking high.\n'), /^Changed Webclaude-opus-5-6, thinking high$/);
  assert.equal(await line('pulse_lookup', { action: 'history', query: 'retry' }, '{}'), 'Searched chat history“retry”');
  assert.equal(await line('pulse_learn', { action: 'save', title: 'Retry checks' }, '{}'), 'Saved lesson Retry checks');
  assert.match(await line('pulse_learn', { action: 'save', title: 'Retry checks' }, 'Offline', 'error'), /^Couldn’t update knowledge.*Offline/);
  assert.equal(await line('pulse_settings', { key: 'app.textSize', value: 'large' }, 'Text size: default → large\nSettings › Appearance'), 'Text size: default → large');
  assert.match(await line('pulse_settings', { key: 'x', value: '1' }, 'Only they decide on settings.', 'error'), /^Setting not changed.*Only they decide/);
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
  const asked = () => calls.filter(({ url }) => url === '/api/director/session');
  const calls = mockFetch(w, () => asked().length === 1 ? {etag:'"snapshot"', body:{ok:true, sessionPath:'/s/.pulse-director/a.jsonl', running:true}} : {status:304});
  let view;
  await act(async () => { view = f.mount({directorActive:true}); });
  assert.equal(w.director.working, true);
  await act(async () => { await Promise.all([w.director.refresh(), w.director.refresh()]); });
  assert.equal(asked().length, 2);
  assert.equal(asked()[1].headers['If-None-Match'], '"snapshot"');
  assert.equal(w.director.working, true);
  assert.equal(w.director.sessionPath, '/s/.pulse-director/a.jsonl');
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
  const draft = { id: 'd1', at: 1, session: path, text: 'Ship it', open: true };
  mockFetch(w, answer({ ...daemon, drafts: { drafts: [draft] } }));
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
  assert.doesNotMatch(seen(w, 'rule-suggestion').textContent, /too long/);
  await act(async () => seen(w, 'rule-source').click());
  assert.match(seen(w, 'rule-suggestion').textContent, /too long/);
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
  watch: { kind: "chats", of: [] }, schedule: { every: 30 }, state: 'active', why: '', next: Date.now() + 11.5 * 60_000, running: null, looks: 14, runs: 3, cost: 0.06,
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
  assert.doesNotMatch(seen(w, 'job-sheet').textContent, /Say which need steering/);
  await act(async () => seen(w, 'job-task').click());
  assert.match(seen(w, 'job-sheet').textContent, /Say which need steering/);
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
  const { state } = jobDaemon(w);
  const path = '/sessions/--repo--/retries.jsonl';
  state.drafts.drafts = [{ id: 'd4', at: 1, session: path, text: 'Yes, ship it', open: true }];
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

test('the phone can add event reviews to the same job without granting a send', async t => {
  const { w, f, act } = await createEnv(t);
  const { asked } = jobDaemon(w);
  let view;
  await act(async () => { view = f.renderJobs(); });
  await act(async () => seen(w, 'job-row').querySelector('button').click());
  await act(async () => seen(w,'job-configure').click());
  await act(async () => seen(w,'shift-save').click());
  assert.equal(asked().length,1);
  const {id,action,policy} = asked()[0];
  assert.deepEqual([id,action,policy.mode,policy.events,policy.moves],['j1','change','watch',true,[]]);
  await act(async () => view.unmount());
});

test('moving down from Manage clears the launch permission rather than hiding it', async t => {
  const { w, f, act } = await createEnv(t);
  const { asked } = jobDaemon(w);
  let view;
  await act(async () => { view = f.renderJobs(); });
  await act(async () => seen(w, 'job-add').click());
  const mode = value => act(async () => seen(w, 'shift-mode').querySelector(`[data-value="${value}"]`).click());
  await mode('manage');
  await act(async () => seen(w, 'move-launch').click());
  assert.ok(seen(w, 'shift-save').disabled, 'cannot act without limits and a project');
  await mode('supervise');
  assert.equal(seen(w, 'move-launch'), null);
  await mode('manage');
  assert.equal(seen(w, 'move-launch').checked, false);
  await mode('watch');
  await act(async () => seen(w, 'shift-save').click());
  const [request] = asked();
  assert.deepEqual(request.policy.moves, []);
  assert.deepEqual([request.action, request.schedule.every, request.watch.kind], ['create', 30, 'chats']);
  await act(async () => view.unmount());
});

test('a review shows both drafts and can replay without resending a prompt', async t => {
  const { w, f, act } = await createEnv(t);
  const { state, asked } = jobDaemon(w);
  const evidence = {at: 101, path: '/a.jsonl', title:'Export', evidence:'Plan for the export', suggestion:'Check the PDF', next:'Show the index', reply:'Index attached', cost:0.42, elapsed:54000, verdict:null, choice:null};
  const trial = text => ({text, cost:0.03, elapsed:2000});
  state.jobs[0].policy = {mode:'watch', moves:[], events:true};
  state.jobs[0].shift = {base:0,workers:0,comparisons:0.06,actions:[],cases:[{ ...evidence, trials:[trial('PDF draft'),trial('Index draft')] },{...evidence, at:102, trials:[]}]};
  let view;
  await act(async () => { view = f.renderJobs(); });
  await act(async () => seen(w,'job-row').querySelector('button').click());
  assert.match(seen(w, 'shift-case').textContent, /Check the PDF.*Show the index.*Index attached.*PDF draft.*Index draft/);
  await act(async () => seen(w, 'shift-replay').click());
  assert.deepEqual(asked(), [{action:'replay',id:'j1',at:102,chat:'/a.jsonl'}]);
  await act(async () => view.unmount());
});

test('only the failed attempt of a confirmed same-turn retry disappears, including parallel drafts retried in reverse', async t => {
  const { f } = await createEnv(t);
  const call = (target, message, state, output = 'There is no chat') => ({ kind: 'tool', name: 'pulse_draft_message', state,
    args: { sessionPath: target, message, chatTitle: 'Web' }, output });
  const failed = id => call(id, 'Ship it', 'error');
  const receipt = id => `Shown to the user as draft d1 for "Web". Not sent.\npath: /s/checkout-${id}.jsonl`;
  const done = id => call(`/s/checkout-${id}.jsonl`, 'Ship it', 'ok', receipt(id));
  const assistant = (...parts) => ({ role: 'assistant', parts });
  const thought = { kind: 'thinking', text: 'one target per message' };
  const a = failed('abcdef12'), b = failed('abcdef13');
  const retry = assistant(done('abcdef13'), done('abcdef12'));
  const wrong = failed('aaaaaa12');
  const source = [assistant(a), assistant(thought, b, wrong), retry];
  const visible = f.directorTranscript(source);
  assert.deepEqual([...visible[0].parts], [thought, wrong]);
  assert.equal(visible[1], retry);
  assert.equal(visible.length, 2);
  assert.equal(source[1].parts.length, 3, 'the transcript stays intact');
  for (const next of [
    [{ role: 'user', parts: [] }, retry], [assistant(done('abcdef13'))],
    [assistant(call('abcdef12', 'Ship it', 'ok', receipt('abcdef13')))],
    [assistant(call('abcdef12', 'Hold', 'ok', receipt('abcdef12')))],
    [assistant(call('abcdef12', 'Ship it', 'running'))], [assistant(call('abcdef12', 'Ship it', 'ok', ''))],
  ]) {
    const original = [assistant(a), ...next];
    assert.equal(f.directorTranscript(original), original);
  }
});

test('a real draft failure has a reason and no send; missing results cannot claim success', async t => {
  const { w, f, act } = await createEnv(t);
  mockFetch(w, answer(daemon));
  const args = { sessionPath: '/s/a.jsonl', chatTitle: 'Checkout', message: 'Ship it' };
  for (const [name, state, output, reason] of [
    ['pulse_draft_message', 'error', 'There is no chat', /There is no chat/],
    ['pulse_draft_message', 'running', undefined, /unconfirmed/i],
    ['pulse_send_message', 'running', undefined, /unconfirmed/i],
    ['pulse_check_changes', 'error', 'Offline', /Offline/],
    ['pulse_job', 'error', 'Schedule missing', /Schedule missing/],
    ['pulse_remember', 'error', 'Limit exceeded', /Limit exceeded/],
  ]) {
    let view;
    await act(async () => { view = f.renderActionCard({ kind: 'tool', name, args, state, output }); });
    assert.match(w.document.body.textContent, reason);
    assert.doesNotMatch(w.document.body.textContent, /Sent to|Checked changes in/);
    assert.equal(seen(w, 'director-draft-send'), null);
    await act(async () => view.unmount());
  }
});

test('a corrected model or rule source supersedes only the lookup failure, not a delivery failure', async t => {
  const { f } = await createEnv(t);
  const step = (name, args, state, output) => ({ role: 'assistant', parts: [{ kind: 'tool', name, args, state, output }] });
  const model = { cwd: '/w/web', model: 'unavailable', initialMessage: 'Check this' };
  const rejected = step('pulse_start_chat', model, 'error', 'There is no model with that name');
  const delivery = step('pulse_start_chat', model, 'error', 'Could not confirm delivery');
  const started = step('pulse_start_chat', { ...model, model: 'available' }, 'ok', 'Started a new chat in web');
  const rule = { quote: 'check before sending', kind: 'prompting', text: 'Check first' };
  const unknown = step('pulse_remember', { ...rule, sessionPath: 'missing' }, 'error', 'There is no chat with that name');
  const kept = step('pulse_remember', rule, 'ok', 'r3 suggested (version 4)');
  const visible = f.directorTranscript([rejected, delivery, unknown, started, kept]);
  assert.deepEqual([...visible], [delivery, started, kept]);
});

test('a streaming draft is not yet sendable and a sent receipt overrides stale open and error flags', async t => {
  const { w, f, act } = await createEnv(t);
  const session = '/s/checkout.jsonl';
  const draft = { id: 'd5', session, title: 'Web', text: 'Ship it', at: 10, outcome: { fate: 'sent' }, open: true, rules: [] };
  mockFetch(w, answer({ ...daemon, drafts: { drafts: [draft] } }));
  const part = { kind: 'tool', name: 'pulse_draft_message', args: { sessionPath: 'Web', message: 'Ship' } };
  let view;
  await act(async () => { view = f.renderActionCard({ ...part, state: 'running' }, { live: true }); });
  assert.equal(seen(w, 'director-draft-text').textContent, 'Ship');
  assert.equal(seen(w, 'director-draft-send'), null);
  assert.equal(seen(w, 'director-draft-error'), null);
  await act(async () => view.unmount());
  await act(async () => { view = f.renderActionCard({ ...part, state: 'error',
    output: `Shown to the user as draft d5 for "Web". Not sent.\npath: ${session}` }); });
  assert.equal(seen(w, 'director-draft-text').textContent, draft.text);
  assert.equal(seen(w, 'director-draft').dataset.fate, 'sent');
  assert.equal(seen(w, 'director-draft-error'), null);
  assert.equal(seen(w, 'director-draft-send'), null);
  await act(async () => view.unmount());
});

test('reviewing and editing in Chats needs explicit approval, uses the right chat and cannot double-send on reopen', async (t) => {
  const { w, f, act } = await createEnv(t, { standstill: true });
  const draft = { id: 'd12', session: '/sessions/--repo--/billing.jsonl', at: 1, title: 'Billing', text: 'Check retries.', open: true, rules: [] };
  const state = structuredClone(daemon);
  state.drafts.drafts = [draft];
  mockFetch(w, answer(state));
  const sent = [], opened = [];
  let finish, view;
  const render = async () => act(async () => {
    view = f.renderInline(draft, { onSend: (...args) => { sent.push(args); return new Promise(done => { finish = done; }); }, onOpenChat: path => opened.push(path) });
  });
  await render();
  const click = name => act(async () => seen(w, 'director-draft-' + name).click());
  await click('edit');
  assert.equal(seen(w, 'director-draft-dismiss'), null, 'the only cross while editing discards edits');
  await click('edit');
  assert.equal(seen(w, 'director-draft-text').textContent, draft.text);
  await click('edit');
  const input = seen(w, 'inline-draft-input');
  await act(async () => {
    Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, 'value').set.call(input, 'Check two retries.');
    input.dispatchEvent(new w.Event('input', { bubbles: true }));
  });
  assert.deepEqual(sent, []);
  await click('send');
  await act(async () => view.unmount());
  await render();
  await click('send');
  assert.deepEqual(sent, [[draft.session, 'Check two retries.']]);
  assert.deepEqual(opened, []);
  await act(async () => finish());
  await act(async () => view.unmount());
});

test('the next ledger read can reconcile a draft after its card has gone, without recording its text', async t => {
  const { w, f, act } = await createEnv(t, { standstill: true, before: 'localStorage.setItem("omp-telemetry","1")' });
  const state = structuredClone(daemon);
  const draft = { id:'d5', session:'/private/billing.jsonl', at:5, text:'Confidential', open:true };
  f.exposedDraft(draft, 'drawer');
  f.exposedDraft({ ...draft, id:'d2' }, 'director');
  const closed = { ...draft, open:false, outcome:{ fate:'reworded', sent:'Confidential' } };
  state.drafts.drafts = [closed, { ...closed, id:'d2', at:8 }, { ...closed, id:'d3' }];
  mockFetch(w, answer(state));
  let list;
  await act(async () => { list = f.readDrafts(); });
  const events = Array.from(f.takeRows().rows).filter(r => r.k === 'draft.action');
  assert.deepEqual(events.map(r => [r.stage, r.draft, r.fate, r.via]), [['outcome','d5','reworded','drawer']]);
  assert.doesNotMatch(JSON.stringify(events), /private|Confidential/);
  await act(async () => list.unmount());
});

test('dismiss an already actioned draft in place, undo it, and retry a failed dismissal without sending', async t => {
  const { w, f, act } = await createEnv(t);
  const draft = { id: 'd19', at: 100, session: '/repo/billing.jsonl', title: 'Billing', text: 'Send the invoice.', open: true,
    outcome: { fate: 'other', sent: 'Already sent.' }, rules: [] };
  const state = structuredClone(daemon);
  state.drafts.drafts = [draft];
  let refuse = false;
  const calls = mockFetch(w, request => {
    if (request.url !== '/api/director/drafts/visibility') return answer(state)(request);
    if (refuse) return { status: 409, body: { error: 'Could not dismiss' } };
    state.drafts.drafts = [{ ...draft, dismissed: request.body.dismissed, open: !request.body.dismissed }];
    return { body: { ok: true } };
  });
  const sent = [];
  let view;
  await act(async () => { view = f.renderInline(draft, { onSend: (...args) => sent.push(args) }); });
  const button = () => seen(w, 'director-draft-dismiss');
  assert.equal(button().getAttribute('aria-label'), 'Dismiss draft');
  assert.match(seen(w, 'director-draft').textContent, /Director draft/);
  assert.doesNotMatch(seen(w, 'director-draft').textContent, /Billing/);
  assert.doesNotMatch(seen(w, 'chat-detail').textContent, /Latest|No change/, 'no empty update above a standalone draft');
  await act(async () => { button().click(); button().click(); seen(w, 'director-draft-send').click(); });
  const changes = () => calls.filter(c => c.method === 'POST').map(c => c.body);
  assert.deepEqual(changes(), [{ id: 'd19', at: 100, dismissed: true }]);
  assert.equal(seen(w, 'director-draft-send'), null);
  assert.equal(button(), null);
  await act(async () => [...w.document.querySelectorAll('button')].find(b => b.textContent === 'Undo').click());
  assert.deepEqual(changes()[1], { id: 'd19', at: 100, dismissed: false });
  assert.ok(button());
  refuse = true;
  await act(async () => button().click());
  assert.ok(!button().disabled);
  assert.equal(seen(w, 'director-draft-text').textContent, draft.text);
  refuse = false;
  await act(async () => button().click());
  assert.equal(seen(w, 'director-draft-send'), null);
  assert.deepEqual(sent, []);
  await act(async () => view.unmount());
});

test('a past transcript cannot resurrect a dismissed draft after it leaves recent history', async t => {
  const { w, f, act } = await createEnv(t);
  mockFetch(w, answer(daemon));
  let view;
  await act(async () => {
    view = f.renderActionCard({ kind: 'tool', callId: 'c', name: 'pulse_draft_message', state: 'ok', args: { message: 'Ship it' },
      output: 'Shown to the user as draft d1 for "API". Not sent.\npath: /repo/api.jsonl' });
  });
  assert.equal(seen(w, 'director-draft-send'), null);
  assert.equal(seen(w, 'director-draft-edit'), null);
  await act(async () => view.unmount());
});
