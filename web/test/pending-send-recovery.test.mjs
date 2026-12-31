import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { memoryIndexedDb } from './support/memory-indexeddb.mjs';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

// Actual controller cadence and durable queue. No network/native/model access.
const code = await bundleDomFixture(`
import { OmpSessionController } from ${JSON.stringify(resolve(root,'web/src/runtime/omp-session-controller.ts'))};
import { createOmpStore } from ${JSON.stringify(resolve(root,'web/src/runtime/omp-store.ts'))};
import * as queue from ${JSON.stringify(resolve(root,'web/src/runtime/offline-queue.ts'))};
import { projectPendingIntents } from ${JSON.stringify(resolve(root,'web/src/runtime/browser-pending-presentation.ts'))};
const store=createOmpStore(), controller=new OmpSessionController(store,'synthetic-recovery');
const namespace=queue.offlineQueueNamespaceForCredential('synthetic-recovery');
const calls=[];
controller.http.request=async(path,init)=>{calls.push({path,method:init?.method??'GET'});throw Error('Synthetic network unavailable')};
controller.http.fetchAuthed=async(path,init)=>{calls.push({path,method:init?.method??'GET'});return {status:404,ok:false}};
controller.listing.refreshSessions=async()=>{};controller.socket.reviveSocket=()=>{};controller.recovery.catchUpWithResult=async()=>false;
window.fixture={controller,store,queue,namespace,calls,projectPendingIntents,
 seed:(id='recover',images=[])=>queue.enqueue({commandId:id,sessionPath:'/synthetic/raw-alias',text:'Exact \\n  retained 🔒',images,namespace}),
 get:()=>queue.getQueued('recover',namespace),
 async dispatch(){await queue.update('recover',{state:'dispatching',error:'Prior preflight failure'},namespace)},
 snapshot:()=>queue.getSnapshot(namespace),
 raw:()=>window.idb?window.idb.rows():JSON.parse(localStorage.getItem('omp-pulse-queue-v3:'+namespace)),
 async rehydrate(){queue.setOfflineQueueNamespace('temporary');queue.setOfflineQueueNamespace(namespace);return queue.getQueued('recover',namespace)},
};
`);
async function fixture(t,{indexedDB=false}={}){
 const setup=`window.now=100000;Date.now=()=>window.now;window.WebSocket.OPEN=1;
 const ticks=new Map();let timerId=0;window.setInterval=(fn,ms)=>{const id=++timerId;ticks.set(id,{fn,ms});return id};window.clearInterval=id=>ticks.delete(id);
 window.runTick=()=>{for(const t of ticks.values())if(t.ms===1000)t.fn()};
 Object.defineProperty(navigator,'onLine',{value:false,configurable:true});
 `+(indexedDB?'window.idb=('+memoryIndexedDb.toString()+')();window.indexedDB=window.idb.indexedDB;':'');
 const dom=createDomFixture(setup+code),w=dom.window,f=w.fixture;
 t.after(()=>{assert.deepEqual(dom.blocked,[]);dom.close()});
 await f.queue.getQueued('absent',f.namespace);
 const settle=async()=>{for(let i=0;i<8;i++)await new Promise(r=>setTimeout(r,0))};
 return {w,f,settle,tick:async()=>{w.runTick();await settle()}};
}
const deadline=row=>row.updatedAt+60000+Math.ceil((row.text.length*2+row.imageBytes)*1000/(32*1024));
const plain=x=>JSON.parse(JSON.stringify(x));

for (const indexedDB of [false, true]) test(`a saved edit owns only its chat's journal entries (${indexedDB ? 'IDB' : 'fallback'})`, async t => {
  const { f } = await fixture(t, { indexedDB });
  const { namespace, queue } = f, first = 'a'.repeat(32), second = 'b'.repeat(32);
  await queue.enqueue({ namespace, sessionPath: '/a', text: 'different words', commandId: 'recover' },
    () => [first, '["outbox-edit","local"]', second]);
  const saved = await f.rehydrate();
  assert.deepEqual(plain(saved.recoveryIds), [first, second]);
  assert.equal(await queue.submittedRecovery('/a', namespace, second), true);
  assert.equal(await queue.submittedRecovery('/b', namespace, second), false);
  assert.equal(await queue.submittedRecovery('/a', 'different', second), false);
  assert.equal(await queue.submittedRecovery('/a', namespace, 'c'.repeat(32)), false);
  assert.equal(queue.sameQueuedIntent(saved, { ...saved, recoveryIds: [first] }), false);
  assert.deepEqual(f.calls.length, 0);
});

for(const indexedDB of [false,true])test('young hydrated claim expires on existing offline visible tick, without replay '+(indexedDB?'IDB':'fallback'),async t=>{
 const {w,f,tick}=await fixture(t,{indexedDB});await f.seed();await f.dispatch();await f.rehydrate();const before=plain(await f.get());
 w.now=deadline(before);await tick();assert.deepEqual(plain(await f.get()),before);
 w.now++;await tick();const after=plain(await f.get());
 assert.equal(after.state,'uncertain');assert.equal(after.updatedAt,w.now);
 assert.deepEqual({...after,state:before.state,updatedAt:before.updatedAt},before);
 assert.equal(f.snapshot()[0].state,'uncertain');assert.equal(f.calls.length,0);
});

for (const indexedDB of [false, true]) for (const correction of [0, -5000])
  test(`send order survives a ${correction} ms clock step and reload (${indexedDB ? 'IDB' : 'fallback'})`, async t => {
    const { w, f } = await fixture(t, { indexedDB });
    const { namespace, queue, controller } = f, path = '/synthetic/a';
    // Reverse key order on purpose. The third tap was in another chat.
    const ids = ['z', 'm', 'a'];
    const save = (commandId, sessionPath = path) => queue.enqueue({ commandId, sessionPath, namespace, text: commandId });
    const start = w.now;
    await save('z');
    w.now += correction;
    await save('m');
    await save('a', '/synthetic/b');
    if (indexedDB) {
      // Real getAll reads by primary key. The memory stub uses insertion order.
      const byKey = f.raw().sort((a, b) => a.storageKey.localeCompare(b.storageKey));
      w.idb.clear();
      for (const entry of byKey) w.idb.inject(entry);
    }
    await f.rehydrate();
    const stored = Array.from(f.snapshot(), entry => [entry.commandId, entry.createdAt]);
    const bar = Array.from(f.projectPendingIntents([], f.snapshot(), path, controller.getReceiptScope(), controller).pending, entry => entry.commandId);
    const posted = [];
    await queue.flush(async ({ commandId, sessionPath }) => {
      posted.push(commandId);
      return { ok: true, receipt: { commandId, sessionPath, state: 'completed', createdAt: start, updatedAt: start },
        receiptBinding: { version: 1, requestedSessionPath: sessionPath, canonicalSessionPath: sessionPath } };
    }, { namespace, isTransient: () => false });
    assert.deepEqual({ posted, bar, stored }, {
      posted: ids, bar: ids.slice(0, 2), stored: [['z', start], ['m', start + correction], ['a', start + correction]],
    });
    assert.deepEqual(Array.from(f.snapshot(), entry => entry.state), ['completed', 'completed', 'completed']);
  });

for (const indexedDB of [false, true])
  test(`send order keeps a legacy record ahead of later taps across a status update (${indexedDB ? 'IDB' : 'fallback'})`, async t => {
    const { w, f } = await fixture(t, { indexedDB });
    const { namespace, queue } = f;
    const legacy = await f.seed('z');
    const [stored] = f.raw();
    delete stored.sendOrder;
    if (indexedDB) w.idb.inject(stored);
    else w.localStorage.setItem('omp-pulse-queue-v3:' + namespace, JSON.stringify([stored]));
    await f.rehydrate();
    w.now -= 5000;
    await f.seed('m');
    await f.seed('a');
    await queue.update('m', { state: 'dispatching' }, namespace);
    await f.rehydrate();
    assert.deepEqual(Array.from(f.snapshot(), entry => entry.commandId), ['z', 'm', 'a']);
    assert.equal(f.snapshot()[0].createdAt, legacy.createdAt);
    assert.equal(f.snapshot()[1].state, 'dispatching');
  });

test('send order includes a write by another tab after the first read', async t => {
  const { w, f } = await fixture(t, { indexedDB: true });
  const first = await f.seed('first');
  const [stored] = f.raw();
  w.idb.control.beforeTransaction = (name, mode) => {
    if (name !== 'commands-v3' || mode !== 'readwrite') return;
    w.idb.control.beforeTransaction = null;
    w.idb.inject({ ...stored, commandId: 'middle', id: 'middle', storageKey: f.namespace + ':middle',
      intentToken: 'middle-token', sendOrder: first.sendOrder + 1 });
  };
  w.now -= 5000;
  const last = await f.seed('last');
  assert.ok(last.sendOrder > first.sendOrder + 1);
  await f.rehydrate();
  assert.deepEqual(Array.from(f.snapshot(), entry => entry.commandId), ['first', 'middle', 'last']);
});

test('already expired hydration retains absence of receipt and updates only local state and timestamp',async t=>{
 const {w,f}=await fixture(t,{indexedDB:true});await f.seed();await f.dispatch();const before=plain(f.raw()[0]);
 w.now=deadline(before)+1;await f.rehydrate();const after=plain(f.raw()[0]);
 assert.equal(after.state,'uncertain');assert.equal(after.updatedAt,w.now);assert.equal(after.receipt,undefined);
 assert.deepEqual({...after,state:before.state,updatedAt:before.updatedAt},before);
});

test('hydrate-time expiry cannot overwrite receipt that wins before row transaction',async t=>{
 const {w,f}=await fixture(t,{indexedDB:true});await f.seed();await f.dispatch();const before=plain(f.raw()[0]);w.now=deadline(before)+1;
 const receipt={commandId:before.commandId,sessionPath:'/synthetic/canonical',state:'completed',createdAt:1,updatedAt:2};
 let raced=false;w.idb.control.beforeTransaction=(name,mode)=>{if(name!=='commands-v3'||mode!=='readwrite')return;w.idb.control.beforeTransaction=null;raced=true;w.idb.inject({...before,state:'completed',receipt,receiptBinding:{version:1,requestedSessionPath:before.sessionPath,canonicalSessionPath:receipt.sessionPath},updatedAt:w.now});assert.equal(f.raw()[0].state,'completed')};
 await f.rehydrate();assert.equal(raced,true);assert.equal((await f.get()).state,'completed');assert.equal(f.snapshot()[0].state,'completed');
});

test('failed hydrate-time persistence never publishes an uncommitted uncertain row; next pass retries',async t=>{
 const {w,f,tick}=await fixture(t,{indexedDB:true});await f.seed();await f.dispatch();const before=plain(f.raw()[0]);w.now=deadline(before)+1;
 w.idb.control.abortNextPut=true;try { await f.rehydrate(); } catch(error) { assert.match(error.message,/storage/i); }
 assert.deepEqual(plain(f.raw()[0]),before);assert.notEqual(f.snapshot()[0]?.state,'uncertain');
 await tick();assert.equal((await f.get()).state,'uncertain');assert.equal(f.snapshot()[0].state,'uncertain');
});

test('two-image payload allowance and raw intent survive strict deadline crossing',async t=>{
 const {w,f,tick}=await fixture(t,{indexedDB:true});
 const images=[{data:'x'.repeat(32768),mimeType:'image/png'},{data:'y'.repeat(65536),mimeType:'image/jpeg'}];
 await f.seed('recover',images);await f.dispatch();const before=plain(f.raw()[0]);
 w.now=before.updatedAt+60001;await tick();assert.equal((await f.get()).state,'dispatching');
 w.now=deadline(before);await tick();assert.equal((await f.get()).state,'dispatching');
 w.now++;await tick();const after=plain(f.raw()[0]);assert.equal(after.state,'uncertain');
 assert.deepEqual({...after,state:before.state,updatedAt:before.updatedAt},before);
 assert.deepEqual(plain(await f.queue.getImages('recover',f.namespace)),images);assert.equal(f.calls.length,0);
});

test('hidden tick waits; visible resume expires locally even offline',async t=>{
 const {w,f,tick,settle}=await fixture(t);await f.seed();await f.dispatch();const before=plain(await f.get());
 Object.defineProperty(w.document,'visibilityState',{value:'hidden',configurable:true});
 w.document.dispatchEvent(new w.Event('visibilitychange'));w.now=deadline(before)+1;await tick();assert.equal((await f.get()).state,'dispatching');
 Object.defineProperty(w.document,'visibilityState',{value:'visible',configurable:true});
 w.document.dispatchEvent(new w.Event('visibilitychange'));await settle();assert.equal((await f.get()).state,'uncertain');
 assert.equal(f.calls.filter(c=>c.method==='POST').length,0);
});

test('back in the app, the computer is asked at once how messages in chats that are not open stand', async t => {
 const { w, f, settle } = await fixture(t); await f.seed(); await f.queue.update('recover', { state: 'received' }, f.namespace);
 f.store.setState({ sessionPath: '/synthetic/idle-chat' });
 const show = value => { Object.defineProperty(w.document, 'visibilityState', { value, configurable: true }); w.document.dispatchEvent(new w.Event('visibilitychange')) };
 show('hidden'); await settle(); f.calls.length = 0; show('visible'); await settle();
 assert.equal(f.calls.filter(({ path }) => path.startsWith('/api/receipts/recover?')).length, 1);
});

for(const [label,change] of [
 ['renewed lease',r=>({...r,updatedAt:r.updatedAt+120000})],
 ['replacement token',r=>({...r,intentToken:'replacement-incarnation'})],
 ['changed immutable payload',r=>({...r,text:'Different intent'})],
 ['new evidence without state change',r=>({...r,receipt:{commandId:r.commandId,sessionPath:'/canonical',state:'accepted',createdAt:1,updatedAt:2},receiptBinding:{version:1,requestedSessionPath:r.sessionPath,canonicalSessionPath:'/canonical'}})],
])test('expiry rechecks '+label+' in the row transaction',async t=>{
 const {w,f,tick}=await fixture(t,{indexedDB:true});await f.seed();await f.dispatch();const before=plain(f.raw()[0]);w.now=deadline(before)+1;
 const replacement=change(before);let exercised=false;
 w.idb.control.beforeTransaction=(name,mode)=>{if(name!=='commands-v3'||mode!=='readwrite')return;w.idb.control.beforeTransaction=null;exercised=true;w.idb.inject(replacement)};
 await tick();assert.equal(exercised,true);assert.deepEqual(plain(f.raw()[0]),replacement);assert.deepEqual(plain(f.snapshot()[0]),plain(await f.get()));
 assert.equal(f.calls.filter(c=>c.method==='POST').length,0);
});

test('404 observation before deadline is unchanged; independent local expiry does not resend',async t=>{
 const {w,f,tick}=await fixture(t);await f.seed();await f.dispatch();const before=plain(await f.get());
 await f.controller.sends.reconcileReceipts();assert.deepEqual(plain(await f.get()),before);
 w.now=deadline(before)+1;await tick();assert.equal((await f.get()).state,'uncertain');
 await f.controller.sends.reconcileReceipts();await f.controller.sends.flushQueue();assert.equal(f.calls.filter(c=>c.method==='POST').length,0);
 assert.ok(f.calls.every(c=>c.path==='/api/receipts/recover?session=%2Fsynthetic%2Fraw-alias'&&c.method==='GET'));
});

for(const indexedDB of [false,true])test('maintenance storage failure leaves durable state truthful and retries '+(indexedDB?'IDB':'fallback'),async t=>{
 const {w,f,tick}=await fixture(t,{indexedDB});await f.seed();await f.dispatch();const before=plain(f.raw()[0]);w.now=deadline(before)+1;
 let restore=()=>{};
 if(indexedDB)w.idb.control.abortNextPut=true;
 else {const original=w.Storage.prototype.setItem;let failed=false;w.Storage.prototype.setItem=function(key,value){if(!failed&&key==='omp-pulse-queue-v3:'+f.namespace){failed=true;throw Error('Synthetic storage full')}return original.call(this,key,value)};restore=()=>w.Storage.prototype.setItem=original}
 await tick();assert.deepEqual(plain(f.raw()[0]),before);assert.equal(f.snapshot()[0].state,'dispatching');assert.match(f.store.getState().error,/saved prompt was kept/);
 restore();await tick();assert.equal((await f.get()).state,'uncertain');assert.equal(f.snapshot()[0].state,'uncertain');assert.equal(f.calls.length,0);
});

for(const binding of [undefined,{version:1,requestedSessionPath:'/synthetic/raw-alias',canonicalSessionPath:'/canonical'},false,{version:99}])test('expiry preserves legacy token absence and prior evidence '+JSON.stringify(binding),async t=>{
 const {w,f,tick}=await fixture(t,{indexedDB:true});await f.seed();await f.dispatch();const stored=plain(f.raw()[0]);
 delete stored.intentToken;stored.receipt={commandId:'recover',sessionPath:'/canonical',state:'accepted',createdAt:1,updatedAt:2};if(binding!==undefined)stored.receiptBinding=binding;
 w.idb.inject(stored);await f.rehydrate();const before=plain(f.raw()[0]);w.now=deadline(before)+1;await tick();const after=plain(f.raw()[0]);
 assert.equal(after.state,'uncertain');assert.equal(after.intentToken,undefined);assert.deepEqual({...after,state:before.state,updatedAt:before.updatedAt},before);
});

for(const retirement of ['namespace','controller','session-generation'])test('queued expiry cannot commit after '+retirement+' retirement',async t=>{
 const {w,f,settle}=await fixture(t,{indexedDB:true});await f.seed();await f.dispatch();const before=plain(f.raw()[0]);w.now=deadline(before)+1;
 let release;let first=true;
 Object.defineProperty(w.navigator,'locks',{value:{request(_name,_options,run){if(first){first=false;return new Promise((resolve,reject)=>{release=()=>Promise.resolve().then(run).then(resolve,reject)})}return run()}},configurable:true});
 const pending=f.controller.sends.maintainLocalPendingSends();await settle();assert.equal(typeof release,'function');
 if(retirement==='namespace')f.queue.setOfflineQueueNamespace('replacement-credential');
 else if(retirement==='controller')f.controller.chat.disposed=true;
 else f.controller.chat.generation++;
 release();await pending;await settle();assert.deepEqual(plain(f.raw()[0]),before);assert.equal(f.calls.length,0);
});

test('overlapping maintenance expires once and repeated ineligible pass writes nothing',async t=>{
 const {w,f}=await fixture(t,{indexedDB:true});await f.seed();await f.dispatch();const before=plain(await f.get());w.now=deadline(before)+1;
 const puts=()=>w.idb.calls.filter(c=>c.type==='put').length,beforePuts=puts();
 await Promise.all([f.queue.maintainPendingSends(f.namespace),f.queue.maintainPendingSends(f.namespace)]);
 assert.equal(puts()-beforePuts,1);const stable=f.snapshot(),calls=w.idb.calls.length;await f.queue.maintainPendingSends(f.namespace);
 assert.equal(puts()-beforePuts,1);assert.equal(w.idb.calls.length,calls);assert.equal(f.snapshot(),stable);
});

for (const indexedDB of [false, true]) test('a message its agent died over outlives the day, up to the entry limit ' + (indexedDB ? 'IDB' : 'fallback'), async t => {
 const { w, f } = await fixture(t, { indexedDB });
 const settle = async (id, code) => {
  await f.seed(id); w.now++;
  await f.queue.update(id, { state: 'completed', receipt: { commandId: id, sessionPath: '/synthetic/raw-alias', state: 'completed', code, createdAt: w.now, updatedAt: w.now } }, f.namespace);
 };
 await settle('answered'); for (let i = 0; i < 52; i++)await settle('cut-' + i, 'agent_interrupted');
 w.now += 25 * 60 * 60 * 1000;
 const kept = Array.from({ length: 50 }, (_, i) => 'cut-' + (i + 2)).sort(), stored = () => Array.from(f.raw(), row => row.commandId).sort();
 await f.seed('next'); assert.deepEqual(Array.from(f.snapshot(), row => row.commandId).sort(), [...kept, 'next'].sort());
 await f.rehydrate(); assert.deepEqual(stored(), [...kept, 'next'].sort());
 const entry = await f.queue.getQueued('cut-2', f.namespace); assert.equal(await f.queue.removeIntent(entry, f.namespace, () => true), true);
 assert.ok(!stored().includes('cut-2'));
});

test('late preflight failure cannot roll expired uncertainty back to saved',async t=>{
 const {w,f,tick,settle}=await fixture(t);await f.seed();let reject;let sends=0;
 const drain=f.queue.flush(async()=>{sends++;return new Promise((_resolve,fail)=>{reject=fail})},{namespace:f.namespace,isTransient:()=>false});
 await settle();const claimed=plain(await f.get());assert.equal(claimed.state,'dispatching');w.now=deadline(claimed)+1;await tick();assert.equal((await f.get()).state,'uncertain');
 reject(new f.queue.UndispatchedError('unsupported preflight'));await drain;await f.controller.sends.flushQueue();assert.equal((await f.get()).state,'uncertain');assert.equal(sends,1);assert.equal(f.calls.length,0);
});

test('late handoff is fenced after expiry; a valid original POST receipt may still reconcile',async t=>{
 const {w,f,tick,settle}=await fixture(t);await f.seed();let resolve;let sends=0;
 const drain=f.queue.flush(async()=>{sends++;return new Promise(done=>{resolve=done})},{namespace:f.namespace,isTransient:()=>false});
 await settle();const claimed=plain(await f.get());w.now=deadline(claimed)+1;await tick();
 await assert.rejects(f.queue.assertDispatchCurrent(claimed,f.namespace,()=>true),/intent changed/);
 const receipt={commandId:'recover',sessionPath:'/canonical',state:'completed',createdAt:1,updatedAt:2};
 resolve({ok:true,receipt,receiptBinding:{version:1,requestedSessionPath:claimed.sessionPath,canonicalSessionPath:receipt.sessionPath}});await drain;
 assert.equal((await f.get()).state,'completed');assert.equal(sends,1);assert.equal(f.calls.length,0);
});

for(const waiting of [false,true])test('storage that does not answer is told of only with a message waiting: '+waiting,async t=>{
 const {w,f}=await fixture(t,{indexedDB:true});if(waiting){await f.seed();await f.dispatch();w.now=deadline(plain(f.raw()[0]))+1}
 else{f.queue.setOfflineQueueNamespace('temporary');f.queue.setOfflineQueueNamespace(f.namespace)}
 let asked=0;Object.defineProperty(w.navigator,'locks',{value:{request(){asked++;return Promise.reject(new Error('Local storage is busy'))}},configurable:true});
 await f.controller.sends.maintainLocalPendingSends();
 assert.ok(asked>0);assert.equal(/saved prompt was kept/.test(f.store.getState().error??''),waiting);
});

test('native local maintenance is a strict no-op without native wake or storage write',async t=>{
 const {w,f}=await fixture(t,{indexedDB:true});await f.seed();await f.dispatch();const before=plain(f.raw()[0]);w.now=deadline(before)+1;
 const nativeCalls=[];w.OmpNative={senderRequired:()=>true};w.OmpOutbox={postMessage:value=>{nativeCalls.push(value);throw Error('Native bridge prohibited')}};
 const calls=w.idb.calls.length;await f.queue.maintainPendingSends(f.namespace);await f.controller.sends.maintainLocalPendingSends();
 assert.equal(w.idb.calls.length,calls);assert.deepEqual(nativeCalls,[]);assert.deepEqual(plain(f.raw()[0]),before);
});

test('update recovery targets the pending conversation instead of an unrelated open chat',async t=>{
 const {f}=await fixture(t);
 f.store.setState({sessionPath:'/synthetic/idle-chat'});
 await f.seed();
 const blocked=f.controller.getUpdateSafety();
 assert.equal(blocked.pendingWork,true);
 assert.equal(blocked.pendingSessionPath,'/synthetic/raw-alias');
 await f.queue.update('recover', { state: 'received' }, f.namespace);
 assert.equal(f.controller.getUpdateSafety().pendingWork, false, 'the computer has it: a reload loses nothing');
 await f.controller.clearOutbox();
 assert.equal(f.controller.getUpdateSafety().pendingWork,false);
 assert.equal(f.controller.getUpdateSafety().pendingSessionPath,null);
 assert.equal(f.calls.length,0);
});

// Reload the outbox after changing credentials. A later command with the same words never got a row.
for (const indexedDB of [false, true]) test(`only the interrupted send whose row was shown stays settled across hydration (${indexedDB ? 'IDB' : 'fallback'})`, async t => {
  const { f, w } = await fixture(t, { indexedDB });
  const { controller, queue, namespace, store } = f;
  const path = '/synthetic/raw-alias';
  const interrupt = async (id, at) => {
    await queue.enqueue({ commandId: id, sessionPath: path, text: '/review', namespace });
    const receipt = { state: 'completed', commandId: id, sessionPath: path, createdAt: at, updatedAt: at + 300, code: 'agent_interrupted' };
    const receiptBinding = { version: 1, requestedSessionPath: path, canonicalSessionPath: path };
    await queue.update(id, { state: receipt.state, receipt, receiptBinding }, namespace);
  };
  controller.chat.path = path;
  controller.sends.reset();
  store.getState().beginSession(path);
  const row = (id, at) => ({ id, sourceEntryId: id, text: 'Expanded instructions', role: 'user', parts: [], createdAt: new w.Date(at) });
  const newer = row('later', w.now + 10000);
  const pending = () => Array.from(f.projectPendingIntents([newer], controller.getSavedPrompts(), path,
    controller.getReceiptScope(), controller, { hasEarlier: true }).pending, e => e.commandId);
  await interrupt('written', w.now);
  await interrupt('lost', w.now + 1000);
  assert.deepEqual(pending(), ['written', 'lost'], 'same local millisecond, in the order sent');
  const saved = row('prompt', w.now + 150);
  store.getState().apply({ type: 'page', alone: true, page: {
    lines: [{ type: 'message', id: saved.id, row: saved }], from: null, to: 10,
  } });
  assert.equal(store.getState().messages[0].sourceEntryId, 'prompt');
  controller.closeSession();
  await f.rehydrate();
  assert.deepEqual(pending(), ['lost'], 'the expanded prompt does not return, its twin remains recoverable');
  assert.equal(f.snapshot().length, 2, 'no receipt was discarded');
  await controller.clearOutbox();
  await interrupt('written', w.now);
  assert.deepEqual(pending(), ['written'], 'a new local intent is not an old one');
  assert.equal(f.calls.length, 0);
});

for (const storage of ['IDB', 'fallback']) test(`only a matching receipt can locate a saved prompt outside the window (${storage})`, async t => {
  const { f, w, settle } = await fixture(t, { indexedDB: storage === 'IDB' });
  const { controller, queue, namespace, store } = f;
  const path = '/synthetic/raw-alias';
  const replies = new Map(), reads = [];
  controller.http.fetchAuthed = async (url, init) => {
    const { pathname, searchParams } = new URL(url, 'https://example.invalid');
    const id = pathname.split('/').at(-1);
    reads.push([id, init.method, searchParams.get('session'), searchParams.get('written')]);
    return { ok: true, status: 200, json: async () => replies.get(id) };
  };
  const ids = ['shown', 'missing', 'other', 'late', 'invalid', 'different-turn', 'another-id', 'daemon'];
  for (const id of ids) {
    await f.seed(id);
    const state = id === 'daemon' ? 'forwarded' : 'completed';
    const code = state === 'forwarded' ? 'agent_accepted_outcome_untracked' : 'agent_interrupted';
    const receipt = { commandId: id, sessionPath: '/canonical', state, code, createdAt: w.now, updatedAt: w.now + 300 };
    const receiptBinding = { version: 1, requestedSessionPath: path, canonicalSessionPath: '/canonical' };
    await queue.update(id, { state, receipt, receiptBinding }, namespace);
    replies.set(id, { ok: true, receipt: { ...receipt }, receiptBinding: { ...receiptBinding }, written: { id: `user-${id}`, at: w.now } });
    w.now += 500;
  }
  delete replies.get('missing').written;
  replies.get('other').receiptBinding.canonicalSessionPath = replies.get('other').receipt.sessionPath = '/not-here';
  replies.get('late').written.at += 301;
  replies.get('invalid').written.id = '';
  replies.get('different-turn').receipt.updatedAt++;
  replies.get('another-id').receipt.commandId = 'shown';
  const original = plain(f.raw());
  controller.chat.path = path;
  controller.sends.reset();
  store.getState().beginSession(path);
  for (const id of ['newer', 'newest']) {
    const row = { id, sourceEntryId: id, text: id, role: 'user', parts: [], createdAt: new w.Date(w.now + 10000) };
    store.getState().apply({ type: 'page', alone: true, page: { lines: [{ id, type: 'message', row }], from: 1000, to: 2000 } });
    await settle();
  }
  assert.deepEqual(reads, ids.map(id => [id, 'GET', path, 'true']), 'one scoped check per interruption, not per page');
  assert.deepEqual(Array.from(f.snapshot()).filter(row => row.shownRow).map(row => row.shownRow.id), ['user-shown', 'user-daemon']);
  assert.deepEqual(plain(f.raw()), original, 'this does not change delivery');
});

for (const change of ['chat', 'pairing', 'replacement']) test(`a late saved row does not cross a ${change} change`, async t => {
  const { f, w, settle } = await fixture(t, { indexedDB: true });
  const { controller, queue, namespace, store } = f;
  const path = '/synthetic/raw-alias';
  const receipt = { state: 'completed', commandId: 'recover', sessionPath: path, createdAt: w.now, updatedAt: w.now + 100, code: 'agent_interrupted' };
  const receiptBinding = { version: 1, requestedSessionPath: path, canonicalSessionPath: path };
  const interrupt = async () => {
    await f.seed();
    await queue.update('recover', { state: receipt.state, receipt, receiptBinding }, namespace);
  };
  await interrupt();
  const late = Promise.withResolvers();
  let read = false;
  controller.http.fetchAuthed = async () => { read = true; return late.promise; };
  controller.chat.path = path;
  controller.sends.reset();
  store.getState().beginSession(path);
  const row = { id: 'next', sourceEntryId: 'next', text: 'later', role: 'user', parts: [], createdAt: new w.Date(w.now + 5000) };
  store.getState().apply({ type: 'page', alone: true, page: { lines: [{ id: row.id, type: 'message', row }], from: 1000, to: 2000 } });
  assert.equal(read, true);
  if (change === 'chat') controller.closeSession();
  if (change === 'pairing') await f.rehydrate();
  if (change === 'replacement') {
    assert.equal(await queue.removeIntent(f.snapshot()[0], namespace, () => true), true);
    await interrupt();
  }
  late.resolve({ ok: true, status: 200, json: async () => ({ ok: true, receipt, receiptBinding, written: { id: 'old', at: w.now } }) });
  await settle();
  assert.equal(f.snapshot().length, 1);
  assert.equal(f.snapshot()[0].shownRow, undefined);
});

for (const lost of [1, 2]) test(`an interrupted row above the first page: ${lost} lost answers`, async t => {
  const { f, w, settle } = await fixture(t);
  const { controller, queue, namespace, store } = f;
  const path = '/synthetic/raw-alias';
  const receipt = { state: 'completed', commandId: 'recover', sessionPath: path, createdAt: w.now, updatedAt: w.now + 100, code: 'agent_interrupted' };
  const receiptBinding = { version: 1, requestedSessionPath: path, canonicalSessionPath: path };
  await f.seed();
  await queue.update('recover', { state: receipt.state, receipt, receiptBinding }, namespace);
  const reads = [];
  controller.http.fetchAuthed = async (url, init) => {
    reads.push([init.method, url.endsWith('&written=true')]);
    if (reads.length <= lost) throw new TypeError('Failed to fetch');
    return { ok: true, status: 200, json: async () => ({ ok: true, receipt, receiptBinding, written: { id: 'saved', at: w.now } }) };
  };
  controller.chat.path = path;
  controller.sends.reset();
  store.getState().beginSession(path);
  for (const delta of [-1000, 5000, 6000]) {
    const id = `row${delta}`, row = { id, sourceEntryId: id, text: id, role: 'user', parts: [], createdAt: new w.Date(w.now + delta) };
    store.getState().apply({ type: 'page', alone: true, page: { lines: [{ id, type: 'message', row }], from: 1000, to: 2000 } });
    await settle();
    assert.equal(reads.length, delta < 0 ? 0 : 1);
  }
  for (const tick of [1, 2, 30, 60]) { controller.sends.checkReceipts(tick); await settle(); }
  assert.deepEqual(reads, [['GET', true], ['GET', true]]);
  assert.equal(f.snapshot()[0].shownRow?.id, lost === 1 ? 'saved' : undefined);
});

for (const indexedDB of [true, false]) for (const when of ['socket', 'history', 'both', 'resume', 'left', 'replaced'])
  test(`outbox opens after ${when} (${indexedDB ? 'IDB' : 'fallback'})`, async t => {
    const { f, w, settle } = await fixture(t, { indexedDB });
    const { queue, namespace, controller, store } = f;
    const path = '/synthetic/raw-alias';
    // Both are with the computer when this app closes. An opening should
    // ask only for this conversation, a foreground wake for both.
    for (const [id, sessionPath] of [['recover', path], ['other', '/other']]) {
      await queue.enqueue({ commandId: id, sessionPath, text: 'follow up', namespace });
      const receipt = { state: 'received', commandId: id, sessionPath, createdAt: w.now, updatedAt: w.now };
      const receiptBinding = { version: 1, requestedSessionPath: sessionPath, canonicalSessionPath: sessionPath };
      await queue.update(id, { state: receipt.state, receipt, receiptBinding }, namespace);
    }
    const lock = Promise.withResolvers(), ready = Promise.withResolvers();
    Object.defineProperty(w.navigator, 'locks', { configurable: true, value: {
      async request(name, _options, run) {
        if (name === `omp-pulse-outbox:${namespace}`) { ready.resolve(); await lock.promise; }
        return run();
      },
    } });
    const loading = f.rehydrate();
    await ready.promise;
    assert.equal(f.snapshot().length, 0);
    controller.chat.path = path;
    controller.sends.reset();
    store.getState().beginSession(path);
    if (when === 'resume') void controller.sends.reconcileReceipts();
    else {
      if (when !== 'history') void controller.sends.reconcileReceipts(path);
      if (when !== 'socket') controller.sends.reconcileOpened(path);
    }
    if (when === 'left') controller.closeSession();
    if (when === 'replaced') queue.setOfflineQueueNamespace('another-pairing');
    assert.equal(f.calls.length, 0);
    lock.resolve();
    await loading;
    await settle();
    const expected = when === 'left' || when === 'replaced' ? [] : when === 'resume' ? ['other', 'recover'] : ['recover'];
    assert.deepEqual(Array.from(f.calls, ({ path, method }) => `${method} ${path.split('?')[0]}`).sort(),
      expected.map(id => `GET /api/receipts/${id}`), 'do not wait for a timer or a second opening');
  });
