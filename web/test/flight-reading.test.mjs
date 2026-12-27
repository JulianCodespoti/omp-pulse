import test from 'node:test';
import assert from 'node:assert/strict';
import { bundleDomFixture, createDomFixture } from './support/react-dom.mjs';
import { memoryIndexedDb } from './support/memory-indexeddb.mjs';

// The list, then a fresh document. Neither has ever opened the chats online.
const code = await bundleDomFixture(`
  import {SessionListing} from '@/runtime/session-listing';
  import {loadTail, clearAllCachedHistory, saveTail} from '@/runtime/offline-cache';
  import {setPerformanceMode} from '@/platform/performance';
  window.lab = {SessionListing, loadTail, saveTail, clearAllCachedHistory, setPerformanceMode};
`);
const ns = 'cred-first';
const rows = Array.from({ length: 26 }, (_, i) => ({ path: `/chat/${i}`, title: `Chat ${i}`, latestEntryId: `a${i}`, revision: '1' }));
const entry = (id, text) => ({type:'message', id, message:{role:'assistant',content:[{type:'text', text}]}});
function phone(t, db = memoryIndexedDb()) {
  const view = createDomFixture(code);
  t.after(view.close);
  const { window: w } = view;
  const reads = [], kept = [];
  w.indexedDB = db.indexedDB;
  w.OmpOutbox = {};
  w.OmpLocal = {state: () => '{"mode":"laptop"}', keepOffline: (key, list) => kept.push([key, JSON.parse(list)])};
  const http = { token: 'paired', async request(url) {
    const path = new URL(url, 'http://synthetic.invalid').searchParams.get('session');
    reads.push(path);
    const row = rows.find(r => r.path === path);
    return {entries:[entry(row.latestEntryId, row.title)],endOffset:109,nextBefore:null};
  }};
  const chat = {path:null};
  const listing = new w.lab.SessionListing({http, cacheNamespace:ns, chat});
  const list = async (sessions = rows) => {
    listing.firstPage = {scope:{pinned:[],includeLive:true},result:{page:{sessions}}};
    await listing.saveFirstPage();
  };
  return { listing, chat, db, http, reads, kept, list, ...w.lab };
}

test('a phone keeps twenty unopened chats for the next start, without rereading unchanged pages', async t => {
  const here = phone(t);
  await here.list();
  const next = phone(t, here.db);
  const first = rows.slice(0,20);
  for (const row of first) {
    const cached = await next.loadTail(row.path, ns);
    assert.equal(cached?.messages[0].text, row.title);
    assert.equal(cached.place.to,109);
    assert.equal(await next.loadTail(row.path,'cred-other'),null);
  }
  assert.equal(here.kept.at(-1)[0],ns);
  assert.deepEqual(here.kept.at(-1)[1].map(r => r.path),first.map(r => r.path));
  await next.list();
  assert.deepEqual(next.reads,[]);
  await next.list([{...rows[0], revision:'2'},...rows.slice(1)]);
  assert.deepEqual(next.reads,[rows[0].path]);
});

test('a failed chat does not hide the next one or count as a copy', async t => {
  const f = phone(t);
  const read = f.http.request;
  f.http.request = url => /%2F0&/.test(url) ? Promise.reject(new Error('link down')) : read(url);
  await f.list(rows.slice(0,2));
  assert.equal((await f.loadTail(rows[1].path, ns))?.messages[0].text, rows[1].title);
  assert.deepEqual(f.kept.at(-1)[1].map(r => r.path),[rows[1].path]);
});

for (const action of ['leave', 'clear', 'read']) test(`a late copy cannot undo ${action}`, async t => {
  const f = phone(t);
  const row = rows[0];
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  f.http.request = async () => { started.resolve(); await gate.promise; return {entries:[entry(row.latestEntryId,'old')],endOffset:109}; };
  const saving = f.list([row]);
  assert.equal(await Promise.race([saving.then(()=>false), started.promise.then(()=>true)]),true);
  if (action === 'leave') f.listing.retire();
  if (action === 'clear') await f.clearAllCachedHistory(ns);
  if (action === 'read') await f.saveTail(row.path,[{id:'new',role:'assistant',text:'new',parts:[]}],ns);
  gate.resolve();
  await saving;
  const saved = await f.loadTail(row.path,ns);
  assert.equal(saved?.messages[0]?.text,action === 'read' ? 'new' : undefined);
});

test('data saver does not start background downloads', async t => {
  const f = phone(t);
  f.setPerformanceMode('saver');
  await f.list();
  assert.deepEqual(f.reads,[]);
});
