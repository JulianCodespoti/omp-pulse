import assert from 'node:assert/strict';
import test from 'node:test';
import { bundleDomFixture, createDomFixture } from './support/react-dom.mjs';
import { memoryIndexedDb } from './support/memory-indexeddb.mjs';

const code = await bundleDomFixture(`
  import { act, createElement as h } from 'react';
  import { createRoot } from 'react-dom/client';
  import { WorkingSet } from '@/app/nav/WorkingSet';
  import { setChatIcon } from '@/app/nav/check-ins';
  import { fingerprint } from '@/app/nav/control-room';
  import { createOmpStore } from '@/runtime/omp-store';
  import { markSeen } from '@/app/session-format';
  import { Notices } from '@/app/Notices';
  import { seedDraft } from '@/app/composer/use-draft';
  import { saveTail } from '@/runtime/offline-cache';
  const store = createOmpStore(), root = createRoot(document.getElementById('root'));
  const selected = [];
  const select = path => selected.push(path);
  window.strip = { act, store, markSeen, saveTail, selected,
    seedDraft,
    icon(path, name) { setChatIcon(fingerprint(window.location.origin, path), name); },
    show(current) { root.render(h('div', null, h(WorkingSet, { store, current, select }), h(Notices))); },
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
  const buttons = () => Array.from(w.document.querySelectorAll('[data-testid=working-chat]:not([aria-current])'));
  const paths = () => buttons().map(b => b.dataset.sessionPath);
  const press = (b, type) => act(async () => b.dispatchEvent(new w.MouseEvent(type, { bubbles: true })));
  const pass = ms => act(() => dom.clock.pass(ms));
  const update = sessions => act(async () => store.setState({ sessions }));
  store.setState({sessions:local});
  await act(async () => show(chats[0].path));
  t.after(async () => { await act(async () => close()); dom.close(); });
  return { ...w.strip, w, reads, buttons, paths, pass, press, expected, opened, update, polls: () => revision };
}

test('tabs draw the drawer icon and follow changes on this computer without renaming the tab', async t => {
  const row = { ...chats[0], title: 'Fix Orion notifications' };
  const f = await fixture(t, [row], [row]);
  const active = f.w.document.querySelector('[aria-current=page]');
  const [remote] = f.buttons();
  const drawn = (button, name) => assert.ok(button.querySelector(`[data-chat-icon="${name}"] svg`));
  drawn(active, 'Bell');
  drawn(remote, 'Bell');
  await f.act(async () => f.icon(row.path, 'Star'));
  drawn(active, 'Star');
  drawn(remote, 'Bell');
  assert.equal(active.textContent, 'Orion');
  await f.act(async () => f.icon(row.path, null));
  drawn(active, 'Bell');
});

test('open tabs rank by assistant text across computers, not prompts, tool activity, reads or file times', async t => {
  const rows = [
    { ...chats[0], snippet: { role: 'assistant', lastReplyAt: 100 } },
    { ...chats[1], snippet: { role: 'user', lastReplyAt: 300 } },
    { ...chats[2], snippet: { role: 'assistant', lastReplyAt: 100 } },
    { ...chats[3], snippet: { role: 'user' }, activeAt: 9999 },
  ];
  const remote = [{ ...chats[4], snippet: { role: 'assistant', lastReplyAt: 200 } }];
  const f = await fixture(t, rows, remote);
  const order = () => Array.from(f.w.document.querySelectorAll('[data-testid=working-chat]'), b => b.dataset.sessionPath);
  const expected = [1, 4, 0, 2, 3].map(i => chats[i].path);
  assert.deepEqual(order(), expected);
  await f.act(async () => f.show(chats[2].path));
  await f.update(rows.map((row, i) => i === 0 ? {
    ...row, activeAt: 9000, mtime: 10000, revision: '3', snippet: { role: 'user', lastReplyAt: 100 },
  } : row));
  assert.deepEqual(order(), expected);
  remote[0].snippet.lastReplyAt = 400;
  await f.pass(1000);
  assert.deepEqual(order(), [4, 1, 0, 2, 3].map(i => chats[i].path));
  await f.update(rows.map((row, i) => i === 2 ? { ...row, snippet: { role: 'assistant', lastReplyAt: 500 } } : row));
  assert.deepEqual(order(), [2, 4, 1, 0, 3].map(i => chats[i].path));
  assert.equal(f.w.document.querySelector('[aria-current=page]').dataset.sessionPath, chats[2].path);
});

test('a new agent reply waits for the tap to finish before moving the tab under it', async t => {
  const f = await fixture(t, chats.slice(0, 3));
  const first = f.buttons()[0];
  await f.press(first, 'pointerdown');
  await f.update([chats[0], chats[1], { ...chats[2], snippet: { role: 'assistant', lastReplyAt: 400 } }]);
  assert.equal(f.buttons()[0], first);
  await f.press(first, 'pointerup');
  await f.press(first, 'click');
  assert.deepEqual(Array.from(f.selected), [chats[1].path]);
  await f.pass(20);
  assert.deepEqual(f.paths(), [chats[2].path, chats[1].path]);
});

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
  const waiting = f.buttons().find(b => b.dataset.state === 'needs-you');
  assert.equal(waiting.dataset.computer, 'desk');
  assert.equal(f.paths()[0], chats[1].path, 'status changes do not move open tabs');
  for (let i = 0; i < 10; i++) await f.update([{...chats[0], revision:String(i + 3)}, ...chats.slice(1)]);
  assert.equal(f.reads.length, 0);
  await f.press(waiting, 'pointerdown');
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

test('the active tab has one button; closing from its menu switches to its neighbour and preserves drafts and undo', async t => {
  const f = await fixture(t, chats.slice(0, 3));
  const doc = f.w.document;
  const active = doc.querySelector('[aria-current=page]');
  assert.equal(active.dataset.sessionPath, chats[0].path);
  assert.equal(active.closest('[data-tab]').querySelectorAll('button').length, 1);
  f.seedDraft(chats[0].path, 'Unsent');
  await f.press(active, 'click');
  await f.press([...doc.querySelectorAll('button')].find(b => b.textContent === 'Close tab'), 'click');
  assert.deepEqual(Array.from(f.selected), [chats[1].path]);
  await f.act(async () => f.show(chats[1].path));
  assert.deepEqual(f.paths(), [chats[2].path]);
  await f.press([...doc.querySelectorAll('button')].find(b => b.textContent === 'Undo'), 'click');
  assert.deepEqual(Array.from(f.selected), [chats[1].path, chats[0].path]);
  assert.match(f.buttons()[0].getAttribute('aria-label'), /Draft/);
  await f.act(async () => f.show(null));
  assert.equal(doc.querySelector('[aria-current]'), null);
  assert.deepEqual(f.paths(), chats.slice(0, 3).map(c => c.path));
});

test('manual order survives switching until a newer reply, without losing a custom tab name', async t => {
  const rows = chats.slice(0, 3).map((row, i) => ({ ...row, snippet: { role: 'assistant', lastReplyAt: 300 - i } }));
  const f = await fixture(t, rows);
  const doc = f.w.document;
  const action = text => [...doc.querySelectorAll('button')].find(b => b.textContent.trim() === text);
  await f.press(doc.querySelector('[aria-current=page]'), 'click');
  const input = doc.querySelector('input[maxlength="12"]');
  await f.act(async () => {
    Object.getOwnPropertyDescriptor(f.w.HTMLInputElement.prototype, 'value').set.call(input, 'Local');
    input.dispatchEvent(new f.w.Event('input', { bubbles:true }));
  });
  await f.press(action('Save name'), 'click');
  await f.press(doc.querySelector('[aria-current=page]'), 'click');
  await f.press(action('Move right'), 'click');
  await f.act(async () => f.show(null));
  assert.equal(f.paths()[1], chats[0].path);
  assert.equal(f.buttons()[1].textContent, 'Local');
  assert.equal(f.store.getState().sessions[0].title, 'Chat 0');
  await f.update([rows[0], rows[1], { ...rows[2], snippet: { role: 'assistant', lastReplyAt: 400 } }]);
  assert.deepEqual(f.paths(), [chats[2].path, chats[0].path, chats[1].path]);
  assert.equal(f.buttons()[1].textContent, 'Local');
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

test('a read receipt clears the dot without moving the newly visible tab', async t => {
  const f = await fixture(t, chats);
  const last = chats.at(-1);
  assert.ok(!f.paths().includes(last.path));
  await f.act(async () => f.markSeen(last.path, '1'));
  const tab = f.buttons().at(-1);
  assert.equal(tab.dataset.sessionPath, last.path);
  assert.equal(tab.dataset.state, 'unread');
  assert.ok(tab.querySelector('[data-slot="status-dot"]'));
  await f.act(async () => f.markSeen(last.path, '2'));
  assert.equal(f.buttons().at(-1), tab);
  assert.equal(tab.querySelector('[data-slot="status-dot"]'), null);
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
  const next = f.buttons().find(b => b.dataset.sessionPath === chats[20].path);
  assert.ok(next);
  await f.press(next, 'pointerdown');
  await f.update(chats.filter(c => c.path !== chats[20].path));
  await f.press(next, 'pointerup');
  await f.press(next, 'click');
  assert.equal(f.selected.length, 1);
});
