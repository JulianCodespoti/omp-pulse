import assert from 'node:assert/strict';
import test from 'node:test';

import {
  INBOX_SEEN_MS,
  INBOX_VISIBLE_LIMIT,
  dueSeenRows,
  parseInboxSnapshot,
  unreadCount,
  unreadForChat,
  repliesSeenInChat,
  toCheck,
  visibleInbox,
  withAckState,
} from '../src/domain/notification-inbox.ts';

const wire = (n, extra = {}) => ({
  daemonId: 'd1', notificationId: `d1-${n}`, kind: 'agent_end', title: 'omp', body: `reply ${n}`,
  sessionPath: '/a', tag: 't', read: false, dismissed: false, ...extra,
});
const item = (n, extra = {}) => ({ ...wire(n, extra), arrivedAt: n });

test('a snapshot is one daemon\u2019s list: foreign, repeated and malformed entries never show', () => {
  const snapshot = parseInboxSnapshot({
    daemonId: 'd1', cursor: 'c1',
    notifications: [wire(1), wire(1), wire(2, { daemonId: 'other' }), { ...wire(3), notificationId: 7 }, wire(4, { reqId: 9 }), null, wire(5, { sessionPath: undefined })],
  });
  assert.deepEqual(snapshot.notifications.map((n) => n.notificationId), ['d1-1', 'd1-4']);
  assert.equal(snapshot.notifications[1].reqId, 9);
  assert.equal(parseInboxSnapshot({ daemonId: 'd1', notifications: [] }), null);
  assert.equal(parseInboxSnapshot({ daemonId: '', cursor: 'c', notifications: [] }), null);
});

test('the list is newest first by the daemon counter, hides dismissed, and is bounded', () => {
  const items = Array.from({ length: INBOX_VISIBLE_LIMIT + 20 }, (_, i) => item(i + 1));
  items.push(item(500, { dismissed: true }));
  const visible = visibleInbox(items, new Map());
  assert.equal(visible.length, INBOX_VISIBLE_LIMIT);
  assert.equal(visible[0].notificationId, `d1-${INBOX_VISIBLE_LIMIT + 20}`);
  // Counters compare as numbers: 10 is newer than 9.
  assert.deepEqual(visibleInbox([item(9), item(10)], new Map()).map((n) => n.notificationId), ['d1-10', 'd1-9']);
});

test('an owed acknowledgement already counts, and state only advances', () => {
  const items = [item(1), item(2)];
  const visible = visibleInbox(items, new Map([['d1-1', 'read'], ['d1-2', 'dismissed']]));
  assert.deepEqual(visible.map((n) => [n.notificationId, n.read]), [['d1-1', true]]);
  assert.equal(unreadCount(visible), 0);
  const read = item(3, { read: true });
  assert.equal(withAckState(read, 'read'), read);
  assert.deepEqual(
    (({ read: r, dismissed }) => ({ r, dismissed }))(withAckState(item(4), 'dismissed')),
    { r: true, dismissed: true },
  );
});

test('only rows on screen long enough are due, and only those ids', () => {
  const since = new Map([['a', 1000], ['b', 2000]]);
  const due = dueSeenRows(['a', 'b', 'c'], since, 1000 + INBOX_SEEN_MS);
  assert.deepEqual(due.ids, ['a']);
  assert.equal(due.waitMs, 1000);
  assert.deepEqual(dueSeenRows(['a'], new Map(), 99999).ids, []);
});

test('the chat renders unread rows of its own conversation only, newest first, bounded', () => {
  const q = (n, extra = {}) => item(n, { kind: 'needs_input', ...extra });
  const visible = visibleInbox([q(1), q(2, { sessionPath: '/b' }), q(3), q(4, { read: true }), q(5), q(6), q(7)], new Map());
  assert.deepEqual(unreadForChat(visible, '/a').map((n) => n.notificationId), ['d1-7', 'd1-6', 'd1-5']);
  assert.deepEqual(unreadForChat(visible, null), []);
});

test('a finished reply is never a chat row; it is read when the chat is seen, a question is drawn', () => {
  const visible = visibleInbox([item(1), item(2, { kind: 'needs_input' }), item(3, { sessionPath: '/b' }), item(4, { read: true })], new Map());
  assert.deepEqual(unreadForChat(visible, '/a').map((n) => n.notificationId), ['d1-2']);
  assert.deepEqual(repliesSeenInChat(visible, '/a').map((n) => n.notificationId), ['d1-1']);
  assert.deepEqual(repliesSeenInChat(visible, null), []);
});

test('finished work is listed newest first until it is approved, read or not', () => {
  const NONE = new Map();
  const items = [
    item(1),
    item(2, { toCheck: true, sessionPath: '/b' }),
    item(3, { toCheck: true }),
    item(4, { kind: 'needs_input', reqId: 1, toCheck: false }),
    item(5, { sessionPath: '/c' }),
  ];
  const ids = (list) => list.map((entry) => entry.notificationId);
  assert.deepEqual(ids(toCheck(items, NONE, new Set())), ['d1-3', 'd1-2']);
  // Read and swiped away are not approval.
  assert.deepEqual(ids(toCheck(items.map((entry) => ({ ...entry, read: true, dismissed: true })), NONE, new Set())), ['d1-3', 'd1-2']);
  assert.deepEqual(ids(toCheck(items, new Map([['d1-3', 'checked']]), new Set())), ['d1-2']);
  assert.deepEqual(ids(toCheck(items, NONE, new Set(['d1-3']))), ['d1-2']);
  // An older computer says nothing of it.
  assert.deepEqual(toCheck([item(9)], NONE, new Set()), []);
  assert.equal(parseInboxSnapshot({ daemonId: 'd1', cursor: 'c', notifications: [wire(1)] }).notifications[0].toCheck, false);
});
