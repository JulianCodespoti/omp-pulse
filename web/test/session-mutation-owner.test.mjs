import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {bundleDomFixture,createDomFixture,root} from './support/react-dom.mjs';
const require=createRequire(resolve(root,'web/package.json'));
const code=await bundleDomFixture(`
import {createElement as h,act} from ${JSON.stringify(require.resolve('react'))};
import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
import {SessionActionsSheet} from ${JSON.stringify(resolve(root,'web/src/app/sessions/SessionActionsSheet.tsx'))};
import {DaemonApi} from ${JSON.stringify(resolve(root,'web/src/runtime/rpc-client.ts'))};
import {Notices} from ${JSON.stringify(resolve(root, 'web/src/app/Notices.tsx'))};
const calls=[],closed=[],changed=[],copies=[];
for(const method of ['setSessionName','fork'])DaemonApi.prototype[method]=(...args)=>new Promise((resolve,reject)=>calls.push({method,args,resolve,reject}));
const fetchOther=window.fetch;
window.fetch=(url,init)=>{
 if(!url.startsWith('/api/desktop/open'))return fetchOther(url,init);
 const {promise,resolve,reject}=Promise.withResolvers();
 calls.push({url,method:init.method??'GET',signal:init.signal,body:init.body&&JSON.parse(init.body),
  resolve:body=>resolve({ok:true,status:200,json:async()=>body}),reject});
 return promise;
};
window.fixture={act,calls,closed,changed,copies,mount(){const r=createRoot(document.getElementById('root'));const render=(path='/synthetic/a',extra={})=>r.render(h('div',null,h(SessionActionsSheet,{session:path?{path,title:'Session A',cwd:'/synthetic',running:false,...extra}:null,onOpenChange:v=>closed.push(v),onChanged:()=>changed.push(true),onOpenSession:p=>copies.push(p)}),h(Notices)));render();return{render,unmount:()=>r.unmount()}}};
`);
async function fixture(t){const dom=createDomFixture(code),w=dom.window,{act,calls,closed,changed}=w.fixture;let r,unmounted=false;await act(async()=>{r=w.fixture.mount()});const unmount=async()=>{if(!unmounted){unmounted=true;await act(async()=>r.unmount())}};t.after(async()=>{try{await unmount();assert.deepEqual(dom.blocked,[])}finally{dom.close()}});const el=id=>w.document.querySelector(`[data-testid="${id}"]`);return{w,act,calls,closed,changed,el,unmount,render:(...a)=>act(async()=>r.render(...a)),click:id=>act(async()=>el(id).click()),finish:(i,result)=>act(async()=>calls[i].resolve(result)),type:value=>act(async()=>{const input=el('rename-input');Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype,'value').set.call(input,value);input.dispatchEvent(new w.Event('input',{bubbles:true}))})};}
const opened = { ok: true, ready: true, bridged: true, pane: 'block-19', tab: { id: '4', number: 1, label: 'Session A' }, workspace: { id: '17', label: 'Synthetic workspace', created: false } };
const queued = { ok: true, queued: true };
const visible = (f, value) => {
  Object.defineProperty(f.w.document, 'visibilityState', { value, configurable: true });
  f.w.document.dispatchEvent(new f.w.Event('visibilitychange'));
};
const poll = (f) => f.act(async () => { visible(f, 'visible'); visible(f, 'hidden'); });

test('a running chat queues one move and reports its result without another POST', async t => {
  const f = await fixture(t);
  const path = '/synthetic/with spaces & signs.jsonl';
  await f.render(path, { running: true });
  await f.act(async () => {
    const action = f.el('action-open-on-computer');
    action.click();
    action.click();
  });
  assert.deepEqual(Array.from(f.calls, call => call.method), ['POST']);
  assert.deepEqual({ ...f.calls[0].body }, { sessionPath: path, waitForIdle: true });
  assert.equal(f.calls[0].signal, undefined, 'leaving must not abort the submission');
  visible(f, 'hidden');
  await f.finish(0, queued);
  assert.match(f.el('computer-open-queued').textContent, /Will open on your computer when this chat is idle/);
  assert.equal(f.closed.length, 0);
  await f.click('action-open-on-computer');
  assert.equal(f.calls.length, 1, 'a queued visit cannot submit another move');

  await poll(f);
  assert.equal(f.calls[1].method, 'GET');
  assert.equal(new URL(f.calls[1].url, f.w.location.href).searchParams.get('session'), path);
  await poll(f);
  assert.equal(f.calls.length, 2, 'waking the page again does not overlap a status read');
  await f.finish(1, queued);
  await poll(f);
  await f.finish(2, opened);
  assert.match(f.w.document.body.textContent, /Opened on your computer in Synthetic workspace, tab 1/);
  assert.deepEqual(Array.from(f.closed), [false]);
  assert.equal(f.changed.length, 1);
});

test('leaving a queued sheet cancels status observation, not the move', async t => {
  const f = await fixture(t);
  await f.click('action-open-on-computer');
  visible(f, 'hidden');
  await f.finish(0, queued);
  await poll(f);
  await f.render('/synthetic/b');
  assert.equal(f.calls[1].signal.aborted, true);
  await f.finish(1, opened);
  await poll(f);
  assert.deepEqual(Array.from(f.calls, call => call.method), ['POST', 'GET']);
  assert.equal(f.closed.length, 0);
  assert.doesNotMatch(f.w.document.body.textContent, /Opened on your computer|Will open on your computer/);
  assert.equal(f.el('action-open-on-computer').disabled, false);
});

test('a lost queue is reported in the sheet and leaves a manual retry', async t => {
  const f = await fixture(t);
  await f.click('action-open-on-computer');
  visible(f, 'hidden');
  await f.finish(0, queued);
  await poll(f);
  await f.finish(1, { ok: false, code: 'handoff_not_pending', error: 'Your computer is no longer tracking this open request.' });
  assert.match(f.w.document.querySelector('[role="alert"]').textContent, /no longer tracking this open request/);
  assert.equal(f.closed.length, 0);
  assert.equal(f.calls.length, 2);
  assert.equal(f.el('action-open-on-computer').disabled, false);
});

test('a stale owner hint does not prevent the daemon from opening a new tab', async t => {
  const f = await fixture(t);
  await f.render('/synthetic/a', { ownerPid: 42 });
  assert.equal(f.el('action-open-on-computer').textContent, 'Show on computer');
  await f.click('action-open-on-computer');
  await f.finish(0, opened);
  assert.match(f.w.document.body.textContent, /Opened on your computer in Synthetic workspace/);
  assert.doesNotMatch(f.w.document.body.textContent, /Shown on your computer/);
});
test('late handoff cannot close a different session menu',async t=>{const f=await fixture(t);await f.click('action-open-on-computer');await f.render('/synthetic/b');await f.finish(0,opened);assert.equal(f.closed.length,0);assert.equal(f.changed.length,0)});
test('close and reopen same session ignores old handoff completion',async t=>{const f=await fixture(t);await f.click('action-open-on-computer');await f.render(null);await f.render();await f.finish(0,opened);assert.equal(f.closed.length,0);assert.equal(f.changed.length,0)});
const forked={sessionPath:'/synthetic/copy',cancelled:false};
test('dismissing Duplicate before omp answers ignores its result',async t=>{const f=await fixture(t);await f.click('action-duplicate');await f.render(null);await f.finish(0,forked);assert.equal(f.calls.length,1);assert.equal(f.closed.length,0);assert.equal(f.changed.length,0)});
test('new session actions are usable while an old handoff is pending',async t=>{const f=await fixture(t);await f.click('action-open-on-computer');await f.render('/synthetic/b');assert.equal(f.el('action-open-on-computer').disabled,false);await f.click('action-open-on-computer');await f.finish(0,opened);assert.equal(f.el('action-open-on-computer').disabled,true);assert.equal(f.closed.length,0);await f.finish(1,opened);assert.deepEqual(Array.from(f.closed),[false])});
test('obsolete failure cannot show in another session menu',async t=>{const f=await fixture(t);await f.click('action-open-on-computer');await f.render('/synthetic/b');await f.act(async()=>f.calls[0].reject(new Error('Old handoff failed')));assert.equal(f.w.document.body.textContent.includes('Old handoff failed'),false)});
test('rename Cancel ignores an already-issued rename acknowledgement',async t=>{const f=await fixture(t);await f.click('action-rename');await f.type('New name');await f.click('rename-save');await f.click('rename-back');await f.finish(0);assert.equal(f.closed.length,0);assert.equal(f.changed.length,0)});
test('unmounted Duplicate ignores its completion',async t=>{const f=await fixture(t);await f.click('action-duplicate');await f.unmount();await f.finish(0,forked);assert.equal(f.calls.length,1);assert.equal(f.changed.length,0)});
test('current duplicate copies the whole conversation, opens the copy and closes',async t=>{const f=await fixture(t);await f.click('action-duplicate');assert.equal(f.calls[0].method,'fork');assert.deepEqual(Array.from(f.calls[0].args),['/synthetic/a']);await f.finish(0,forked);assert.deepEqual(Array.from(f.w.fixture.copies),['/synthetic/copy']);assert.deepEqual(Array.from(f.closed),[false]);assert.equal(f.changed.length,1)});
test('current handoff failure can be retried',async t=>{const f=await fixture(t);await f.click('action-open-on-computer');await f.act(async()=>f.calls[0].reject(new Error('Current failure')));assert.ok(f.w.document.body.textContent.includes('Current failure'));await f.click('action-open-on-computer');assert.equal(f.calls.length,2)});
test('rename Enter repeats issue one rename',async t=>{const f=await fixture(t);await f.click('action-rename');await f.type('New name');await f.act(async()=>{const input=f.el('rename-input');for(let i=0;i<2;i++)input.dispatchEvent(new f.w.KeyboardEvent('keydown',{key:'Enter',bubbles:true}))});assert.equal(f.calls.length,1);await f.finish(0);assert.equal(f.changed.length,1)});
test('Close intent cancels Duplicate before controlled props update',async t=>{const f=await fixture(t);await f.click('action-duplicate');await f.act(async()=>f.w.document.querySelector('button[aria-label="Close"]').click());await f.finish(0,forked);assert.equal(f.calls.length,1);assert.deepEqual(Array.from(f.closed),[false]);assert.equal(f.changed.length,0)});
test('late duplicate acknowledgement cannot close the next menu',async t=>{const f=await fixture(t);await f.click('action-duplicate');await f.render('/synthetic/b');await f.finish(0,forked);assert.equal(f.closed.length,0);assert.equal(f.changed.length,0)});
test('ordinary metadata refresh preserves the current handoff',async t=>{const f=await fixture(t);await f.click('action-open-on-computer');await f.render('/synthetic/a',{preview:'updated preview'});await f.finish(0,opened);assert.equal(f.changed.length,1);assert.deepEqual(Array.from(f.closed),[false])});
test('a cancelled duplicate opens nothing, shows no error in the sheet and stays retryable', async t => {
  const f = await fixture(t);
  await f.click('action-duplicate');
  await f.finish(0, { sessionPath: '', cancelled: true });
  assert.equal(f.calls.length, 1);
  assert.equal(f.w.fixture.copies.length, 0);
  assert.equal(f.closed.length, 0);
  assert.equal(f.changed.length, 0);
  assert.equal(Boolean(f.el('action-sheet').querySelector('[role="alert"]')), false);
  assert.equal(f.el('action-duplicate').disabled, false);
});
test('pending handoff blocks competing duplicate and rename actions',async t=>{const f=await fixture(t);await f.click('action-open-on-computer');assert.equal(f.el('action-duplicate').disabled,true);assert.equal(f.el('action-rename').disabled,true);await f.click('action-duplicate');assert.equal(f.calls.length,1)});
test('the sheet offers the redesigned actions and no copy-id row',async t=>{const f=await fixture(t);const text=f.w.document.querySelector('[role="dialog"]').textContent;for(const label of ['Pin','Rename','Duplicate','Open on computer','Model & thinking','Copy path'])assert.ok(text.includes(label),label);assert.equal(f.el('action-copy-id')===null,true);assert.ok(!/herdr|laptop|Copy session|Change model/i.test(text))});
