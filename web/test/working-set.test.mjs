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
  const pill = () => w.document.querySelector('[data-testid=session-pill]');
  const press = (b, type, x = 80, y = 45) => act(async () => {
    b.dispatchEvent(new w.MouseEvent(type, { bubbles: true, clientX:x, clientY:y, detail:1 }));
  });
  const showRecent = () => press(pill(), 'click');
  const pass = ms => act(() => dom.clock.pass(ms));
  const update = sessions => act(async () => store.setState({ sessions }));
  store.setState({sessions:local});
  await act(async () => show(chats[0].path));
  t.after(async () => { await act(async () => close()); dom.close(); });
  return { ...w.strip, w, reads, buttons, paths, pass, press, expected, opened, update, pill, showRecent, polls: () => revision };
}

test('remote polls and open-chat updates do not reread the other 49 local markers', async t => {
  const remote = chats.map(row => ({ ...row }));
  const f = await fixture(t, chats, remote);
  assert.equal(f.reads.length, 49);
  assert.equal(f.paths().length, 0);
  f.reads.length = 0;
  remote[0].status = 'waiting';
  for (let i = 0; i < 10; i++) await f.pass(1000);
  assert.equal(f.polls(), 11);
  assert.equal(f.reads.length, 0);
  assert.equal(f.pill().dataset.signal, 'ask');
  assert.equal(f.pill().dataset.computer, 'desk');
  await f.showRecent();
  assert.equal(f.paths().length, 12);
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
  await f.showRecent();
  assert.equal(f.paths()[0], chats[0].path);
  assert.equal(f.buttons()[0].dataset.state, 'unread');
  assert.ok(!f.paths().includes(chats[1].path));
});

test('selecting a remote row with the same title and path targets its computer, never the local copy', async t => {
  const f = await fixture(t, chats.slice(0, 2), [chats[1]]);
  await f.showRecent();
  const remote = f.buttons().find(row => row.dataset.computer === 'desk');
  assert.match(remote.textContent, /desk/);
  await f.press(remote, 'click');
  assert.deepEqual(f.opened, [['https://desk.test/app/', chats[1].path]]);
  assert.equal(f.selected.length, 0);
  assert.equal(f.pill().getAttribute('aria-expanded'), 'false');
  assert.equal(f.pill().dataset.computer, 'desk');
});

test('touching a local sheet row warms only a stale copy', async t => {
  const f = await fixture(t, chats);
  const db = memoryIndexedDb();
  f.w.indexedDB = db.indexedDB;
  await f.saveTail(chats[1].path, [{ id:'1', role:'user', text:'hello', parts:[] }]);
  db.calls.length = 0;
  await f.showRecent();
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
  assert.equal(f.pill().dataset.signal, 'quiet');
  assert.doesNotMatch(f.pill().textContent, /Idle/);
  await f.act(async () => f.markSeen(last.path, '1'));
  assert.equal(f.pill().dataset.signal, 'reply');
  assert.equal(f.pill().textContent, last.title);
  await f.act(async () => f.markSeen(last.path, '2'));
  assert.equal(f.pill().dataset.signal, 'quiet');
  assert.equal(f.pill().textContent, chats[1].title);
});

test('a held row cannot change targets or open a chat removed before click', async t => {
  const f = await fixture(t, chats);
  await f.showRecent();
  const first = f.buttons()[0];
  await f.press(first, 'pointerdown');
  await f.update([{...chats[20], status:'waiting'}, ...chats.slice(1, 15)]);
  assert.equal(f.paths()[0], chats[1].path);
  await f.press(first, 'pointerup');
  await f.press(first, 'click');
  assert.deepEqual(Array.from(f.selected), [chats[1].path]);
  await f.pass(500);
  await f.showRecent();
  const next = f.buttons()[0];
  assert.equal(next.dataset.sessionPath, chats[20].path);
  await f.press(next, 'pointerdown');
  await f.update(chats);
  await f.press(next, 'pointerup');
  await f.press(next, 'click');
  assert.equal(f.selected.length, 1);
});

test('one pill previews on swipe, tap brings the preview to the top, only picking a row switches', async t => {
  const f = await fixture(t, chats);
  const pill = f.pill();
  assert.equal(pill.textContent, chats[1].title);
  await f.press(pill, 'pointerdown');
  await f.press(pill, 'pointermove', 23);
  await f.press(pill, 'pointerup', 23);
  await f.press(pill, 'click', 23);
  assert.equal(pill.textContent, chats[2].title);
  assert.equal(pill.getAttribute('aria-expanded'), 'false');
  await f.press(pill, 'pointerdown');
  await f.press(pill, 'pointerup');
  await f.showRecent();
  assert.equal(pill.getAttribute('aria-expanded'), 'true');
  assert.equal(f.paths()[0], chats[2].path);
  assert.equal(new Set(f.paths()).size, 12);
  assert.equal(f.selected.length, 0);
  await f.press(f.buttons()[0], 'click');
  assert.deepEqual(Array.from(f.selected), [chats[2].path]);
});

test('cancelling a press leaves no delayed sheet and the next tap still works', async t => {
  const f = await fixture(t, chats);
  const pill = f.pill();
  await f.press(pill, 'pointerdown');
  await f.press(pill, 'pointermove', 76);
  await f.press(pill, 'pointercancel');
  await f.pass(501);
  assert.equal(f.buttons().length, 0);
  await f.press(pill, 'pointerdown');
  await f.press(pill, 'pointerup');
  await f.showRecent();
  assert.equal(f.paths()[0], chats[1].path);
});

for (const gesture of ['up', 'hold']) test(`${gesture} opens the same recent sheet`, async t => {
  const f = await fixture(t, [{...chats[1], status:'streaming'}]);
  const pill = f.pill();
  assert.equal(pill.dataset.signal, 'working');
  await f.press(pill, 'pointerdown');
  if (gesture === 'up') await f.press(pill, 'pointerup', 80, 1);
  else await f.pass(501);
  assert.equal(f.buttons().length, 1);
  assert.ok(f.w.document.querySelector('[data-testid=recent-sessions]'));
  assert.equal(f.selected.length, 0);
});

test('keyboard previews are bounded and reset on switch; no switcher with only the current session', async t => {
  const f = await fixture(t, chats.slice(0, 3));
  const key = key => f.act(async () => f.pill().dispatchEvent(new f.w.KeyboardEvent('keydown', { key, bubbles:true })));
  await key('ArrowRight');
  await key('ArrowRight');
  assert.equal(f.pill().textContent, chats[2].title);
  await key('ArrowLeft');
  assert.equal(f.pill().textContent, chats[1].title);
  await key('ArrowRight');
  await f.act(async () => f.show(chats[1].path));
  assert.equal(f.pill().textContent, chats[0].title);
  await f.update([chats[1]]);
  assert.equal(f.pill(), null);
});
