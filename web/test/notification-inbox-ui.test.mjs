import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {bundleDomFixture,createDomFixture,root} from './support/react-dom.mjs';
const require=createRequire(resolve(root,'web/package.json'));
const src=p=>JSON.stringify(resolve(root,'web/src',p));
const code=await bundleDomFixture(`
import {createElement as h,act} from ${JSON.stringify(require.resolve('react'))};
import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
import {InboxScreen} from ${src('app/inbox/InboxScreen.tsx')};
import {ChatInboxStrip} from ${src('app/inbox/ChatInboxStrip.tsx')};
import {NotificationInbox} from ${src('runtime/notification-inbox.ts')};
import {createOmpStore} from ${src('runtime/omp-store.ts')};
const wire=(n,extra={})=>({daemonId:'d1',notificationId:'d1-'+n,kind:'agent_end',title:'Fix retries',body:'reply '+n,sessionPath:'/a',tag:'t'+n,read:false,dismissed:false,...extra});
window.fixture={act,wire,mount({rows,role,path='/a',sessions=[]}){rows=rows.map(([n,extra])=>wire(n,extra));
  const acks=[];let phase={error:null};
  const inbox=new NotificationInbox({pollMs:0,api:{
    list:async()=>{if(phase.error)throw phase.error;return {daemonId:'d1',cursor:'c',notifications:rows}},
    ack:async b=>{if(phase.ackError)throw phase.ackError;acks.push(JSON.parse(JSON.stringify(b)));for(const row of rows)if(b.ids.includes(row.notificationId)){row.read=true;if(b.state==='dismissed')row.dismissed=true}},
    role:async()=>role}});
  const store=createOmpStore();store.getState().setSessions(sessions);
  const controller={notificationInbox:inbox,getStore:()=>store};
  const opened=[];const closed=[];
  const r=createRoot(document.getElementById('root'));
  const screen=()=>r.render(h(InboxScreen,{controller,onOpen:i=>opened.push(i.notificationId),onClose:()=>closed.push(1)}));
  const strip=p=>r.render(h(ChatInboxStrip,{controller,sessionPath:p??path}));
  return {inbox,acks,phase,opened,closed,screen,strip,store,unmount:()=>r.unmount()};
}};
`);
const same=(a,b)=>assert.equal(JSON.stringify(a),JSON.stringify(b));
async function fixture(t,options){
  const dom=createDomFixture(code),w=dom.window,{act}=w.fixture;
  w.Element.prototype.getAnimations=()=>[];
  const f=w.fixture.mount(options);
  t.after(async()=>{try{await act(async()=>f.unmount())}finally{dom.close()}});
  const q=s=>[...w.document.querySelectorAll(s)];
  return {w,act,f,q,text:()=>w.document.body.textContent,
    sync:()=>act(async()=>{await f.inbox.refresh();await f.inbox.flush()}),
    click:s=>act(async()=>q(s)[0].click())};
}

const dismiss=f=>f.q('[data-testid="inbox-dismiss"]');
const ids=f=>f.q('[data-testid="inbox-row"]').map(r=>r.getAttribute('data-id'));
test('a control device sees newest first, dismisses by exact id and mark-all reads exactly what is listed',async t=>{
  const f=await fixture(t,{role:'control',rows:[[1],[2],[3,{sessionPath:'/b'}],[4,{read:true}]]});
  await f.act(async()=>f.f.screen());await f.sync();
  same(ids(f),['d1-4','d1-3','d1-2','d1-1']);
  assert.ok(f.text().includes('3 unread'));
  await f.act(async()=>dismiss(f)[1].click());await f.sync();
  same(f.f.acks,[{daemonId:'d1',ids:['d1-3'],state:'dismissed'}]);
  same(ids(f),['d1-4','d1-2','d1-1']);
  await f.click('[data-testid="inbox-mark-all"]');await f.sync();
  same(f.f.acks.at(-1),{daemonId:'d1',ids:['d1-2','d1-1'],state:'read'});
  assert.ok(f.text().includes('All read'));
  await f.click('[data-testid="inbox-open"]');
  same(f.f.opened,['d1-4']);
});
test('a read-only device can read the inbox and has nothing that changes it',async t=>{
  const f=await fixture(t,{role:'read',rows:[[1],[2]]});
  await f.act(async()=>f.f.screen());await f.sync();
  assert.equal(ids(f).length,2);
  assert.equal(dismiss(f).length,0);
  assert.equal(f.q('[data-testid="inbox-mark-all"],[data-testid="inbox-clear-all"]').length,0);
  assert.ok(f.q('[data-testid="inbox-readonly"]').length===1);
  assert.equal(f.f.acks.length,0);
});
test('offline keeps the last list, says changes are waiting, and recovers on retry',async t=>{
  const f=await fixture(t,{role:'control',rows:[[1],[2]]});
  await f.act(async()=>f.f.screen());await f.sync();
  f.f.phase.error=new TypeError('Failed to fetch');f.f.phase.ackError=new TypeError('Failed to fetch');
  await f.act(async()=>{f.f.inbox.dismiss(['d1-1'])});await f.sync();
  same(ids(f),['d1-2']);
  assert.ok(f.q('[data-testid="inbox-offline"]').length===1);
  assert.ok(f.text().includes('1 change will sync'));
  f.f.phase.error=null;f.f.phase.ackError=null;
  await f.click('[data-testid="inbox-offline"] button');await f.sync();
  assert.equal(f.q('[data-testid="inbox-offline"]').length,0);
  same(f.f.acks,[{daemonId:'d1',ids:['d1-1'],state:'dismissed'}]);
});
test('a question stays actionable: its state comes from the conversation, not the notification',async t=>{
  const f=await fixture(t,{role:'control',rows:[[1,{kind:'needs_input',reqId:3,sessionPath:'/q'}],[2,{kind:'needs_input',sessionPath:'/done'}]],
    sessions:[{path:'/q',status:'waiting'},{path:'/done'}]});
  await f.act(async()=>f.f.screen());await f.sync();
  const states=f.q('[data-testid="inbox-question"]').map(n=>n.getAttribute('data-state'));
  same(states,['closed','open']);
  await f.act(async()=>f.f.inbox.markRead(['d1-1']));await f.sync();
  await f.act(async()=>f.f.inbox.dismiss(['d1-1']));await f.sync();
  // Reading and clearing the notification did not answer the other question.
  same(f.q('[data-testid="inbox-question"]').map(n=>n.getAttribute('data-state')),['closed']);
  assert.ok(f.text().includes('doesn\u2019t answer it'));
});
test('an empty inbox and an unreachable first load say different things',async t=>{
  const f=await fixture(t,{role:'control',rows:[]});
  await f.act(async()=>f.f.screen());await f.sync();
  assert.equal(f.q('[data-testid="inbox-empty"]').length,1);
  const g=await fixture(t,{role:'control',rows:[]});g.f.phase.error=new TypeError('x');
  await g.act(async()=>g.f.screen());await g.sync();
  assert.equal(g.q('[data-testid="inbox-empty"]').length,0);
  assert.equal(g.q('[data-testid="inbox-offline"]').length,1);
});
const wait=ms=>new Promise(r=>setTimeout(r,ms));
test('the chat reads exactly the rows it rendered, after they were seen',async t=>{
  const f=await fixture(t,{role:'control',rows:[[1],[2],[3],[4],[5,{sessionPath:'/b'}]]});
  await f.sync();
  await f.act(async()=>f.f.strip());
  const shown=f.q('[data-testid="chat-inbox-row"]').map(r=>r.getAttribute('data-id'));
  // Three rows fit; the fourth unread reply and the other conversation's are not on screen.
  same(shown,['d1-4','d1-3','d1-2']);
  assert.equal(f.f.acks.length,0,'nothing is read the instant a row appears');
  await f.act(async()=>{await wait(1500)});await f.sync();
  same(f.f.acks,[{daemonId:'d1',ids:['d1-4','d1-3','d1-2'],state:'read'}]);
  assert.equal(f.f.inbox.view().visible.find(n=>n.notificationId==='d1-1').read,false);
  assert.equal(f.f.inbox.view().visible.find(n=>n.notificationId==='d1-5').read,false);
});
test('a hidden app reads nothing, and a read-only device never reads',async t=>{
  const hidden=await fixture(t,{role:'control',rows:[[1]]});
  Object.defineProperty(hidden.w.document,'visibilityState',{configurable:true,get:()=>'hidden'});
  await hidden.sync();await hidden.act(async()=>hidden.f.strip());
  await hidden.act(async()=>{await wait(1500)});await hidden.sync();
  assert.equal(hidden.f.acks.length,0);
  const readonly=await fixture(t,{role:'read',rows:[[1]]});
  await readonly.sync();await readonly.act(async()=>readonly.f.strip());
  await readonly.act(async()=>{await wait(1500)});await readonly.sync();
  assert.equal(readonly.f.acks.length,0);
  assert.equal(readonly.q('[data-testid="chat-inbox-dismiss"]').length,0);
});
