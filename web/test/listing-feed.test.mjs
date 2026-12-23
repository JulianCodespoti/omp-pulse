import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { setImmediate as settle } from 'node:timers/promises';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

// The listing as one phone holds it: named to the daemon once, moved on by the
// rows it pushes, and read over HTTP only when that is not possible.
const src = (path) => JSON.stringify(resolve(root, 'web/src', path));
const code = await bundleDomFixture(`
import {createOmpStore} from ${src('runtime/omp-store.ts')};
import {OmpSessionController} from ${src('runtime/omp-session-controller.ts')};
window.fixture = () => {
 const store = createOmpStore(), controller = new OmpSessionController(store, 'synthetic-token');
 controller.listing.hydrateSessionListFromCache = async () => {};
 return {store, controller};
};
`);
const row = (path, title = path) => ({ path, title, activeAt: 1 });

async function fixture(t, sessions = [row('/a'), row('/b')], nextCursor = 'older') {
  const dom = createDomFixture(code), w = dom.window;
  Object.assign(w, { Headers, Response, Request, TextEncoder, TextDecoder, AbortController });
  const sockets = [], reads = [], timeouts = new Map();
  let id = 0;
  w.setTimeout = (fn, ms) => { timeouts.set(++id, { fn, ms }); return id; };
  w.clearTimeout = (key) => timeouts.delete(key);
  w.setInterval = () => ++id;
  w.clearInterval = () => {};
  w.fetch = async () => ({ status: 200, headers: { get: () => 'application/json' }, body: null });
  w.WebSocket = class Socket {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    readyState = 0; sent = [];
    constructor(url) { this.url = String(url); sockets.push(this); }
    send(raw) { this.sent.push(JSON.parse(raw)); }
    close() { this.readyState = 3; this.onclose?.({}); }
    open() { this.readyState = 1; this.onopen?.({}); }
    tell(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
  };
  const { store, controller } = w.fixture();
  controller.http.fetchAuthed = (url, init) => new Promise((done, fail) => reads.push({
    query: new URL(url, 'http://x').searchParams, etag: init.headers.get('If-None-Match'), fail,
    answer: async (body, etag, status = 200) => { done(new Response(status === 304 ? null : JSON.stringify(body), { status, headers: { ETag: etag } })); for (let i = 0; i < 4; i++) await settle(); },
  }));
  t.after(() => { controller.dispose(); assert.deepEqual(dom.blocked, []); dom.close(); });
  const show = (value) => {
    Object.defineProperty(w.document, 'visibilityState', { configurable: true, value });
    w.document.dispatchEvent(new w.Event('visibilitychange'));
  };
  controller.startSessionsPolling();
  sockets[0].open();
  void controller.loadSessions();
  await settle();
  await reads[0].answer({ sessions, nextCursor, projects: [] }, '"one"');
  return {
    w, store, controller, sockets, reads, timeouts, show, socket: sockets[0],
    paths: () => store.getState().sessions.map(({ path }) => path).join(),
    pollIn: () => timeouts.get(controller.feed.sessionsTimer)?.ms,
  };
}

test('a pushed change needs no request, and leaves the other rows as they were', async (t) => {
  const f = await fixture(t);
  const { etag, browsing, limit, pinned } = f.socket.sent.at(-1);
  assert.deepEqual([etag, browsing, limit, pinned.length], ['"one"', false, 50, 0]);
  const untouched = f.store.getState().sessions[0];
  // The greeting of a daemon whose page is the one held.
  f.socket.tell({ type: 'sessions', etag: '"one"' });
  f.socket.tell({ type: 'listing', base: '"one"', etag: '"two"', rows: [row('/new'), row('/b', 'Renamed')], order: [2, 1, 0], nextCursor: 'older', projects: [] });
  assert.equal(f.paths(), '/new,/b,/a');
  assert.equal(f.store.getState().sessions[1].title, 'Renamed');
  assert.equal(f.store.getState().sessions[2], untouched);
  // No order: every row stayed where it was.
  f.socket.tell({ type: 'listing', base: '"two"', etag: '"three"', rows: [row('/a', 'Later')], nextCursor: 'older', projects: [] });
  assert.equal(f.store.getState().sessions[2].title, 'Later');
  await settle();
  assert.equal(f.reads.length, 1);
  // The next read validates the page as it now is, not as it was last fetched.
  void f.controller.loadSessions();
  await settle();
  assert.equal(f.reads[1].etag, '"three"');
});

test('a list on screen asks for each change at once, a chat alone does not', async (t) => {
  const f = await fixture(t);
  const close = f.controller.browseSessions(), closeOther = f.controller.browseSessions();
  assert.equal(f.socket.sent.at(-1).browsing, true);
  const told = f.socket.sent.length;
  close(); close();
  assert.equal(f.socket.sent.length, told, 'another list is still on screen');
  closeOther();
  assert.equal(f.socket.sent.at(-1).browsing, false);
});

for (const [name, frame] of [
  ['a change from a page this phone does not hold', { type: 'listing', base: '"other"', etag: '"two"', rows: [], nextCursor: null, projects: [] }],
  ['a change that names a row there is not', { type: 'listing', base: '"one"', etag: '"two"', rows: [], order: [0, 7], nextCursor: null, projects: [] }],
  ['news without a change', { type: 'sessions', etag: '"two"' }],
]) test(`${name} is read once, and the page read is named again`, async (t) => {
  const f = await fixture(t);
  f.socket.tell(frame);
  f.socket.tell(frame);
  await settle();
  assert.equal(f.reads.length, 2);
  assert.equal(f.paths(), '/a,/b', 'nothing is guessed meanwhile');
  await f.reads[1].answer({ sessions: [row('/c')], nextCursor: null, projects: [] }, '"two"');
  assert.equal(f.paths(), '/c');
  assert.equal(f.socket.sent.at(-1).etag, '"two"');
  assert.equal(f.reads.length, 2);
});

test('a page whose name the daemon never accepts is polled for, not asked for without end', async (t) => {
  const f = await fixture(t);
  f.socket.tell({ type: 'sessions', etag: '"other"' });
  await settle();
  await f.reads[1].answer(null, '"one"', 304);
  f.socket.tell({ type: 'sessions', etag: '"other"' });
  await settle();
  assert.equal(f.reads.length, 2);
  assert.equal(f.pollIn(), 9000);
});

test('a failed read is tried again soon although the socket is well', async (t) => {
  const f = await fixture(t);
  f.controller.feed.scheduleSessionsPoll();
  assert.ok(f.pollIn() > 40_000);
  f.socket.tell({ type: 'sessions', etag: '"two"' });
  await settle();
  f.reads[1].fail(new Error('Synthetic failure'));
  for (let i = 0; i < 4; i++) await settle();
  assert.equal(f.pollIn(), 9000);
  const [, poll] = [...f.timeouts].find(([key]) => key === f.controller.feed.sessionsTimer);
  poll.fn();
  await settle();
  assert.equal(f.reads.length, 3);
});

test('an old chat on screen is asked for by name once, without losing the pages below', async (t) => {
  const f = await fixture(t);
  void f.controller.listing.loadMoreSessions();
  await settle();
  await f.reads[1].answer({ sessions: [row('/c')], nextCursor: 'oldest', projects: [] }, '"older"');
  assert.equal(f.paths(), '/a,/b,/c');
  const gone = [];
  const release = f.controller.keepRow('/c', () => gone.push('/c'));
  await settle();
  assert.equal(f.reads.length, 2, 'its page is held already');
  release();
  f.controller.keepRow('/old', () => gone.push('/old'));
  f.controller.keepRow('/deleted', () => gone.push('/deleted'));
  await settle();
  assert.deepEqual(f.reads[2].query.getAll('pinned'), ['/old']);
  await f.reads[2].answer({ sessions: [row('/a'), row('/b'), row('/old')], nextCursor: 'older', projects: [] }, '"pinned"');
  assert.equal(f.paths(), '/a,/b,/old,/c');
  assert.deepEqual(f.reads[3].query.getAll('pinned').sort(), ['/deleted', '/old']);
  await f.reads[3].answer({ sessions: [row('/a'), row('/b'), row('/old')], nextCursor: 'older', projects: [] }, '"pinned"');
  assert.deepEqual(gone, ['/deleted']);
  assert.deepEqual([...f.socket.sent.at(-1).pinned].sort(), ['/deleted', '/old']);
  assert.equal(f.reads.length, 4);
});

test('a hidden page holds no socket; showing it reads once and names the page again', async (t) => {
  const f = await fixture(t);
  f.show('hidden');
  assert.equal(f.socket.readyState, 3);
  assert.equal(f.controller.feed.sessionsTimer, null);
  f.show('visible');
  await settle();
  assert.equal(f.sockets.length, 2);
  assert.equal(f.reads.length, 2);
  f.sockets[1].open();
  assert.equal(f.sockets[1].sent.length, 0, 'the read under way decides what is held');
  await f.reads[1].answer(null, '"one"', 304);
  assert.equal(f.sockets[1].sent.at(-1).etag, '"one"');
  f.w.dispatchEvent(new f.w.Event('focus'));
  await settle();
  assert.equal(f.reads.length, 2, 'focus alone, with the socket up, reads nothing');
});
