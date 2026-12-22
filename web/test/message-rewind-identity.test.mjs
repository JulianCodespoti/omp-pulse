import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {bundleDomFixture,createDomFixture,root} from './support/react-dom.mjs';
const require=createRequire(resolve(root,'web/package.json'));
const rpc=resolve(root,'web/src/runtime/rpc-client.ts');
const code=await bundleDomFixture(`
import {createElement as h,act} from ${JSON.stringify(require.resolve('react'))};
import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
import {useMessageActions} from ${JSON.stringify(resolve(root,'web/src/app/parts/MessageActions.tsx'))};
import {DaemonApi} from ${JSON.stringify(rpc)};
import {readDraft,seedDraft} from ${JSON.stringify(resolve(root,'web/src/app/composer/use-draft.ts'))};
const calls=[],branched=[];window.syntheticSends=[];
DaemonApi.prototype.getBranchMessages=async()=>[{entryId:'u1',text:'continue'},{entryId:'u2',text:'continue'}];
DaemonApi.prototype.branch=(...args)=>new Promise((resolve,reject)=>calls.push({args,resolve,reject}));
const first={id:'ui-one',sourceEntryId:'u1',role:'user',text:'continue',parts:[{kind:'text',text:'continue'}]};
const second={...first,id:'ui-two',sourceEntryId:'u2'};
function App(){const actions=useMessageActions({sessionPath:'/synthetic/a',messages:[first,second],onBranched:p=>branched.push(p)});window.actions=actions;return actions.sheet}
window.fixture={act,calls,branched,first,second,readDraft,mount(){seedDraft('/synthetic/a','Unsent original');const r=createRoot(document.getElementById('root'));r.render(h(App));return r}};
`,[{name:'synthetic-prompt-delivery',resolveId(id,importer){if((importer?.endsWith('/MessageActions.tsx')||importer?.endsWith('/message-edit.ts'))&&id.endsWith('runtime/rpc-client'))return '\0rpc-fixture';return null},load(id){if(id==='\0rpc-fixture')return `export{DaemonApi,isOwnershipError}from ${JSON.stringify(rpc)};export const sendPromptDurably=async(path,text,images,options)=>{window.syntheticSends.push({path,text});options.onSaved?.();return{state:'queued',commandId:'synthetic-command'}}`;return null}}]);
async function fixture(t){const dom=createDomFixture(code),w=dom.window,{act,calls,branched,readDraft,second}=w.fixture;w.Element.prototype.getAnimations=()=>[];const timers=new Map(),set=w.setTimeout.bind(w),clear=w.clearTimeout.bind(w);let seq=9000;w.setTimeout=(cb,ms,...args)=>{if(ms===120){const id=seq++;timers.set(id,cb);return id}return set(cb,ms,...args)};w.clearTimeout=id=>{timers.delete(id);clear(id)};let r;await act(async()=>{r=w.fixture.mount()});t.after(async()=>{try{await act(async()=>r.unmount());assert.deepEqual(dom.blocked,[])}finally{dom.close()}});const button=text=>[...w.document.querySelectorAll('button')].find(b=>b.textContent===text),click=text=>act(async()=>{assert.ok(button(text),text);button(text).click()});return{w,act,calls,branched,readDraft,button,click,sends:w.syntheticSends,open:(extra={})=>act(async()=>w.actions.open({...second,...extra})),tick:()=>act(async()=>{const ready=[...timers.values()];timers.clear();for(const cb of ready)cb()}),type:value=>act(async()=>{const input=w.document.querySelector('textarea[placeholder="Edit your message…"]');assert.ok(input);Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype,'value').set.call(input,value);input.dispatchEvent(new w.Event('input',{bubbles:true}))}),finish:(i,result={sessionPath:'/synthetic/new-branch',text:'continue',cancelled:false})=>act(async()=>calls[i].resolve(result))};}
test('Branch from here uses the selected source id rather than the first identical text',async t=>{const f=await fixture(t);await f.open();await f.click('Branch from here');await f.click('Branch');assert.deepEqual(Array.from(f.calls[0].args),['/synthetic/a','u2'])});
test('cancelled direct branch cannot clear an unsent draft or navigate',async t=>{const f=await fixture(t);await f.open();await f.click('Branch from here');await f.click('Branch');await f.finish(0,{sessionPath:'/synthetic/a',text:'',cancelled:true});assert.equal(f.readDraft('/synthetic/a'),'Unsent original');assert.equal(f.branched.length,0)});
test('Edit keeps exact source id and sends only to the returned branch',async t=>{const f=await fixture(t);await f.open();await f.click('Edit');await f.tick();await f.type('Edited second prompt');await f.click('Send');assert.deepEqual(Array.from(f.calls[0].args),['/synthetic/a','u2']);await f.finish(0);assert.deepEqual(Array.from(f.sends,x=>({...x})),[{path:'/synthetic/new-branch',text:'Edited second prompt'}]);assert.deepEqual(Array.from(f.branched),['/synthetic/new-branch'])});
test('an image-only turn retains rewind intent even with empty original text',async t=>{const f=await fixture(t);await f.open({text:'',parts:[]});await f.click('Edit');await f.tick();await f.type('New caption');await f.click('Send');assert.equal(f.calls.length,1);assert.equal(f.sends.length,0);assert.deepEqual(Array.from(f.calls[0].args),['/synthetic/a','u2']);await f.finish(0);assert.equal(f.sends[0].path,'/synthetic/new-branch')});
test('cancelled edited rewind never sends its edited prompt',async t=>{const f=await fixture(t);await f.open();await f.click('Edit');await f.tick();await f.type('Edited text');await f.click('Send');await f.finish(0,{sessionPath:'/synthetic/a',text:'',cancelled:true});assert.equal(f.sends.length,0);assert.equal(f.branched.length,0);assert.equal(f.readDraft('/synthetic/a'),'Unsent original')});
test('current direct branch restores its text without changing the source draft',async t=>{const f=await fixture(t);await f.open();await f.click('Branch from here');await f.click('Branch');await f.finish(0);assert.equal(f.readDraft('/synthetic/new-branch'),'continue');assert.equal(f.readDraft('/synthetic/a'),'Unsent original');assert.deepEqual(Array.from(f.branched),['/synthetic/new-branch'])});
test('failed edited branch retains the edit and never sends or retries automatically',async t=>{const f=await fixture(t);await f.open();await f.click('Edit');await f.tick();await f.type('Edited text');await f.click('Send');await f.act(async()=>f.calls[0].reject(new Error('Synthetic branch failure')));assert.equal(f.sends.length,0);assert.equal(f.calls.length,1);assert.equal(f.w.document.querySelector('textarea').value,'Edited text')});

for (const sourceEntryId of [undefined, '', '   ']) {
  test(`no history edit without an exact entry: ${JSON.stringify(sourceEntryId)}`, async t => {
    const f = await fixture(t);
    await f.open({ sourceEntryId });
    assert.equal(Boolean(f.button('Edit') && !f.button('Edit').disabled), false);
    assert.equal(f.calls.length, 0);
    assert.equal(f.sends.length, 0);
  });
}

test('a malformed branch response cannot append an edit to the original session', async t => {
  const f = await fixture(t);
  await f.open();
  await f.click('Edit');
  await f.tick();
  await f.type('My revision');
  await f.click('Send');
  await f.finish(0, { sessionPath:'/synthetic/a', cancelled:false });
  assert.equal(f.sends.length, 0);
  assert.equal(f.branched.length, 0);
  assert.equal(f.w.document.querySelector('textarea').value, 'My revision');
});
