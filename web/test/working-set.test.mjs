import assert from 'node:assert/strict';
import test from 'node:test';
import { bundleDomFixture, createDomFixture } from './support/react-dom.mjs';
import { memoryIndexedDb } from './support/memory-indexeddb.mjs';

const code = await bundleDomFixture(`
  import { act, createElement as h } from 'react';
  import { createRoot } from 'react-dom/client';
  import { WorkingSet } from '@/app/nav/WorkingSet';
  import { createOmpStore } from '@/runtime/omp-store';
  import { markSeen } from '@/app/session-format';
  import { saveTail } from '@/runtime/offline-cache';
  const store = createOmpStore(), root = createRoot(document.getElementById('root'));
  const selected = [];
  const select = path => selected.push(path);
  window.strip = { act, store, markSeen, saveTail, selected,
    show(current) { root.render(h(WorkingSet, { store, current, select })); },
    close() { root.unmount(); },
  };
`);

const chats = Array.from({ length: 50 }, (_, i) => ({ path: '/local/' + i, title: 'Chat ' + i, revision: '2', activeAt: 1000 }));
async function fixture(t, local, remote = []) {
  const dom = createDomFixture(code, { standstill: true });
  const w = dom.window, { act, store, show, close } = w.strip;
  const reads = [], expected = [], opened = [];
  const get = w.Storage.prototype.getItem;
  w.Storage.prototype.getItem = function (key) {
    if (key.startsWith('omp-seen:')) reads.push(key);
    return get.call(this, key);
  };
  let revision = 0;
  const url = 'https://desk.test/app/';
  w.OmpLocal = {
    state: () => JSON.stringify({mode:'laptop', computers:[url]}),
    otherChats: () => JSON.stringify({ revision: String(++revision), computers: [{
      url, state:'online', chats: JSON.stringify({ sessions: remote }),
    }] }),
    expectChatOn: (...args) => expected.push(args),
    openChatOn: (...args) => { opened.push(args); return JSON.stringify({ ok:true }); },
  };
  const buttons = () => Array.from(w.document.querySelectorAll('[data-testid=working-chat]'));
  const paths = () => buttons().map(b => b.dataset.sessionPath);
  const press = (b, type) => act(async () => b.dispatchEvent(new w.MouseEvent(type, { bubbles: true })));
  const pass = ms => act(() => dom.clock.pass(ms));
  const update = sessions => act(async () => store.setState({ sessions }));
  store.setState({sessions:local});
  await act(async () => show(chats[0].path));
  t.after(async () => { await act(async () => close()); dom.close(); });
  return { ...w.strip, w, reads, buttons, paths, pass, press, expected, opened, update, polls: () => revision };
}

test('remote polls and open-chat updates do not reread the other 49 local markers', async t => {
  const remote = chats.map(row => ({ ...row }));
  const f = await fixture(t, chats, remote);
  assert.equal(f.reads.length, 49);
  assert.equal(f.paths().length, 12);
  f.reads.length = 0;
  remote[0].status = 'waiting';
  for (let i = 0; i < 10; i++) await f.pass(1000);
  assert.equal(f.polls(), 11);
  assert.equal(f.reads.length, 0);
  assert.equal(f.buttons()[0].dataset.state, 'needs-you');
  assert.equal(f.buttons()[0].dataset.computer, 'desk');
  for (let i = 0; i < 10; i++) await f.update([{...chats[0], revision:String(i + 3)}, ...chats.slice(1)]);
  assert.equal(f.reads.length, 0);
  await f.press(f.buttons()[0], 'pointerdown');
  assert.deepEqual(f.expected, [['https://desk.test/app/', chats[0].path]]);
});

test('reading the open chat touches only its own marker, and switching reveals the right unread state', async t => {
  const f = await fixture(t, chats);
  f.reads.length = 0;
  for (let i = 0; i < 10; i++) await f.act(async () => f.markSeen(chats[0].path, String(i)));
  assert.equal(f.reads.length, 10);
  assert.equal(f.reads.every(key => key === 'omp-seen:' + chats[0].path), true);
  await f.act(async () => f.show(chats[1].path));
  assert.equal(f.paths()[0], chats[0].path);
  assert.equal(f.buttons()[0].dataset.state, 'unread');
  assert.ok(!f.paths().includes(chats[1].path));
});

test('one tap opens the remote tile on its computer, not the local copy with the same title and path', async t => {
  const f = await fixture(t, chats.slice(0, 2), [chats[1]]);
  const remote = f.buttons().find(row => row.dataset.computer === 'desk');
  assert.match(remote.textContent, /desk/);
  await f.press(remote, 'click');
  assert.deepEqual(f.opened, [['https://desk.test/app/', chats[1].path]]);
  assert.equal(f.selected.length, 0);
  assert.equal(remote.getAttribute('aria-busy'), 'true');
});

test('touching a locally cached tile warms only a stale copy', async t => {
  const f = await fixture(t, chats);
  const db = memoryIndexedDb();
  f.w.indexedDB = db.indexedDB;
  await f.saveTail(chats[1].path, [{ id:'1', role:'user', text:'hello', parts:[] }]);
  db.calls.length = 0;
  await f.press(f.buttons()[0], 'pointerdown');
  assert.equal(db.calls.filter(c => c.type === 'get').length, 0);
  await f.press(f.buttons()[0], 'pointercancel');
  await f.pass(20);
  await f.update([{...chats[1], activeAt:f.w.Date.now() + 10000}]);
  await f.press(f.buttons()[0], 'pointerdown');
  assert.equal(db.calls.filter(c => c.type === 'get').length, 1);
});

test('a read receipt changes priority without replacing the session list', async t => {
  const f = await fixture(t, chats);
  const last = chats.at(-1);
  assert.ok(!f.paths().includes(last.path));
  await f.act(async () => f.markSeen(last.path, '1'));
  assert.equal(f.paths()[0], last.path);
  assert.equal(f.buttons()[0].dataset.state, 'unread');
  await f.act(async () => f.markSeen(last.path, '2'));
  assert.ok(!f.paths().includes(last.path));
});

test('a held tile cannot change targets or open a chat removed before click', async t => {
  const f = await fixture(t, chats);
  const first = f.buttons()[0];
  await f.press(first, 'pointerdown');
  await f.update([{...chats[20], status:'waiting'}, ...chats.slice(1, 15)]);
  assert.equal(f.paths()[0], chats[1].path);
  await f.press(first, 'pointerup');
  await f.press(first, 'click');
  assert.deepEqual(Array.from(f.selected), [chats[1].path]);
  await f.pass(20);
  const next = f.buttons()[0];
  assert.equal(next.dataset.sessionPath, chats[20].path);
  await f.press(next, 'pointerdown');
  await f.update(chats);
  await f.press(next, 'pointerup');
  await f.press(next, 'click');
  assert.equal(f.selected.length, 1);
});
