import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {bundleDomFixture,createDomFixture,root} from './support/react-dom.mjs';
const require=createRequire(resolve(root,'web/package.json'));
const app=path=>JSON.stringify(resolve(root,'web/src',path));

// The device's own answer is the only thing replaced: what the screen does
// with it, and what it remembers, is the real code.
const access={name:'notification-access-fixture',resolveId:id=>id.endsWith('/notification-access')?'\0access':null,
  load:id=>id==='\0access'?'export const readNotificationAccess=()=>window.fixture.read();export const turnOnNotifications=()=>window.fixture.turnOn();':null};
const code=await bundleDomFixture(`
import {createElement as h,act} from ${JSON.stringify(require.resolve('react'))};
import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
import {PairedNotifications} from ${app('app/PairedNotifications.tsx')};
import {readNudgeDeclines} from ${app('platform/notification-nudge.ts')};
window.fixture={act,readNudgeDeclines,mount(onDone){const r=createRoot(document.getElementById('root'));r.render(h(PairedNotifications,{onDone}));return r}};
`,[access]);

async function fixture(t,{read,turnOn=async()=>true}){
  const dom=createDomFixture(code),w=dom.window,{act}=w.fixture;
  let finished=0,mounted;
  Object.assign(w.fixture,{read,turnOn});
  await act(async()=>{mounted=w.fixture.mount(()=>{finished+=1})});
  t.after(async()=>{await act(async()=>mounted.unmount());dom.close()});
  const button=text=>[...w.document.querySelectorAll('button')].find(b=>b.textContent.trim()===text);
  return{w,act,button,finished:()=>finished,text:()=>w.document.body.textContent,
    declines:()=>w.fixture.readNudgeDeclines().count,
    click:text=>act(async()=>{assert.ok(button(text),text);button(text).click()})};
}
const askable=async()=>({available:true,on:false,blocked:false});

test('a freshly paired phone turns notifications on with one tap and goes on to the app',async t=>{
  let turnedOn=0;
  const f=await fixture(t,{read:askable,turnOn:async()=>{turnedOn+=1;return true}});
  assert.equal(f.finished(),0);
  await f.click('Turn on notifications');
  assert.equal(turnedOn,1);
  assert.equal(f.finished(),1);
  assert.equal(f.declines(),0);
});

for(const [name,state] of [['already on',{available:false,on:true,blocked:false}],['blocked or unsupported',{available:false,on:false,blocked:true}]])
  test(`a phone where notifications are ${name} is not asked`,async t=>{
    const f=await fixture(t,{read:async()=>state});
    assert.equal(f.finished(),1);
    assert.equal(f.button('Turn on notifications'),undefined);
    assert.equal(f.declines(),0);
  });

test('Not now goes on, and counts as a no for the ask inside a chat',async t=>{
  const f=await fixture(t,{read:askable});
  await f.click('Not now');
  assert.equal(f.finished(),1);
  assert.equal(f.declines(),1);
});

test('refusing the system prompt also counts as a no',async t=>{
  const f=await fixture(t,{read:askable,turnOn:async()=>false});
  await f.click('Turn on notifications');
  assert.equal(f.finished(),1);
  assert.equal(f.declines(),1);
});

test('a failure keeps the screen, says why, and either button still works',async t=>{
  let works=false;
  const f=await fixture(t,{read:askable,turnOn:async()=>{if(!works)throw new Error('Computer did not answer');return true}});
  await f.click('Turn on notifications');
  assert.equal(f.finished(),0);
  assert.ok(f.w.document.querySelector('[role="alert"]'));
  works=true;
  await f.click('Turn on notifications');
  assert.equal(f.finished(),1);
});

test('Not now works while the browser never answers, and is not a no',async t=>{
  let answer;
  const f=await fixture(t,{read:askable,turnOn:()=>new Promise(resolve=>{answer=resolve})});
  await f.click('Turn on notifications');
  await f.click('Not now');
  assert.equal(f.finished(),1);
  assert.equal(f.declines(),0,'the chat may ask again');
  await f.act(async()=>answer(true));
  assert.equal(f.finished(),1,'a late answer finds the step over');
});

test('a phone that never answers the question still opens',async t=>{
  const f=await fixture(t,{read:()=>new Promise(()=>{})});
  assert.equal(f.finished(),0);
  await f.act(async()=>{await new Promise(r=>setTimeout(r,1700))});
  assert.equal(f.finished(),1);
});
