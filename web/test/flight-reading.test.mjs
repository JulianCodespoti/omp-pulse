import test from 'node:test';
import assert from 'node:assert/strict';
import { bundleDomFixture, createDomFixture } from './support/react-dom.mjs';
import { memoryIndexedDb } from './support/memory-indexeddb.mjs';

// The list, then a fresh document. Neither has ever opened the chats online.
const code = await bundleDomFixture(`
  import {SessionListing} from '@/runtime/session-listing';
  import {loadTail, clearAllCachedHistory, saveTail, clearTail, keptTails} from '@/runtime/offline-cache';
  import {setPerformanceMode} from '@/platform/performance';
  window.lab = {SessionListing, loadTail, saveTail, clearTail, keptTails, clearAllCachedHistory, setPerformanceMode};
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
  const worker = new w.EventTarget();
  worker.controller = {};
  w.navigator.serviceWorker = worker;
  w.OmpLocal = {state: () => '{"mode":"laptop"}', keepSeen: list => kept.push(JSON.parse(list)['']?.chats ?? [])};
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
  return { listing, chat, db, worker, Event: w.Event, storage: w.localStorage, http, reads, kept, list, ...w.lab };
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
  assert.deepEqual(here.kept.at(-1).map(r => r.path),first.map(r => r.path));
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
  assert.deepEqual(f.kept.at(-1).map(r => r.path),[rows[1].path]);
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

test('a pinned chat displaces an unpinned chat, never a later live answer', async t => {
  const f = phone(t);
  f.storage.setItem('omp-pins', JSON.stringify([rows[24].path]));
  await f.list();
  assert.equal(f.reads.length, 20);
  assert.equal(f.reads[0], rows[24].path);
  assert.equal((await f.loadTail(rows[24].path, ns)).messages[0].text, rows[24].title);
  assert.equal(await f.loadTail(rows[19].path, ns), null);
  await f.clearAllCachedHistory(ns);
  assert.deepEqual(f.kept.at(-1), []);
  await f.list();
  assert.equal(f.reads.length, 20, 'clearing the phone must not immediately fetch all the messages again');
});


test('removing one chat offline still offers the others after a cold start', async t => {
  const f = phone(t);
  await f.list(rows.slice(0,3));
  await f.clearTail(rows[1].path, ns);
  const next = phone(t, f.db);
  assert.deepEqual([...(await next.keptTails(ns)).keys()], [rows[0].path, rows[2].path]);
});

test('Available offline waits for a shell that can open the copy', async t => {
  const f = phone(t);
  f.worker.controller = null;
  await f.list(rows.slice(0,2));
  assert.deepEqual(f.kept, []);
  f.worker.controller = {};
  f.worker.dispatchEvent(new f.Event('controllerchange'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.kept.at(-1).length, 2);
});

test('saved titles use the same bounded directory as the read markers', async t => {
  const source = await bundleDomFixture(`import * as directory from '@/platform/chat-directory'; window.dir=directory;`);
  const view = createDomFixture(source); t.after(view.close);
  const w = view.window;
  const writes = [];
  const bridge = {keepSeen(value) { assert.ok(value.length <= 65536); writes.push(JSON.parse(value)); }};
  const many = Array.from({length:50}, (_,i)=>({path:`/path/${i}`+'x'.repeat(2048),title:'item',reply:'not a title'}));
  const seen = { '/on': 'r:18' };
  w.dir.shareReadMarkers(bridge,seen);
  w.dir.shareCopies(bridge,many,Date.now()+60000);
  w.dir.shareReadMarkers(bridge, {...seen,'/next':'r:20','/long':'s'.repeat(65536)});
  const page = writes.at(-1);
  assert.equal(page['/on'],'r:18');assert.equal(page['/next'],'r:20');
  const count = page[''].chats.length;assert.ok(count>0 && count<50);
  assert.ok(!JSON.stringify(page).includes('not a title'));
  assert.equal(w.dir.readDirectory(page,false).copies.length,count);
  assert.equal(w.dir.readDirectory(page,true).copies.length,0);
  page[''].until = Date.now()-1;
  assert.equal(w.dir.readDirectory(page,false).copies.length,0);
  assert.equal(w.dir.readDirectory(page,false).seen['/on'],'r:18');
});

test('the other chat list hears only the state, not the offline instruction or receipt', async t => {
  const source = await bundleDomFixture(`import * as directory from '@/platform/chat-directory'; window.dir=directory;`);
  const view = createDomFixture(source); t.after(view.close);
  const dir = view.window.dir;
  let page;
  const bridge = { keepSeen(value){page=JSON.parse(value);} };
  const jobs = rows.slice(0,4).map(({path},i)=>({sessionPath:path,commandId:'after1-private-'+i,text:'do not tell',state:'saved'}));
  const changed = {...jobs[1],state:'failed',receipt:{code:'chat_changed',error:'private reason'}};
  const queue = [jobs[0],changed,jobs[1],{...jobs[2],editToken:'private'},{...jobs[3],state:'completed'}];
  dir.shareCopies(bridge,rows,Date.now()+60000,queue);
  assert.deepEqual([...page[''].chats.slice(0,4).map(c=>c.send)],['saved','review',undefined,undefined]);
  assert.doesNotMatch(JSON.stringify(page),/private|do not tell/);
  dir.shareCopies(bridge,rows,Date.now()+60000,[]);
  assert.equal(page[''].chats.some(c=>c.send),false);
});
