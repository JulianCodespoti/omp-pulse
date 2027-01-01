import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';
const require = createRequire(resolve(root, 'web/package.json'));
// Exercise the real controller listing transport/validation and real React UI,
// with only the authenticated HTTP boundary replaced by a synthetic catalogue.
const code = await bundleDomFixture(`
 import {createElement as h,act} from ${JSON.stringify(require.resolve('react'))};
 import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
 import {SessionSwitcher} from ${JSON.stringify(resolve(root, 'web/src/app/nav/SessionSwitcher.tsx'))};
 import {createOmpStore} from ${JSON.stringify(resolve(root, 'web/src/runtime/omp-store.ts'))};
 import {OmpSessionController} from ${JSON.stringify(resolve(root, 'web/src/runtime/omp-session-controller.ts'))};
 import {ListingSocket} from ${JSON.stringify(resolve(root, 'web/src/runtime/listing-socket.ts'))};
 import {usePanels} from ${JSON.stringify(resolve(root, 'web/src/app/nav/panels.ts'))};
 import {togglePin} from ${JSON.stringify(resolve(root, 'web/src/app/session-format.ts'))};
 import * as queue from ${JSON.stringify(resolve(root, 'web/src/runtime/offline-queue.ts'))};
 import {reportLinkError} from ${JSON.stringify(resolve(root, 'web/src/runtime/link-state.ts'))};
 window.remoteSilent = () => reportLinkError(new TypeError('no answer'));
 window.queue = queue;
 const calls={switch:[],switcherProject:null,projects:false};
 function Probe(){const p=usePanels();calls.switcherProject=p.switcherProject;calls.projects=p.projects;return null;}
 ListingSocket.prototype.connectSessionsSocket=function(){};
 window.fixture={act,calls,togglePin,mount:(sessions,currentPath,options)=>{
  const store=createOmpStore();
  store.getState().setSessionPage(options.main??sessions,'main-next','main-filter-alpha');
  store.getState().setSessionProjects([{cwd:'/main-project',label:'Main',activeSessions:1}]);
  const requests=[],controllers=[];
  const makeController=()=>{
   const controller=new OmpSessionController(store,'synthetic-token-'+controllers.length);
   controllers.push(controller);
   controller.http.fetchAuthed=(url,init)=>{
    if(!url.startsWith('/api/sessions?'))throw Error('Unexpected request '+url);
    const params=new URL(url,'http://synthetic.invalid').searchParams;
    const request={url,init,controller,params};requests.push(request);
    if(options.manual)return new Promise((resolve,reject)=>Object.assign(request,{resolve,reject}));
    const q=params.get('q')??'';
    const matches=sessions.filter(row=>!q||[row.title,row.cwd,row.id].some(value=>value?.toLowerCase().includes(q)))
      .sort((a,b)=>b.activeAt-a.activeAt);
    const page=matches.slice(0,Number(params.get('limit')));
    for(const path of params.getAll('pinned')){
     const pinned=matches.find(row=>row.path===path);
     if(pinned&&!page.some(row=>row.path===path))page.push(pinned);
    }
    return Promise.resolve(new Response(JSON.stringify({sessions:page,nextCursor:matches.length>Number(params.get('limit'))?'older':null})));
   };
   return controller;
  };
  let controller=makeController(),active=options.active??true;
  const r=createRoot(document.getElementById('root'));
  const render=()=>r.render(h('div',null,h(SessionSwitcher,{controller,active,currentPath,
   onSwitch:p=>calls.switch.push(p)}),h(Probe)));
  render();return {store,requests,controllers,render,unmount:()=>r.unmount(),
   setActive:value=>{active=value;render()},
   replaceController:()=>{controller.dispose();controller=makeController();render()}};
 }};
`, []);
const session = (i, extra = {}) => ({ path: `/synthetic/s${i}.jsonl`, id: `session-${i}`, title: `Conversation ${i}`, cwd: `/synthetic/projects/project-${i % 2}`, activeAt: 1700000000000 - i * 60000, ...extra });
const listingSnapshot = store => JSON.stringify(Object.fromEntries(['sessions', 'sessionsNextCursor', 'sessionsScope', 'sessionsLoadingMore', 'sessionsUpdatedAt', 'sessionProjects'].map(key => [key, store.getState()[key]])));
const authority = { daemonInstanceId: 'synthetic-daemon', revision: 1, bindingEpoch: 1, owner: { kind: 'none' }, turn: 'idle', confidence: 'confirmed', connection: 'connected', observedAt: 1, activity: null, capabilities: { read: true } };
async function fixture(t, sessions, currentPath = null, options = {}) {
 const dom = createDomFixture(code), w = dom.window, { act, calls } = w.fixture; let mounted;
 // Retry asks the link (runtime/link-state.ts); answer it so the probe is not a blocked network call.
 Object.assign(w, { Headers, Response, Request, TextEncoder, TextDecoder, SyntaxError, fetch: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }) });
 for (const [key, value] of Object.entries(options.storage ?? {})) w.localStorage.setItem(key, value);
 if (options.app) w.OmpLocal = options.app;
 await act(async () => { mounted = w.fixture.mount(sessions, currentPath, options) });
 t.after(async () => { try { await act(async () => mounted.unmount()); for (const controller of mounted.controllers) controller.dispose(); assert.deepEqual(dom.blocked, []) } finally { dom.close() } });
 const rows = () => Array.from(w.document.querySelectorAll('[data-testid="session-row"]'));
 const press = async (row, ms = 650) => {
  await act(async () => { row.dispatchEvent(new w.MouseEvent('pointerdown', { bubbles: true, button: 0 })) });
  await act(async () => { await new Promise(done => w.setTimeout(done, ms)) });
  await act(async () => { row.dispatchEvent(new w.MouseEvent('pointerup', { bubbles: true, button: 0 })); row.click() });
 };
 const sections = () => Array.from(w.document.querySelectorAll('[data-testid="switcher-sessions"] section')).map(s => [s.getAttribute('aria-label'), Array.from(s.querySelectorAll('[data-testid="session-row"]')).map(r => r.dataset.sessionPath)]);
 const reply = (index, body, options = {}) => act(async () => mounted.requests[index].resolve(new Response(options.status === 304 ? null : options.raw ?? JSON.stringify(body), { status: options.status ?? 200, headers: options.etag ? { ETag: options.etag } : {} })));
 const visibility = value => act(async () => { Object.defineProperty(w.document, 'visibilityState', { configurable: true, value }); w.document.dispatchEvent(new w.Event('visibilitychange')) });
 return { ...mounted, w, act, calls, rows, reply, visibility, press, sections, togglePin: w.fixture.togglePin, paths: () => rows().map(r => r.dataset.sessionPath), byId: id => w.document.querySelector(`[data-testid="${id}"]`) };
}
for (const count of [12, 50]) test(`the drawer reads each of ${count} local markers once and updates unread on tap`, async t => {
 const sessions = Array.from({length:count}, (_, i) => session(i, {revision:'2'}));
 const first = sessions[0].path;
 const f = await fixture(t, [], null, {manual:true, storage:{['omp-seen:'+first]:'r:1'}});
 const reads = new Map();
 const get = f.w.Storage.prototype.getItem;
 f.w.Storage.prototype.getItem = function (key) {
  if (key.startsWith('omp-seen:')) reads.set(key, (reads.get(key) ?? 0) + 1);
  return get.call(this, key);
 };
 await f.reply(0, {sessions, nextCursor:null});
 assert.equal(f.rows().length, count);
 assert.equal(reads.size, count);
 assert.equal(Math.max(...reads.values()), 1);
 assert.equal(f.rows()[0].dataset.state, 'unread');
 await f.act(async () => f.rows()[0].click());
 assert.equal(f.rows()[0].dataset.state, 'idle');
});
test('recents use independent newest-first bounded listing, not the main list filter', async t => {
 const corpus = Array.from({ length: 14 }, (_, i) => session(i)).reverse();
 const f = await fixture(t, corpus, null, { main: [session(99, { title: 'Alpha only' })] });
 assert.equal(f.rows().length, 12); assert.equal(f.paths()[0], '/synthetic/s0.jsonl'); assert.equal(f.paths()[11], '/synthetic/s11.jsonl');
 assert.equal(f.requests[0].params.get('limit'), '12'); assert.equal(f.requests[0].params.get('live'), 'false');
 assert.equal(f.requests[0].params.has('q'), false); assert.equal(f.requests[0].params.has('project'), false);
});
test('the open conversation is listed newest-first even outside the recent page and is marked current', async t => {
 const f = await fixture(t, Array.from({ length: 18 }, (_, i) => session(i)), '/synthetic/s17.jsonl');
 // One recent list, newest first: the open chat keeps its own place (last here) and is the only filled row.
 assert.equal(f.rows().length, 13); assert.equal(f.paths()[0], '/synthetic/s0.jsonl'); assert.equal(f.paths()[12], '/synthetic/s17.jsonl');
 const current = f.rows().filter(r => r.getAttribute('aria-current') === 'true');
 assert.deepEqual(current.map(r => r.dataset.sessionPath), ['/synthetic/s17.jsonl']);
 assert.equal(f.rows().filter(r => r.getAttribute('aria-current') === null).length, 12);
 assert.deepEqual(Array.from(f.requests[0].params.getAll('pinned')), ['/synthetic/s17.jsonl']);
});
test('drawer marks an idle desktop turn as running only while its agents run', async t => {
 const conversation = session(0, { live: true }), f = await fixture(t, [conversation], null, { manual: true });
 const idle = { ...authority, owner: { kind: 'bridge' } };
 await f.reply(0, { sessions: [{ ...conversation, sessionState: { ...idle, activeAgents: 1 } }] });
 assert.equal(f.rows()[0].dataset.state, 'working');
 assert.match(f.rows()[0].getAttribute('aria-label'), /1 agent running/);
 const marker = () => f.w.document.querySelector('section[data-section="Working"] h3 [data-slot="status-dot"]');
 assert.ok(marker());
 const request = f.requests.length;
 await f.act(async () => f.setActive(false));
 await f.act(async () => f.setActive(true));
 await f.reply(request, { sessions: [{ ...conversation, sessionState: { ...idle, revision: 2 } }] });
 assert.equal(f.rows()[0].dataset.state, 'on-computer');
 assert.equal(marker(), null);
});
test('an empty drawer keeps only the bottom new-chat action', async t => {
 const f = await fixture(t, [], null, { manual: true });
 assert.equal(f.byId('switcher-empty') === null, true);
 await f.reply(0, { sessions: [] });
 assert.equal(f.byId('switcher-empty') !== null, true);
 assert.equal(f.byId('switcher-empty').querySelector('button') === null, true);
 assert.equal(f.byId('switcher-new-chat') !== null, true);
});
test('the new-chat home has no open conversation to fill', async t => {
 const f = await fixture(t, [session(0), session(1)], null);
 assert.equal(f.rows().filter(r => r.getAttribute('aria-current') === 'true').length, 0);
});
test('identically named sessions carry their identity hint', async t => {
 const f = await fixture(t, [session(0, { title: 'Same title' }), session(1, { title: 'Same title' }), session(2)]);
 assert.equal(f.w.document.querySelectorAll('[data-testid="session-identity"]').length, 2);
});
test('a chat that never got a message is hidden unless it is the open one', async t => {
 const unsent = i => session(i, { title: 'Untitled session', snippet: null });
 const f = await fixture(t, [session(0), unsent(1), session(2, { title: 'Untitled session', snippet: { role: 'assistant', text: 'replied' } }), unsent(3)], '/synthetic/s3.jsonl');
 assert.deepEqual(f.paths(), ['/synthetic/s0.jsonl', '/synthetic/s2.jsonl', '/synthetic/s3.jsonl']);
 assert.equal(f.rows()[2].textContent.includes('New chat'), true);
});
test('a tap switches to the exact path', async t => {
 const f = await fixture(t, [session(3)]); await f.act(async () => f.rows()[0].click());
 assert.deepEqual(Array.from(f.calls.switch), ['/synthetic/s3.jsonl']);
});
test('chats are split into Needs you, Pinned and Recent, each chat once', async t => {
 const f = await fixture(t, [session(0), session(1, { status: 'waiting' }), session(2), session(3)]);
 assert.deepEqual(f.sections(), [['Needs you', ['/synthetic/s1.jsonl']], ['Recent', ['/synthetic/s0.jsonl', '/synthetic/s2.jsonl', '/synthetic/s3.jsonl']]]);
 await f.act(async () => { f.togglePin('/synthetic/s2.jsonl') });
 assert.deepEqual(f.sections(), [['Needs you', ['/synthetic/s1.jsonl']], ['Pinned', ['/synthetic/s2.jsonl']], ['Recent', ['/synthetic/s0.jsonl', '/synthetic/s3.jsonl']]]);
});
test('the computer row names this computer and its connection', async t => {
 const f = await fixture(t, [session(0)]); const row = f.byId('switcher-computer');
 assert.equal(row.dataset.state, 'ok'); assert.ok(row.textContent.includes('synthetic') && row.textContent.includes('Connected'));
});
test('switcher-search-toggle opens inline search inside the drawer without mutating main store scope', async t => {
 const f = await fixture(t, [session(0)]), before = listingSnapshot(f.store);
 await f.act(async () => f.byId('switcher-search-toggle').click());
 assert.equal(f.w.document.activeElement, f.byId('session-search')); assert.equal(listingSnapshot(f.store), before);
});
test('a shorter first page keeps older projects, not stale ones or their rows', async t => {
 const f = await fixture(t, [], null, {manual:true});
 const current = Array.from({length:12}, (_,i) => session(i, {cwd:'/shop'}));
 const other = session(12,{cwd:'/manuals'});
 const projects = () => [...f.w.document.querySelectorAll('[data-testid="switcher-project"]')].map(row => row.dataset.cwd);
 await f.act(async () => f.store.getState().setSessions([...current, other]));
 assert.deepEqual(projects(), ['/shop','/manuals']);
 await f.reply(0, {sessions:current,nextCursor:'older'});
 assert.equal(f.rows().length, 12);
 assert.deepEqual(projects(), ['/shop','/manuals']);
 // A missing chat newer than the last on the page really has gone.
 await f.act(async () => f.store.getState().setSessions([session(-1,{cwd:'/deleted'}), ...current]));
 assert.deepEqual(projects(), ['/shop']);
 await f.act(async () => f.store.getState().setSessionPage([other], null, 'search'));
 assert.deepEqual(projects(), ['/shop']);
 await f.act(async () => f.store.getState().setSessions([...current, other]));
 await f.visibility('hidden'); await f.visibility('visible');
 const request = f.requests.findLastIndex(r => r.params.get('limit') === '12' && !r.init.signal.aborted);
 await f.reply(request, {sessions:current,nextCursor:null});
 assert.deepEqual(projects(), ['/shop'], 'a complete page needs nothing from the old listing');
});
test('a project row scopes the drawer to that folder, and All projects opens the list', async t => {
 const f = await fixture(t, [session(0), session(1)]);
 const row = f.w.document.querySelectorAll('[data-testid="switcher-project"]')[0];
 assert.deepEqual([...f.w.document.querySelectorAll('[data-testid="switcher-project"]')].map(r => r.dataset.cwd),
  ['/synthetic/projects/project-0', '/synthetic/projects/project-1']);
 assert.equal(f.byId('switcher-projects').textContent, 'All projects');
 const before = listingSnapshot(f.store);
 await f.act(async () => row.click());
 assert.equal(f.calls.switcherProject, '/synthetic/projects/project-0');
 assert.equal(f.calls.projects, false); assert.equal(listingSnapshot(f.store), before);
 await f.act(async () => f.byId('switcher-clear-project').click());
 assert.equal(f.calls.switcherProject, null);
 await f.act(async () => f.byId('switcher-projects').click());
 assert.equal(f.calls.projects, true);
});
test('holding a row opens its action menu instead of switching', async t => {
 const f = await fixture(t, [session(0), session(1)]);
 await f.press(f.rows()[1]);
 assert.deepEqual(Array.from(f.calls.switch), []);
 assert.ok(f.byId('drawer-actions'));
 assert.deepEqual(Array.from(f.w.document.querySelectorAll('[data-testid="drawer-actions"] [role="menuitem"]')).map(i => i.dataset.testid),
  ['drawer-action-rename', 'drawer-action-pin', 'drawer-action-watch', 'drawer-action-duplicate', 'drawer-action-delete', 'drawer-action-more']);
 await f.act(async () => f.byId('drawer-action-pin').click());
 assert.equal(f.byId('drawer-actions'), null);
 assert.deepEqual(f.sections(), [['Pinned', ['/synthetic/s1.jsonl']], ['Recent', ['/synthetic/s0.jsonl']]]);
});
test('Delete hides the row at once with no confirmation; the daemon is not asked until the Undo window ends', async t => {
 const f = await fixture(t, [session(0), session(1)]);
 await f.press(f.rows()[1]);
 await f.act(async () => f.byId('drawer-action-delete').click());
 assert.equal(f.w.document.querySelector('[role="alertdialog"],[data-testid="delete-session-confirm"]'), null);
 assert.deepEqual(f.paths(), ['/synthetic/s0.jsonl']);
});
test('Delete is withheld from a chat open on the computer and disabled while it works', async t => {
 const f = await fixture(t, [
  session(0, { sessionState: { ...authority, owner: { kind: 'bridge' } } }),
  session(1, { sessionState: { ...authority, turn: 'running' } }),
 ]);
 const rowFor = path => f.rows().find(r => r.dataset.sessionPath === path);
 await f.press(rowFor('/synthetic/s0.jsonl')); assert.equal(f.byId('drawer-action-delete') === null, true);
 await f.act(async () => f.byId('drawer-actions-scrim').click()); assert.equal(f.byId('drawer-actions') === null, true);
 await f.press(rowFor('/synthetic/s1.jsonl')); assert.equal(f.byId('drawer-action-delete')?.disabled, true);
});
test('closed panels do not fetch and pre-close responses cannot replace a reopened panel', async t => {
 const f = await fixture(t, [], null, { manual: true, active: false }), before = listingSnapshot(f.store);
 assert.equal(f.requests.length, 0);
 await f.act(async () => f.setActive(true)); assert.equal(f.requests.length, 1);
 await f.act(async () => f.setActive(false)); assert.equal(f.requests[0].init.signal.aborted, true);
 await f.act(async () => f.setActive(true)); assert.equal(f.requests.length, 2);
 await f.reply(1, { sessions: [session(2)] });
 await f.reply(0, { sessions: [session(1, { sessionState: authority })] });
 assert.deepEqual(f.paths(), ['/synthetic/s2.jsonl']); assert.equal(listingSnapshot(f.store), before);
 assert.equal(f.store.getState().sessionAuthorities['/synthetic/s1.jsonl'], undefined);
});
/** An open drawer whose five-second refresh runs when the test says so. */
async function refreshable(t) {
 const f = await fixture(t, [], null, { manual: true, active: false }), interval = f.w.setInterval.bind(f.w), ticks = [];
 f.w.setInterval = (run, ms) => ms === 5000 ? -ticks.push(run) : interval(run, ms);
 await f.act(async () => f.setActive(true));
 const last = () => f.requests.findLastIndex(request => request.params.has('cursor') || request.params.get('limit') === '12');
 return {
  ...f, last,
  tick: () => f.act(async () => { for (const run of ticks) run() }),
  more: () => f.act(async () => Array.from(f.w.document.querySelectorAll('button')).find(b => /Load older/.test(b.textContent)).click()),
 };
}
test('a refresh keeps the older chats a reader loaded, and only drops the ones that are gone', async t => {
 const f = await refreshable(t);
 const page = (from, to) => Array.from({ length: to - from }, (_, i) => session(from + i));
 const path = i => `/synthetic/s${i}.jsonl`;
 const refresh = async (sessions, nextCursor) => {
  await f.tick();
  await f.reply(f.last(), { sessions, nextCursor });
 };
 await f.reply(f.last(), { sessions: page(0, 12), nextCursor: 'after-11' });
 await f.more();
 assert.equal(f.requests[f.last()].params.get('cursor'), 'after-11');
 await f.reply(f.last(), { sessions: page(12, 24), nextCursor: 'after-23' });
 assert.equal(f.rows().length, 24);
 // Chat 20 gets a message, which pushes 11 off the first page; chat 5 is deleted elsewhere.
 const woken = session(20, { activeAt: 1700000001000 });
 await refresh([woken, ...page(0, 5), ...page(6, 11)], 'after-10');
 assert.deepEqual(f.paths(), [20, 0, 1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 23].map(path));
 await f.more();
 assert.equal(f.requests[f.last()].params.get('cursor'), 'after-23', 'loading continues from the oldest chat shown');
});
test('older chats read from an end the list has moved on from are asked for again', async t => {
 const f = await refreshable(t);
 await f.reply(f.last(), { sessions: [session(1), session(2)], nextCursor: 'after-2' });
 await f.more(); const late = f.last();
 await f.tick();
 await f.reply(f.last(), { sessions: [session(0), session(1)], nextCursor: 'after-1' });
 await f.reply(late, { sessions: [session(3)], nextCursor: null });
 assert.deepEqual(f.paths(), ['/synthetic/s0.jsonl', '/synthetic/s1.jsonl'], 'chat 2 is not silently skipped');
 await f.more();
 assert.equal(f.requests[f.last()].params.get('cursor'), 'after-1');
});
test('hidden document fences in-flight reads and resume requests a fresh page', async t => {
 const f = await fixture(t, [], null, { manual: true }), before = listingSnapshot(f.store);
 await f.visibility('hidden'); assert.equal(f.requests[0].init.signal.aborted, true);
 await f.reply(0, { sessions: [session(1, { sessionState: authority })] });
 assert.equal(f.rows().length, 0); assert.equal(listingSnapshot(f.store), before);
 assert.equal(f.store.getState().sessionAuthorities['/synthetic/s1.jsonl'], undefined);
 await f.visibility('visible');
 // The controller also refreshes its main list on visibility. Complete the
 // independently scoped switcher read, not whichever request happened first.
 const resumed = f.requests.findIndex(request => request.params.get('limit') === '12' && !request.init.signal.aborted);
 await f.reply(resumed, { sessions: [session(2)] }); assert.deepEqual(f.paths(), ['/synthetic/s2.jsonl']);
});
test('credential/controller replacement fences the previous controller and its results', async t => {
 const f = await fixture(t, [], null, { manual: true });
 await f.act(async () => f.replaceController()); assert.equal(f.requests.length, 2);
 const before = listingSnapshot(f.store);
 await f.reply(1, { sessions: [session(2)] });
 await f.reply(0, { sessions: [session(1, { sessionState: authority })] });
 assert.deepEqual(f.paths(), ['/synthetic/s2.jsonl']); assert.equal(listingSnapshot(f.store), before);
 assert.equal(f.store.getState().sessionAuthorities['/synthetic/s1.jsonl'], undefined);
 assert.equal(f.controllers[0].listing.switcherPageCache.size, 0);
});
for (const failure of ['network', 'invalid', 'server']) test(`${failure} failure reports Retry instead of a false empty result`, async t => {
 const f = await fixture(t, [], null, { manual: true }), before = listingSnapshot(f.store);
 if (failure === 'network') await f.act(async () => f.requests[0].reject(new Error('Synthetic offline')));
 else if (failure === 'invalid') await f.reply(0, null, { raw: '{"sessions":null}' });
 else await f.reply(0, { ok: false, error: 'Synthetic unavailable' }, { status: 503 });
 assert.ok(f.byId('switcher-error')); assert.equal(f.byId('switcher-empty'), null);
 await f.act(async () => f.byId('switcher-error').querySelector('button').click());
 // Retry asks the link too, and the first answer after an outage makes the
 // controller re-read the main list; only the drawer's own read (limit 12) is its answer.
 assert.ok(f.requests.length >= 2); assert.ok(f.w.document.querySelector('[aria-label="Loading chats"]'));
 const own = f.requests.findLastIndex(request => request.params.get('limit') === '12' && !request.init.signal.aborted);
 await f.reply(own, { sessions: [session(2)] });
 // The recovery re-read legitimately refreshes the main list too, so only the drawer's rows are asserted.
 assert.deepEqual(f.paths(), ['/synthetic/s2.jsonl']);
});
test('reopening reuses the drawer ETag without touching the main list scope', async t => {
 const f = await fixture(t, [], null, { manual: true });
 await f.reply(0, { sessions: [session(0)] }, { etag: '"recent"' });
 let mainRead;
 await f.act(async () => { mainRead = f.controllers[0].loadSessions({ query: 'Alpha' }) });
 await f.reply(1, { sessions: [session(99, { title: 'Alpha' })], nextCursor: 'main-next' }, { etag: '"main"' });
 await mainRead;
 const before = listingSnapshot(f.store);
 await f.act(async () => f.setActive(false)); await f.act(async () => f.setActive(true));
 assert.equal(f.requests[2].init.headers.get('If-None-Match'), '"recent"');
 await f.reply(2, null, { status: 304 }); assert.deepEqual(f.paths(), ['/synthetic/s0.jsonl']);
 assert.equal(f.controllers[0].listing.sessionsPageCache.size, 1);
 assert.equal(Array.from(f.controllers[0].listing.sessionsPageCache.values())[0].etag, '"main"');
 assert.equal(listingSnapshot(f.store), before);
});
test('offline drawer falls back to cached unscoped store sessions when its own listing fails', async t => {
 const f = await fixture(t, [], null, { manual: true });
 await f.act(async () => f.store.getState().setSessions([session(0), session(1)]));
 await f.act(async () => f.requests[0].reject(new Error('Synthetic offline')));
 assert.deepEqual(f.paths(), ['/synthetic/s0.jsonl', '/synthetic/s1.jsonl']);
 assert.equal(f.byId('switcher-error'), null);
});

for (const end of ['scroll', 'hide']) test(`a drawer refresh waits for a press, not for the next tap after ${end}`, async t => {
 const f = await fixture(t, [], null, { manual: true });
 await f.act(async () => f.store.getState().setSessions([session(1)]));
 const row = f.rows()[0];
 const touch = type => f.act(async () => row.dispatchEvent(Object.assign(new f.w.MouseEvent(type, { bubbles: true }), {
  pointerType: 'touch', isPrimary: true, pointerId: 7,
 })));
 await touch('pointerdown');
 await f.reply(0, { sessions: [session(0), session(1)] });
 assert.equal(f.paths()[0], session(1).path, 'the delayed first page must not displace the row being pressed');
 if (end === 'scroll') await touch('pointercancel');
 else { await f.visibility('hidden'); await f.visibility('visible'); }
 assert.deepEqual(f.paths(), ['/synthetic/s0.jsonl', '/synthetic/s1.jsonl']);
 assert.deepEqual(Array.from(f.calls.switch), []);
});

test('an active drawer follows a socket refresh without copying the main scope or polling on a 304', async t => {
 const sessions = [session(1)];
 const f = await fixture(t, sessions, null, {active:false});
 const controller = f.controllers[0];
 controller.feed.isSessionsSocketOpen = () => true;
 let dialogReads = 0;
 f.w.localStorage.setItem('omp-remote-token', 'fixture');
 f.w.fetch = async url => {
  if (url === '/api/awaiting') dialogReads++;
  return new Response('{"ok":true,"sessions":[]}', {headers:{'content-type':'application/json'}});
 };
 const interval = f.w.setInterval.bind(f.w);
 const ticks = [];
 f.w.setInterval = (run, ms) => {
  if (ms !== 5000) return interval(run, ms);
  ticks.push(run);
  return -ticks.length;
 };
 await f.act(async () => f.setActive(true));
 assert.deepEqual(f.paths(), ['/synthetic/s1.jsonl']);
 const poll = async () => f.act(async () => {for(const tick of ticks) tick()});
 const reads = () => f.requests.filter(r => r.params.get('limit') === '12').length;
 const initial = reads();
 await f.act(async () => f.store.getState().touchSessionsUpdatedAt());
 await poll();
 assert.equal(reads(), initial);
 assert.equal(dialogReads, 1, 'no dialog poll for a 304');
 sessions.push(session(0));
 await f.act(async () => f.store.getState().setSessionPage([session(9)],null,'other-scope'));
 await poll();
 assert.equal(reads(), initial+1);
 assert.deepEqual(f.paths(), ['/synthetic/s0.jsonl','/synthetic/s1.jsonl']);
 assert.equal(f.store.getState().sessionsScope,'other-scope');
 assert.equal(dialogReads, 2, 'socket revision invalidated dialog state');
 await poll();
 assert.equal(reads(), initial+1);
 for (let i = 0; i < 4; i++) await poll();
 assert.equal(dialogReads, 2, 'quiet socket skips five polls');
 await poll();
 assert.equal(dialogReads, 3, 'fallback covers dialogs outside the listing');
 controller.feed.isSessionsSocketOpen = () => false;
 await poll();
 assert.equal(dialogReads, 4, 'stale link reconciles on every tick');
});

// The Android app with one other computer, `desk`, whose chats it hands over as desk sent them.
const DESK = 'https://desk.example-tailnet.ts.net/app/';
function appWith(chats, { state = 'online', saved, until = Date.now() + 60000, awaiting = [], seen = {}, refusal, shared = {}, computers = [DESK] } = {}) {
 const calls = [];
 return {
  calls, state: () => JSON.stringify({ mode: 'laptop', computers }), computerStatus: () => '{}',
  otherChats: known => known === '1' ? '' : JSON.stringify({ revision: '1', computers: [{ url: DESK, state, chats: JSON.stringify({ sessions: chats }), awaiting: JSON.stringify({ sessions: awaiting }), seen: JSON.stringify(saved ? {...seen, '': {until, chats:saved}} : seen) }] }),
  keepSeen: markers => calls.push(['keepSeen', JSON.parse(markers)]),
  openChatOn: (url, path) => { calls.push(['openChatOn', url, path]); return JSON.stringify(refusal ? { ok: false, error: refusal } : { ok: true }); },
  openListOn: url => { calls.push(['openListOn', url]); return '{"ok":true}'; },
  expectChatOn: (url, path) => calls.push(['expectChatOn', url, path]),
  sharedValues: shared, shared: name => shared[name] ?? '', share: (name, value) => { shared[name] = value; },
 };
}
const HERE = 'http://synthetic.invalid/';
const names = f => f.rows().map(row => row.querySelector('[data-testid="session-computer"]')?.textContent ?? '');
const titles = f => f.rows().map(row => (row.dataset.computer ? `${row.dataset.computer}: ` : '') + row.querySelector('[data-testid="session-title"]').textContent);

test('chats of another computer stand among these by their time, and an older one waits until these are loaded that far', async t => {
 const own = Array.from({ length: 14 }, (_, i) => session(i));
 const app = appWith([session(2.5, { path: '/d/new' }), session(13.5, { path: '/d/old' }), session(200, { path: '/d/asks', pendingAsk: { question: 'Which one?' } })], { awaiting: ['/d/asks'] });
 const f = await fixture(t, own, null, { app });
 assert.deepEqual(f.sections()[0], ['Needs you', ['/d/asks']], 'one that waits for an answer is there at any age');
 const recent = titles(f).slice(1);
 assert.equal(recent.length, 13, 'none of the twelve of this computer gives way');
 assert.deepEqual(recent.slice(2, 5), ['Conversation 2', 'desk: Conversation 2.5', 'Conversation 3']);
 assert.equal(recent.includes('desk: Conversation 13.5'), false, 'chats that are loaded next would stand above it');
});
test('a cold swipe has one page across computers plus pinned, open and busy chats', async t => {
 const own = Array.from({length:50}, (_,i) => session(i));
 const away = Array.from({length:50}, (_,i) => session(i + 0.5, {path:`/desk/${i}`}));
 away[47].sessionState = { ...authority, turn: 'running' };
 const app = appWith(away, {awaiting:['/desk/49'], shared:{pins:JSON.stringify({[new URL(DESK).origin]:['/desk/48']})}});
 const f = await fixture(t, [], own[49].path, {app, active:false, manual:true, storage:{'omp-pins':JSON.stringify([own[48].path])}});
 await f.act(async () => f.store.getState().setSessions(own));
 assert.equal(f.requests.length, 0);
 const first = own.slice(0,6).flatMap((s,i) => [s.path, away[i].path]);
 assert.equal(f.rows().length, 17);
 assert.deepEqual(f.sections(), [
  ['Needs you', ['/desk/49']], ['Working', [away[47].path]], ['Pinned', [own[48].path, '/desk/48']],
  ['Recent', [...first,own[49].path]],
 ]);
 await f.act(async () => f.setActive(true));
 assert.equal(f.rows().length, 100);
 await f.act(async () => f.requests[0].reject(new Error('Synthetic offline')));
 assert.equal(f.rows().length, 100);
});
test('a path means a chat of this computer: the same one elsewhere is neither the open chat nor pinned', async t => {
 const f = await fixture(t, [session(0), session(1)], '/synthetic/s0.jsonl', { app: appWith([session(0, { title: 'Same path' }), session(1, { title: 'Same path too' })]), storage: { 'omp-pins': '["/synthetic/s1.jsonl"]' } });
 const there = f.rows().filter(row => row.dataset.computer);
 assert.equal(there.length, 2); assert.ok(there.every(row => row.getAttribute('aria-current') === null));
 assert.deepEqual(f.sections().map(([label, paths]) => [label, paths.length]), [['Pinned', 1], ['Recent', 3]]);
});
test('what is unread elsewhere is what that computer\'s page said was seen', async t => {
 const reply = (i, revision) => session(i, { path: `/d/${i}`, revision, snippet: { role: 'assistant', text: 'Done.', gist: 'Done.' } });
 const f = await fixture(t, [], null, { app: appWith([reply(0, '2'), reply(1, '2'), reply(2, '2')], { seen: { '/d/0': 'r:1', '/d/1': 'r:2' } }), storage: { 'omp-seen:/d/1': 'r:1', 'omp-seen:/d/2': 'r:1' } });
 assert.deepEqual(f.rows().map(row => row.dataset.state), ['unread', 'idle', 'idle']);
});
test('a tap on a chat elsewhere asks the app for it, and says so once that takes a while', async t => {
 const app = appWith([session(0, { path: '/d/0', pendingAsk: { question: 'Which one?' } })], { awaiting: ['/d/0'] });
 const f = await fixture(t, [], null, { app });
 await f.act(async () => f.rows()[0].click());
 assert.deepEqual(app.calls.filter(([call]) => call === 'openChatOn'), [['openChatOn', DESK, '/d/0']]);
 const line = () => f.rows()[0].querySelector('[data-testid="session-line"]').textContent;
 assert.equal(line(), 'Which one?', 'a page that is ready is there before anybody could read a word about it');
 await f.act(async () => { await new Promise(done => f.w.setTimeout(done, 350)) });
 assert.equal(line(), 'Opening on desk…');
 assert.deepEqual(Array.from(f.calls.switch), []);
});
test('a finger on a chat elsewhere is enough for its page to begin', async t => {
 const app = appWith([session(0, { path: '/d/0' })]), f = await fixture(t, [], null, { app });
 await f.act(async () => { f.rows()[0].dispatchEvent(new f.w.MouseEvent('pointerdown', { bubbles: true, button: 0 })) });
 assert.deepEqual(app.calls.filter(([call]) => call.endsWith('ChatOn')), [['expectChatOn', DESK, '/d/0']]);
});
test('behind the page it went to, nothing says any more that it is on its way', async t => {
 const app = appWith([session(0, { path: '/d/0' })]), f = await fixture(t, [], null, { app });
 await f.act(async () => f.rows()[0].click());
 await f.visibility('hidden'); await f.visibility('visible');
 await f.act(async () => { await new Promise(done => f.w.setTimeout(done, 350)) });
 assert.equal(f.w.document.body.textContent.includes('Opening on'), false);
 await f.act(async () => f.rows()[0].click());
 assert.equal(app.calls.filter(([call]) => call === 'openChatOn').length, 2, 'and it can be opened again');
});
test('the computer known longest goes without a name, in the list of every page', async t => {
 const own = [session(0)], there = [session(1, { path: '/d/1' })];
 const deskNewer = await fixture(t, own, null, { app: appWith(there, { computers: [DESK, HERE] }) });
 assert.deepEqual(names(deskNewer), ['', 'desk']);
 const deskOldest = await fixture(t, own, null, { app: appWith(there, { computers: [HERE, DESK] }) });
 assert.equal(names(deskOldest)[1], '');
 assert.notEqual(names(deskOldest)[0], '');
});
test('narrowed to this computer, the list holds its chats alone', async t => {
 const app = appWith([session(1, { path: '/d/1' })]), f = await fixture(t, [session(0)], null, { app });
 app.sharedValues.computer = f.w.location.origin;
 await f.visibility('hidden'); await f.visibility('visible');
 assert.deepEqual(titles(f), ['Conversation 0']);
});
test('a list of another computer never hides the chat somebody came here for', async t => {
 const app = appWith([session(1, { path: '/d/1' })], { shared: { computer: new URL(DESK).origin } }), f = await fixture(t, [session(0)], null, { app });
 await f.visibility('hidden'); await f.visibility('visible');
 assert.equal(app.sharedValues.computer, '');
 assert.deepEqual(titles(f), ['Conversation 0', 'desk: Conversation 1']);
});
test('a chat pinned on its own computer is pinned in this list, at any age', async t => {
 const app = appWith([session(1, { path: '/d/1' }), session(900, { path: '/d/old' })], { shared: { pins: JSON.stringify({ [new URL(DESK).origin]: ['/d/old'] }) } });
 const f = await fixture(t, Array.from({ length: 14 }, (_, i) => session(i)), null, { app });
 assert.deepEqual(f.sections()[0], ['Pinned', ['/d/old']]);
 await f.act(async () => f.togglePin('/synthetic/s0.jsonl'));
 assert.deepEqual(JSON.parse(app.sharedValues.pins), { [new URL(DESK).origin]: ['/d/old'], [f.w.location.origin]: ['/synthetic/s0.jsonl'] });
});
test('a refused switch gives the row back', async t => {
 const f = await fixture(t, [], null, { app: appWith([session(0, { path: '/d/0' })], { refusal: 'That computer isn\'t saved on this phone.' }) });
 await f.act(async () => f.rows()[0].click());
 assert.equal(f.rows()[0].querySelector('[data-testid="session-line"]') === null, true);
});
test('a cold list offers the other computer’s saved chats offline, but not after a refusal', async t => {
 const saved = [session(1, { path: '/d/1' })];
 for (const state of ['offline', 'checking', 'unpaired']) {
  const app = appWith([], { state, saved });
  const f = await fixture(t, [session(0)], null, { app });
  assert.deepEqual(titles(f), state === 'unpaired' ? ['Conversation 0'] : ['Conversation 0','desk: Conversation 1']);
  if (state === 'offline') {
   await f.act(async()=>f.rows()[1].click());
   assert.deepEqual(app.calls.find(([k])=>k==='openChatOn'),['openChatOn',DESK,'/d/1']);
  }
 }
});
test('a computer that cannot be asked takes its chats out of the list, which says why', async t => {
 for (const [state, note] of [['offline', 'desk is offline'], ['unpaired', 'desk needs pairing again'], ['online', undefined]]) {
  const f = await fixture(t, [session(0)], null, { app: appWith([session(1, { path: '/d/1' })], { state }) });
  assert.deepEqual(titles(f), state === 'online' ? ['Conversation 0', 'desk: Conversation 1'] : ['Conversation 0']);
  assert.equal(f.byId('switcher-missing-note')?.textContent, note);
 }
});
test('the others are asked as the app starts, comes back and while the list is open, and not otherwise', async t => {
 const app = appWith([session(0, { path: '/d/0' })]); let asked = 0;
 const answer = app.otherChats; app.otherChats = known => { asked++; return answer(known); };
 const f = await fixture(t, [], null, { app, active: false });
 assert.equal(asked, 1);
 await f.act(async () => { await new Promise(done => f.w.setTimeout(done, 1_200)) });
 assert.equal(asked, 1, 'closed, and everything is known');
 await f.visibility('hidden'); await f.visibility('visible');
 assert.equal(asked, 2);
 await f.act(async () => f.setActive(true));
 await f.act(async () => { await new Promise(done => f.w.setTimeout(done, 1_200)) });
 assert.equal(asked, 4, 'open: at once, and each second');
 await f.visibility('hidden');
 await f.act(async () => { await new Promise(done => f.w.setTimeout(done, 1_200)) });
 assert.equal(asked, 4);
});
test('search finds a chat elsewhere by its title, and a project holds this computer\'s alone', async t => {
 const f = await fixture(t, [session(0), session(1)], null, { app: appWith([session(5, { path: '/d/5', title: 'Printer driver' })]) });
 await f.act(async () => f.w.document.querySelector('[data-testid="switcher-project"]').click());
 await f.act(async () => { await new Promise(done => f.w.setTimeout(done, 50)) });
 assert.ok(f.rows().every(row => !row.dataset.computer));
 await f.act(async () => f.byId('switcher-clear-project').click());
 await f.act(async () => f.byId('switcher-search-toggle').click());
 const input = f.byId('session-search');
 await f.act(async () => { Object.getOwnPropertyDescriptor(f.w.HTMLInputElement.prototype, 'value').set.call(input, 'printer'); input.dispatchEvent(new f.w.Event('input', { bubbles: true })) });
 assert.deepEqual(titles(f), ['desk: Printer driver']);
});
test('the app is told what was seen here, and an app from before the one list changes nothing', async t => {
 const app = appWith([]), f = await fixture(t, [session(0), session(1)], null, { app, storage: { 'omp-seen:/synthetic/s1.jsonl': 'r:7' } });
 await f.act(async () => { f.store.getState().setSessionPage([session(0), session(1)], null, ''); await new Promise(done => f.w.setTimeout(done, 600)) });
 assert.deepEqual(app.calls.filter(([call]) => call === 'keepSeen').at(-1), ['keepSeen', { '/synthetic/s1.jsonl': 'r:7' }]);
 const old = await fixture(t, [session(0)], null, { app: { state: () => JSON.stringify({ mode: 'laptop', computers: [DESK] }), computerStatus: () => '{}' } });
 assert.deepEqual(titles(old), ['Conversation 0']);
});

test('a live result keeps its gist across sections, with the full preview on the next visit', async t => {
 const sessions = [session(0, { sessionState: { ...authority, turn: 'running' } })];
 const f = await fixture(t, sessions, null, { active: false, storage: { 'omp-seen:/synthetic/s0.jsonl': 'r:1' } });
 const interval = f.w.setInterval.bind(f.w), ticks = [];
 f.w.setInterval = (run, ms) => ms === 5000 ? -ticks.push(run) : interval(run, ms);
 await f.act(async () => f.setActive(true));
 assert.equal(f.rows()[0].dataset.state, 'working');
 const snippet = { role: 'assistant', text: 'Tests passed. Keep both retries.', gist: 'Tests passed.' };
 sessions[0] = session(0, { revision: '2', snippet });
 await f.act(async () => { for (const tick of ticks) tick(); });
 assert.equal(f.rows()[0].dataset.state, 'unread');
 assert.equal(f.byId('session-line').textContent, snippet.gist);
 await f.act(async () => f.setActive(false));
 await f.act(async () => f.setActive(true));
 assert.equal(f.byId('session-line').textContent, snippet.text);
 assert.equal(f.calls.switch.length, 0);
});

test('working chats share one dot; the chevron reveals routine activity without switching chats', async t => {
 const working = { status:'streaming', streaming:true, running:true };
 const f = await fixture(t, [session(0, working), session(1, working)]);
 const section = f.w.document.querySelector('section[data-section="Working"]');
 assert.equal(section.querySelectorAll('[data-slot="status-dot"]').length, 1);
 assert.equal(section.querySelectorAll('[data-testid="session-line"]').length, 0);
 const toggle = f.byId('inspect-chat');
 const icon = f.rows()[0].querySelector('svg');
 assert.equal(icon.getAttribute('width'), '16');
 assert.equal(toggle.getAttribute('aria-expanded'), 'false');
 await f.act(async () => toggle.click());
 assert.match(f.byId('chat-detail').textContent, /Working…/);
 assert.ok(icon.classList.contains('text-primary-text'));
 assert.ok(toggle.classList.contains('text-primary-text'));
 assert.ok(toggle.querySelector('svg').classList.contains('rotate-180'));
 await f.act(async () => toggle.click());
 assert.equal(f.byId('chat-detail'), null);
 assert.equal(icon.classList.contains('text-primary-text'), false);
 assert.equal(toggle.getAttribute('aria-expanded'), 'false');
 assert.equal(f.calls.switch.length, 0);
});

test('inspection neither opens nor marks a chat read and never shows a stopped turn as a result', async t => {
 const snippet = {role:'assistant', text:'First sentence. Detailed finding.', gist:'First sentence.'};
 const f = await fixture(t, [session(0, {snippet, revision:'2'}), session(1, {snippet, lastTurnOutcome:'failed'})]);
 const buttons = () => f.w.document.querySelectorAll('[data-testid=inspect-chat]');
 await f.act(async () => buttons()[0].click());
 assert.match(f.byId('chat-detail').textContent, /Detailed finding/);
 assert.equal(f.w.localStorage.getItem('omp-seen:/synthetic/s0.jsonl'), null);
 await f.act(async () => buttons()[1].click());
 assert.match(f.byId('chat-detail').textContent, /turn failed/);
 assert.doesNotMatch(f.byId('chat-detail').textContent, /Detailed finding/);
 assert.equal(f.calls.switch.length, 0);
});

test('a preview without a suggestion is just the update and leaves opening to the title', async t => {
 const snippet = { role:'assistant', text:'Final checks passed. All builds are ready.', gist:'Final checks passed.' };
 const f = await fixture(t, [session(0, {snippet, revision:'2'})]);
 const toggle = f.byId('inspect-chat');
 await f.act(async () => toggle.click());
 const panel = f.byId('chat-detail');
 assert.equal(toggle.getAttribute('aria-expanded'), 'true');
 assert.equal(toggle.getAttribute('aria-controls'), panel.id);
 assert.equal(panel.querySelectorAll('p').length, 1);
 assert.equal(panel.querySelector('p').textContent, snippet.text);
 assert.equal(panel.querySelectorAll('time').length, 1);
 assert.doesNotMatch(panel.textContent, /Director|Draft|Last message/);
 assert.equal(f.byId('session-line'), null);
 await f.act(async () => toggle.click());
 assert.equal(f.byId('chat-detail'), null);
 assert.equal(f.calls.switch.length, 0);
 await f.act(async () => f.rows()[0].click());
 assert.equal(f.calls.switch.length, 1);
});

test('Available offline reaches beyond the first twelve and preserves the computer', async t => {
 const sessions = Array.from({ length: 20 }, (_, i) => session(i));
 const app = appWith([], { state: 'offline', saved: [session(26, {path:sessions[17].path})] });
 const f = await fixture(t, sessions, null, {app});
 await f.act(async () => f.store.setState({sessionsScope:'', sessions, offlineChats:new Set([sessions[17].path])}));
 const toggle = f.byId('offline-chats');
 assert.equal(toggle.dataset.count, '2');
 await f.act(async () => toggle.click());
 assert.deepEqual(titles(f), ['Conversation 17','desk: Conversation 26']);
 await f.act(async () => f.rows()[1].click());
 assert.deepEqual(app.calls.find(([k])=>k==='openChatOn'),['openChatOn',DESK,sessions[17].path]);
});

test('Chats points to a changed conversation on each computer before either is opened', async t => {
 const own = Array.from({ length:20 }, (_,i)=>session(i));
 const away = [session(20, {path:own[1].path}), session(21, {path:own[18].path})];
 const app = appWith(away, {saved:[{...away[0], send:'review'}, {...away[1], send:'saved'}]});
 const f = await fixture(t, own, null, {app});
 const waiting = (i,state,code) => ({commandId:`after1-unknown-${i}`,sessionPath:own[i].path,text:'Not for a list',createdAt:Date.now(),updatedAt:Date.now(),state,receipt:code ? {code} : undefined});
 const local = [waiting(1, 'saved'), waiting(18, 'failed', 'chat_changed'), waiting(0, 'failed', 'something_else')];
 f.w.OmpOutbox = {postMessage(data) {
  const {id,op} = JSON.parse(data);
  queueMicrotask(()=>this.onmessage({data:JSON.stringify({id, changeEvents:true, ok:true, value:op==='list'?local:undefined})}));
 }};
 await f.act(async()=>{
  f.store.setState({sessionsScope:'',sessions:own});
  f.w.queue.setOfflineQueueNamespace('cred-for-list');
  await f.w.queue.wakeNativeSender([]);
 });
 const info=()=>f.rows().map(r=>[r.querySelector('[data-testid="session-title"]').textContent,r.dataset.state,r.querySelector('[data-testid="session-line"]')?.textContent]);
 assert.deepEqual(info().slice(0,2), [
  ['Conversation 18','needs-you','Chat changed. Not sent.'],
  ['Conversation 20','needs-you','Chat changed. Not sent.'],
 ]);
 assert.equal(f.sections()[0][0], 'Needs you');
 assert.equal(info().find(([title])=>title==='Conversation 1')[2], 'Saved on this phone');
 assert.equal(info().find(([title])=>title==='Conversation 21')[2], 'Saved on this phone');
 assert.equal(f.rows().some(r=>r.textContent.includes('Not for a list')), false);
 local.length=0;
 await f.act(async()=>f.w.queue.wakeNativeSender([]));
 assert.deepEqual(info().filter(r=>r[1]==='needs-you').map(r=>r[0]), ['Conversation 20']);
});


test('flight mode offers saved chats and says when sends need review, not to wake the computer', async t => {
 const saved = [session(1, { path: '/d/1', send:'saved' })];
 const f = await fixture(t, [session(2)], null, {app:appWith([], {state:'offline', saved})});
 const radio = on => f.act(async () => {
  Object.defineProperty(f.w.navigator, 'onLine', {configurable:true,value:on});
  f.w.dispatchEvent(new f.w.Event(on ? 'online' : 'offline'));
  if (!on) f.w.remoteSilent();
 });
 await radio(false);
 const notice = () => f.byId('link-banner')?.textContent;
 assert.match(notice(), /offline/i);
 assert.doesNotMatch(notice(), /awake|reach/i);
 assert.match(notice(), /Needs you/);
 await radio(true);
 assert.match(notice(), /reach/i, 'loss of the computer with a working radio is different');
});
