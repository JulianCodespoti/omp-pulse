import assert from 'node:assert/strict';
import test from 'node:test';

import { importBundled } from './support/bundle-module.mjs';

const { NotificationInbox } = await importBundled('web/src/runtime/notification-inbox.ts');
const { INBOX_ACK_BATCH } = await importBundled('web/src/domain/notification-inbox.ts');
const { closeSettledNotifications } = await importBundled('web/src/platform/service-worker.ts');

const wire = (n, extra = {}) => ({
  daemonId: 'd1', notificationId: `d1-${n}`, kind: 'agent_end', title: 'omp', body: `reply ${n}`,
  sessionPath: '/a', tag: 't', read: false, dismissed: false, ...extra,
});
const snapshot = (notifications, daemonId = 'd1') => ({ daemonId, cursor: 'c', notifications });
const failure = (name, status) => Object.assign(new Error(name), { name, ...(status ? { status } : {}) });

function memoryStorage(initial = null) {
  let saved = initial;
  return { load: () => saved, save: (value) => { saved = value; }, get saved() { return saved; } };
}

function harness({ role = 'control', list, storage, now = () => 1000 } = {}) {
  const calls = { ack: [], list: 0 };
  const state = { list: list ?? snapshot([wire(1), wire(2), wire(3, { sessionPath: '/b' })]), ackError: null, listError: null, role };
  const api = {
    async list() { calls.list++; if (state.listError) throw state.listError; return state.list; },
    async ack(body) { if (state.ackError) throw state.ackError; calls.ack.push(body); },
    async role() { return state.role; },
  };
  const inbox = new NotificationInbox({ api, storage, now, pollMs: 0 });
  return { inbox, calls, state, ids: () => inbox.view().visible.map((n) => n.notificationId), unread: () => inbox.view().unread };
}

test('acknowledgements name exactly the ids asked for, never the session', async () => {
  const h = harness();
  await h.inbox.refresh();
  assert.equal(h.unread(), 3);
  assert.equal(h.inbox.markRead(['d1-1']), true);
  await h.inbox.flush();
  assert.deepEqual(h.calls.ack, [{ daemonId: 'd1', ids: ['d1-1'], state: 'read' }]);
  // d1-2 shares the conversation and stays unread, locally and on the daemon.
  assert.equal(h.unread(), 2);
  assert.deepEqual(h.inbox.view().visible.filter((n) => !n.read).map((n) => n.notificationId), ['d1-3', 'd1-2']);
});

test('an unknown id, a repeat and an already-read id send nothing', async () => {
  const h = harness({ list: snapshot([wire(1, { read: true }), wire(2)]) });
  await h.inbox.refresh();
  h.inbox.markRead(['nope', 'd1-1']);
  h.inbox.markRead(['d1-2']);
  h.inbox.markRead(['d1-2']);
  await h.inbox.flush();
  assert.deepEqual(h.calls.ack.map((c) => c.ids), [['d1-2']]);
});

test('a read-only device lists the inbox and never mutates it', async () => {
  const h = harness({ role: 'read' });
  await h.inbox.refresh();
  assert.equal(h.inbox.markRead(['d1-1']), false);
  assert.equal(h.inbox.dismiss(['d1-1']), false);
  assert.equal(h.calls.ack.length, 0);
  assert.equal(h.unread(), 3);
  assert.equal(h.inbox.getSnapshot().canMutate, false);
});

test('nothing is sent before the device role is known', async () => {
  const h = harness();
  h.state.role = null;
  await h.inbox.refresh();
  assert.equal(h.inbox.markRead(['d1-1']), false);
  assert.equal(h.calls.ack.length, 0);
});

test('a refusal as read-only reverts what was applied locally', async () => {
  const h = harness();
  await h.inbox.refresh();
  h.state.ackError = failure('ForbiddenError', 403);
  h.inbox.markRead(['d1-1']);
  await h.inbox.flush();
  await h.inbox.refresh();
  assert.equal(h.inbox.getSnapshot().canMutate, false);
  assert.equal(h.inbox.getSnapshot().pending.size, 0);
  assert.equal(h.unread(), 3);
});

test('offline acknowledgements are kept, survive a reload, and go out when the daemon is back', async () => {
  const storage = memoryStorage();
  const h = harness({ storage });
  await h.inbox.refresh();
  h.state.ackError = new TypeError('Failed to fetch');
  h.inbox.markRead(['d1-1']);
  h.inbox.dismiss(['d1-2']);
  await h.inbox.flush();
  assert.equal(h.inbox.getSnapshot().phase, 'offline');
  assert.deepEqual(h.ids(), ['d1-3', 'd1-1']);
  assert.equal(storage.saved.pending.length, 2);
  // The page reloads while still offline: owed changes come back from storage.
  const reloaded = harness({ storage });
  reloaded.state.ackError = h.state.ackError;
  await reloaded.inbox.refresh();
  assert.deepEqual(reloaded.ids(), ['d1-3', 'd1-1']);
  // Reconnected: the next refresh sends them, dismissed and read as their own exact sets.
  reloaded.state.ackError = null;
  await reloaded.inbox.refresh();
  await reloaded.inbox.flush();
  assert.deepEqual(reloaded.calls.ack, [
    { daemonId: 'd1', ids: ['d1-2'], state: 'dismissed' },
    { daemonId: 'd1', ids: ['d1-1'], state: 'read' },
  ]);
  assert.equal(reloaded.inbox.getSnapshot().pending.size, 0);
  assert.equal(storage.saved, null);
});

test('a read never downgrades a dismissal owed for the same id', async () => {
  const h = harness();
  await h.inbox.refresh();
  h.state.ackError = new TypeError('offline');
  h.inbox.dismiss(['d1-1']);
  h.inbox.markRead(['d1-1']);
  await h.inbox.flush();
  assert.equal(h.inbox.getSnapshot().pending.get('d1-1'), 'dismissed');
});

test('owed acknowledgements belong to the daemon that was asked', async () => {
  const storage = memoryStorage({ daemonId: 'old', pending: [['old-1', 'read']] });
  const h = harness({ storage, list: snapshot([wire(1)], 'd1') });
  await h.inbox.refresh();
  assert.equal(h.calls.ack.length, 0);
  assert.equal(h.inbox.getSnapshot().pending.size, 0);
  assert.equal(storage.saved, null);
  assert.equal(h.inbox.getSnapshot().daemonId, 'd1');
});

test('a revoked credential drops the list and everything owed', async () => {
  const storage = memoryStorage();
  const h = harness({ storage });
  await h.inbox.refresh();
  h.state.ackError = new TypeError('offline');
  h.inbox.markRead(['d1-1']);
  await h.inbox.flush();
  h.state.listError = failure('AuthError', 401);
  await h.inbox.refresh();
  assert.equal(h.inbox.getSnapshot().phase, 'unauthorized');
  assert.deepEqual(h.ids(), []);
  assert.equal(storage.saved, null);
  h.state.listError = null;
  h.inbox.invalidate();
  assert.equal(h.calls.list, 2, 'no further reads after revocation');
});

test('acknowledgements are bounded per request and a refused batch cannot block the rest', async () => {
  const many = Array.from({ length: INBOX_ACK_BATCH * 2 + 5 }, (_, i) => wire(i + 1));
  const h = harness({ list: snapshot(many) });
  await h.inbox.refresh();
  h.inbox.markRead(many.map((n) => n.notificationId));
  await h.inbox.flush();
  assert.deepEqual(h.calls.ack.map((c) => c.ids.length), [INBOX_ACK_BATCH, INBOX_ACK_BATCH, 5]);

  const refused = harness({ list: snapshot([wire(1), wire(2)]) });
  await refused.inbox.refresh();
  refused.state.ackError = failure('Error', 400);
  refused.inbox.markRead(['d1-1']);
  await refused.inbox.flush();
  assert.equal(refused.inbox.getSnapshot().pending.size, 0);
});

test('a tap before its row arrived reads that row alone once it does', async () => {
  const h = harness({ list: snapshot([wire(1)]) });
  await h.inbox.refresh();
  h.inbox.noteTap('d1-2');
  h.state.list = snapshot([wire(1), wire(2), wire(3)]);
  await h.inbox.refresh();
  await h.inbox.flush();
  assert.deepEqual(h.calls.ack, [{ daemonId: 'd1', ids: ['d1-2'], state: 'read' }]);
});

test('concurrent invalidations coalesce into one follow-up read', async () => {
  const h = harness();
  const first = h.inbox.refresh();
  h.inbox.invalidate();
  h.inbox.invalidate();
  await first;
  assert.equal(h.calls.list, 2);
});

test('told how far the inbox goes, it is read only when that is news', async () => {
  const h = harness();
  h.inbox.changed('d1', 'c');
  await h.inbox.refresh();
  const { list } = h.calls;
  h.inbox.changed('d1', 'c');
  assert.equal(h.calls.list, list, 'the greeting of a new connection names what is held already');
  h.inbox.changed('d1', 'd');
  await h.inbox.refresh();
  assert.ok(h.calls.list > list);
  h.state.listError = new TypeError('offline');
  await h.inbox.refresh();
  const offline = h.calls.list;
  h.inbox.changed('d1', 'c');
  assert.equal(h.calls.list, offline + 1, 'a list that could not be read is read again whatever it held');
});

test('the background poll rests while changes are pushed, except for what is still owed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  globalThis.window = { addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout };
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  let pushed = true, reads = 0, failing = false;
  const inbox = new NotificationInbox({
    api: { list: async () => { reads++; return snapshot([wire(1)]); }, ack: async () => { if (failing) throw new TypeError('offline'); }, role: async () => 'control' },
    pollMs: 1000, isPushed: () => pushed,
  });
  const tick = async () => { t.mock.timers.tick(1000); for (let i = 0; i < 20; i++) await Promise.resolve(); };
  inbox.start();
  await inbox.refresh();
  const started = reads;
  await tick();
  assert.equal(reads, started);
  pushed = false;
  await tick();
  assert.equal(reads, started + 1, 'the socket is down');
  pushed = true;
  failing = true;
  inbox.markRead(['d1-1']);
  await inbox.flush();
  await tick();
  assert.equal(reads, started + 2, 'an acknowledgement is still owed');
  inbox.stop();
});

test('clearing local state forgets the list and its owed changes', async () => {
  const storage = memoryStorage();
  const h = harness({ storage });
  await h.inbox.refresh();
  h.state.ackError = new TypeError('offline');
  h.inbox.markRead(['d1-1']);
  await h.inbox.flush();
  h.inbox.clearLocal();
  assert.deepEqual(h.ids(), []);
  assert.equal(storage.saved, null);
});

// An iPhone is not told what was read elsewhere, and any phone can have been
// away for too long. That stayed until it was swiped away. So did a note of the
// worker when it was stopped before it had closed it.
test('opening the app takes down what was settled while it was closed', async (t) => {
  const up = (id, daemonId = 'd1') => ({ data: { daemonId, notificationId: id }, close() { this.closed = true; } });
  const note = { tag: 'omp-pulse-quiet', data: {}, close() { this.closed = true; } };
  const settled = [up('d1-3'), up('d1-4'), up('d1-1'), note];
  const waiting = [up('d1-5'), up('d1-9'), up('d2-2', 'd2'), { data: null, close() { this.closed = true; } }];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const registration = { getNotifications: async () => [...settled, ...waiting] };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true, value: { serviceWorker: { getRegistration: async () => registration } },
  });
  globalThis.document = { hidden: true };
  t.after(() => {
    Object.defineProperty(globalThis, 'navigator', previous);
    delete globalThis.document;
  });
  let closing;
  const inbox = new NotificationInbox({
    api: {
      // d1-1 has been forgotten, and d1-9 came after this answer was given.
      list: async () => ({
        ...snapshot([wire(3, { kind: 'needs_input', read: true, dismissed: true }), wire(4, { read: true }), wire(5)]),
        cursor: 'v1.d1.8',
      }),
      ack: async () => {}, role: async () => 'control',
    },
    onSnapshot: (current) => { closing = closeSettledNotifications(current); },
    pollMs: 0,
  });
  await inbox.refresh();
  await closing;
  assert.ok(settled.every((n) => !n.closed), 'a page in the background leaves them to the worker');
  document.hidden = false;
  await inbox.refresh();
  await closing;
  assert.ok(settled.every((n) => n.closed), 'read, answered or forgotten');
  assert.ok(waiting.every((n) => !n.closed), 'unread, newer, from another computer, or not ours');
});

test('approving goes to the daemon as its own state, over a read still owed, and survives a reload', async () => {
  const storage = memoryStorage();
  const h = harness({ storage, list: snapshot([wire(1, { toCheck: true }), wire(2)]) });
  await h.inbox.refresh();
  h.state.ackError = failure('NetworkError');
  h.inbox.markRead(['d1-1']);
  h.inbox.check(['d1-1', 'd1-2']);
  // Read it already was: no step back.
  h.inbox.markRead(['d1-1']);
  await h.inbox.flush();
  assert.deepEqual(storage.saved.pending, [['d1-1', 'checked']], 'nothing to approve in the second');

  const again = harness({ storage, list: snapshot([wire(1, { toCheck: true }), wire(2)]) });
  await again.inbox.refresh();
  await again.inbox.flush();
  assert.deepEqual(again.calls.ack, [{ daemonId: 'd1', ids: ['d1-1'], state: 'checked' }]);
  assert.equal(again.inbox.getSnapshot().items[0].toCheck, false);
});
