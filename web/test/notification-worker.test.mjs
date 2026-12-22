import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// The real worker source with only the browser boundaries replaced: cache
// storage, the notification shade, window clients. No token is provided and no
// fetch is available, so any attempt to call the daemon from the worker fails.
const source = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
const scope = 'https://pulse.test/app/';

function worker({ windows = [] } = {}) {
  const listeners = new Map();
  const shade = [];
  const shown = [];
  const posted = [];
  const stores = new Map();
  const caches = {
    async open(name) {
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
    setTimeout: (fn) => { fn(); return 0; },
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
  const run = async (name, event) => {
    const pending = [];
    listeners.get(name)({ ...event, waitUntil: (p) => pending.push(p) });
    await Promise.all(pending);
  };
  return {
    shade, shown, posted,
    push: (payload) => run('push', { data: { json: () => payload } }),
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

test('with the app in front, a push needing no notification posts no placeholder', async () => {
  const w = worker({ windows: visibleElsewhere });
  await w.push(state(1));
  assert.equal(w.shown.length, 0);
  assert.equal(JSON.stringify(w.posted.map((m) => m.type)), JSON.stringify(['omp-inbox-changed']));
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
  assert.equal(JSON.stringify(replies), JSON.stringify([{ inboxVersion: 1 }]));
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
