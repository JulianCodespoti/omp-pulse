import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// The real worker source with only the browser boundaries replaced: cache
// storage, the notification shade, window clients. No token is provided and no
// fetch is available, so any attempt to call the daemon from the worker fails.
const source = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
const scope = 'https://pulse.test/app/';

function worker({ windows = [], storageFails = false, endpoint = 'https://fcm.googleapis.com/fcm/send/1' } = {}) {
  const listeners = new Map();
  const timers = [];
  const shade = [];
  const shown = [];
  const posted = [];
  const stores = new Map();
  const caches = {
    async open(name) {
      if (storageFails) throw new Error('QuotaExceededError');
      if (!stores.has(name)) stores.set(name, new Map());
      const entries = stores.get(name);
      return {
        async match(key) { return entries.get(String(key))?.clone(); },
        async put(key, response) { entries.set(String(key), response.clone()); },
      };
    },
    async keys() { return [...stores.keys()]; },
    async delete(name) { return stores.delete(name); },
  };
  const make = (title, options) => ({ title, ...options, closed: false, close() { this.closed = true; const i = shade.indexOf(this); if (i >= 0) shade.splice(i, 1); } });
  const context = vm.createContext({
    URL, Response, caches, Promise,
    setTimeout: (fn) => timers.push(fn),
    self: {
      registration: {
        scope,
        async showNotification(title, options) {
          const n = make(title, options);
          // Same tag replaces, like the platform: without a sound unless the
          // worker asks for one.
          const index = shade.findIndex((existing) => existing.tag === options.tag);
          n.heard = options.silent !== true && (index < 0 || options.renotify === true);
          if (index >= 0) shade.splice(index, 1);
          shade.push(n);
          shown.push(n);
        },
        async getNotifications(filter = {}) { return shade.filter((n) => filter.tag === undefined || n.tag === filter.tag); },
        pushManager: { async getSubscription() { return endpoint && { endpoint }; } },
      },
      location: { origin: 'https://pulse.test' },
      clients: {
        async matchAll() { return windows.map((w) => ({ ...w, postMessage: (m) => posted.push(m) })); },
        async claim() {},
        async openWindow(url) { posted.push({ opened: url }); },
      },
      addEventListener(name, fn) { listeners.set(name, fn); },
      skipWaiting() {},
    },
  });
  new vm.Script(source).runInContext(context);
  const idle = () => new Promise((resolve) => setImmediate(resolve));
  const later = async () => {
    while (timers.length > 0) {
      timers.shift()();
      await idle();
    }
  };
  // An event ends with the promises it was given. A timer runs only when the
  // event waits for it, or later.
  const run = async (name, event) => {
    const pending = [];
    let ended = false;
    listeners.get(name)({ ...event, waitUntil: (p) => pending.push(p) });
    const all = Promise.all(pending).then(() => { ended = true; });
    for (await idle(); !ended; await idle()) timers.shift()?.();
    await all;
  };
  const push = (payload) => run('push', { data: { json: () => payload } });
  return {
    shade, shown, posted, later,
    pushOnly: push,
    push: async (payload) => { await push(payload); await later(); },
    click: (notification) => run('notificationclick', { notification: { ...notification, close() {} } }),
    message: (event) => listeners.get('message')(event),
  };
}

const notify = (n, extra = {}) => ({
  title: 'omp', body: `reply ${n}`, kind: 'agent_end', sessionPath: '/a', tag: `a-${n}`,
  daemonId: 'd1', notificationId: `d1-${n}`, read: false, dismissed: false, ...extra,
});
const state = (n, extra = {}) => ({ type: 'notification_state', ...notify(n), read: true, ...extra });
const visibleElsewhere = [{ visibilityState: 'visible', url: scope + '#s=%2Fb' }];
const loud = (w) => w.shown.filter((n) => n.heard);

test('a new notification alerts once and carries its exact id', async () => {
  const w = worker();
  await w.push(notify(1));
  assert.equal(loud(w).length, 1);
  assert.equal(w.shade[0].data.notificationId, 'd1-1');
  assert.equal(w.shade[0].data.daemonId, 'd1');
});

test('the next alert of a chat is heard while the last one is still up', async () => {
  for (const kind of ['agent_end', 'needs_input']) {
    const w = worker();
    await w.push(notify(1, { kind, tag: 'chat' }));
    await w.push(notify(2, { kind, tag: 'chat' }));
    assert.equal(loud(w).length, 2, kind);
    assert.equal(w.shade.length, 1, kind);
  }
});

test('a legacy payload without ids behaves as before', async () => {
  const w = worker();
  await w.push({ title: 'omp', body: 'done', kind: 'agent_end', sessionPath: '/a', tag: 'x' });
  assert.equal(loud(w).length, 1);
  assert.equal(w.shade[0].data.notificationId, undefined);
});

test('the same notification delivered twice never alerts twice', async () => {
  const w = worker();
  await w.push(notify(1));
  await w.push(notify(1));
  assert.equal(loud(w).length, 1);
  assert.equal(w.shade.filter((n) => n.tag === 'a-1').length, 1);
  // Swiped away, then delivered again: still nothing comes back.
  w.shade[0].close();
  await w.push(notify(1));
  assert.equal(w.shade.length, 0);
  assert.equal(loud(w).length, 1);
});

test('a clear closes exactly that notification and nothing sharing the conversation', async () => {
  const w = worker();
  await w.push(notify(1, { tag: 'shared' }));
  await w.push(notify(2, { tag: 'other', body: 'later reply' }));
  await w.push(state(1, { tag: 'shared' }));
  assert.equal(JSON.stringify(w.shade.map((n) => n.data.notificationId)), JSON.stringify(['d1-2']));
  // The later reply is untouched by a clear of the earlier one.
  assert.equal(w.shade[0].closed, false);
});

test('a clear that finds nothing to close still leaves no alert or stray notification', async () => {
  const w = worker();
  await w.push(state(9));
  assert.equal(w.shade.length, 0);
  assert.ok(w.shown.every((n) => n.silent === true));
});

test('a delayed alert arriving after its clear is not shown', async () => {
  const w = worker();
  await w.push(state(1));
  await w.push(notify(1));
  assert.equal(loud(w).length, 0);
  assert.equal(w.shade.length, 0);
  // A different notification is unaffected.
  await w.push(notify(2));
  assert.equal(loud(w).length, 1);
});

test('an alert whose payload already says read never alerts', async () => {
  const w = worker();
  await w.push(notify(1, { read: true }));
  assert.equal(loud(w).length, 0);
});

// WebKit ends every subscription of a site at the third push that shows nothing
// (maxSilentPushCount), and a visible window is no excuse: with the app open, a
// phone that read three replies was never told anything again. Chrome and
// Firefox excuse a visible window, and otherwise look at what is on screen once
// the event is over. With the app in front they used to flash a note for every
// reply that was read there.
test('no push goes by unseen, and none is shown where the app is in sight', async () => {
  const paths = {
    'a new alert': [[], notify(1)],
    'a second delivery': [[notify(1)], notify(1)],
    'a second delivery after a swipe': [[notify(1)], notify(1), true],
    'a clear of what is up': [[notify(1)], state(1)],
    'a clear of what is gone': [[notify(1)], state(1), true],
    'a clear of what never came': [[], state(1)],
    'a state that clears nothing': [[], state(1, { read: false })],
    'a state without an id': [[], { type: 'notification_state' }],
    'an alert after its clear': [[state(1)], notify(1)],
    'an alert that was read before it came': [[], notify(1, { read: true })],
    'a type from a newer daemon': [[], { type: 'something_new' }],
    'nothing readable': [[], null],
  };
  const isNote = (n) => n.body === 'Up to date' || n.body.endsWith('elsewhere');
  // The last one is a browser that will not say who carries its pushes.
  const services = [undefined, 'https://web.push.apple.com/QOexample', null];
  for (const endpoint of services) {
    for (const windows of [[], visibleElsewhere]) {
      for (const storageFails of [false, true]) {
        for (const [path, [before, payload, swiped]] of Object.entries(paths)) {
          const w = worker({ windows, storageFails, endpoint });
          const where = [path, windows.length ? 'app open' : 'app closed', storageFails && 'no storage', endpoint]
            .filter((part) => typeof part === 'string').join(', ');
          for (const earlier of before) await w.push(earlier);
          if (swiped) for (const n of [...w.shade]) n.close();
          const [shown, heard] = [w.shown.length, loud(w).length];
          await w.pushOnly(payload);
          const showed = w.shown.slice(shown);
          if (endpoint === undefined && windows.length > 0) {
            assert.ok(!showed.some(isNote), `flashed a note: ${where}`);
          } else {
            assert.ok(showed.length > 0, `showed nothing: ${where}`);
          }
          if (windows.length === 0) assert.ok(w.shade.length > 0, `left nothing up: ${where}`);
          if (payload?.type) assert.equal(loud(w).length, heard, `made a sound: ${where}`);
          await w.later();
          assert.ok(!w.shade.some(isNote), `a note stayed: ${where}`);
        }
      }
    }
  }
});

test('with the app in front, a clear takes its notification down without a word', async () => {
  const w = worker({ windows: visibleElsewhere });
  await w.push(notify(1));
  await w.push(notify(2));
  await w.push(state(1));
  assert.equal(JSON.stringify(w.shade.map((n) => n.body)), JSON.stringify(['reply 2']));
  assert.equal(w.shown.length, 2);
});

test('a withdrawn question says so under its own tag, without a sound, and then goes', async () => {
  for (const [cleared, says] of [[{ dismissed: true }, 'Handled elsewhere'], [{ read: true }, 'Read elsewhere']]) {
    const w = worker();
    const question = { kind: 'needs_input', tag: 'question', title: 'Chat', body: 'Deploy?' };
    await w.push(notify(1, question));
    await w.pushOnly(state(1, { ...question, ...cleared }));
    assert.equal(JSON.stringify(w.shade.map((n) => [n.title, n.body, n.tag])), JSON.stringify([['Chat', says, 'question']]));
    assert.equal(loud(w).length, 1);
    // The next question takes the place of the note, and keeps it.
    await w.push(notify(2, { ...question, body: 'And tag it?' }));
    await w.later();
    assert.equal(JSON.stringify(w.shade.map((n) => n.body)), JSON.stringify(['And tag it?']));
    assert.equal(loud(w).length, 2);
  }
});

// Of what one chat asked while a phone was away, a push service keeps the last
// message. The question on its screen stayed when that was about a later one.
test('a clear takes down an older question of the chat, and never a newer one', async () => {
  const question = { kind: 'needs_input', tag: 'question' };
  const older = worker();
  await older.push(notify(9, question));
  await older.push(notify(1, { tag: 'reply' }));
  await older.push(state(10, { ...question, dismissed: true }));
  assert.equal(JSON.stringify(older.shade.map((n) => n.tag)), JSON.stringify(['reply']));
  for (const other of [notify(11, question), notify(9, { ...question, daemonId: 'd2', notificationId: 'd2-9' })]) {
    const newer = worker();
    await newer.push(other);
    await newer.push(state(10, { ...question, dismissed: true }));
    assert.equal(newer.shade[0].data.notificationId, other.notificationId);
    assert.equal(newer.shade[0].body, other.body);
  }
});

// A full quota threw before the notification was shown, and nobody was told.
test('an alert is shown when the worker cannot remember it', async () => {
  const w = worker({ storageFails: true });
  await w.push(notify(1));
  assert.equal(JSON.stringify(loud(w).map((n) => n.body)), JSON.stringify(['reply 1']));
});

test('an unknown typed push is ignored, not shown as an alert', async () => {
  const w = worker();
  await w.push({ type: 'something_new', title: 'x' });
  assert.equal(loud(w).length, 0);
});

test('open pages are told to read the inbox again; the worker never calls the daemon', async () => {
  const w = worker({ windows: visibleElsewhere });
  await w.push(notify(1));
  assert.ok(w.posted.some((m) => m.type === 'omp-inbox-changed' && m.notificationId === 'd1-1'));
});

test('a tap names the exact notification, warm and cold', async () => {
  const warm = worker({ windows: [{ visibilityState: 'visible', url: scope, focus() {} }] });
  await warm.push(notify(1, { kind: 'needs_input', reqId: 7 }));
  await warm.click(warm.shade[0]);
  const open = warm.posted.find((m) => m.type === 'omp-open');
  assert.equal(open.notificationId, 'd1-1');
  assert.equal(open.sessionPath, '/a');
  const cold = worker();
  await cold.push(notify(2));
  await cold.click(cold.shade[0]);
  assert.match(cold.posted.find((m) => m.opened).opened, /&n=d1-2$/);
});

test('the active worker states its inbox version over the reply port only', () => {
  const w = worker();
  const replies = [];
  w.message({ data: { type: 'inbox-capability' }, ports: [{ postMessage: (m) => replies.push(m) }] });
  assert.equal(JSON.stringify(replies), JSON.stringify([{ inboxVersion: 2 }]));
  // Without a port there is nowhere to answer and nothing throws.
  w.message({ data: { type: 'inbox-capability' }, ports: [] });
});

test('ids the worker remembers are bounded', async () => {
  const w = worker();
  for (let i = 1; i <= 140; i++) await w.push(notify(i));
  // The oldest id has aged out of the ledger, the newest has not.
  await w.push(notify(1));
  await w.push(notify(140));
  assert.equal(loud(w).length, 141);
});
