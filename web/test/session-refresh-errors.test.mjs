import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';
import { memoryIndexedDb } from './support/memory-indexeddb.mjs';
import { pluginHostStub } from './support/plugin-host-stub.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
// Actual UI and controller, with only transport/platform boundaries isolated.
// Node's test runner treats escaped promise rejections as test failures.
const code = await bundleDomFixture(`
import {createElement as h, act, StrictMode, Fragment} from ${JSON.stringify(require.resolve('react'))};
import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
import {App} from ${JSON.stringify(resolve(root, 'web/src/app/App.tsx'))};
import {ChatScreen} from ${JSON.stringify(resolve(root, 'web/src/app/ChatScreen.tsx'))};
import {Notices} from ${JSON.stringify(resolve(root, 'web/src/app/Notices.tsx'))};
import {createOmpStore} from ${JSON.stringify(resolve(root, 'web/src/runtime/omp-store.ts'))};
import {OmpSessionController} from ${JSON.stringify(resolve(root, 'web/src/runtime/omp-session-controller.ts'))};
import {DaemonRequests} from ${JSON.stringify(resolve(root, 'web/src/runtime/daemon-requests.ts'))};
import {ListingSocket} from ${JSON.stringify(resolve(root, 'web/src/runtime/listing-socket.ts'))};
import {reduceExtensionUiRequest} from ${JSON.stringify(resolve(root, 'web/src/runtime/extension-dialogs.ts'))};
import {openSwitcher} from ${JSON.stringify(resolve(root, 'web/src/app/nav/panels.ts'))};
const requests=[], answers=[], nativeAnswers=[], controllers=[];
const originalGetStore=OmpSessionController.prototype.getStore;
OmpSessionController.prototype.getStore=function(){if(!controllers.includes(this))controllers.push(this);return originalGetStore.call(this)};
DaemonRequests.prototype.fetchAuthed=function(url,init){
 if(url==='/api/panes/answer')return new Promise(resolve=>nativeAnswers.push({body:JSON.parse(init.body),resolve}));
 if(!url.startsWith('/api/sessions?'))throw Error('Unexpected controller request '+url);
 return new Promise((resolve,reject)=>requests.push({url,init,resolve,reject}));
};
// No socket, model, live daemon or native notification is opened by this fixture.
ListingSocket.prototype.connectSessionsSocket=function(){};
OmpSessionController.prototype.loadCommands=async()=>[];
OmpSessionController.prototype.prewarm=async()=>{};
OmpSessionController.prototype.openSession=async function(path){this.chat.path=path;this.store.setState({sessionPath:path,connection:'open'})};
window.fixture={act,requests,answers,nativeAnswers,controllers,openSwitcher,mount({chat=false,strict=false,formOwner}={}){
 const r=createRoot(document.getElementById('root'));
 let controller;
 if(chat){const store=createOmpStore();controller=new OmpSessionController(store,'synthetic-token');
 const path='/synthetic/a', bridge=formOwner==='bridge';
 if(formOwner)store.getState().setSessionScope(controller.listing.sessionsListingScope.key);
 const pendingAsk=formOwner?{id:'q1',total:1,index:0,question:'Which environment?',form:true}:{id:'q1',total:1,index:0,question:'Choose a direction?',options:['First','Second']};
 const args=formOwner?{html:'<form><fieldset><legend>Which environment?</legend><label><input type="radio" name="env" checked> Staging</label></fieldset></form>'}:{questions:[{question:pendingAsk.question,options:[{label:'First'},{label:'Second'}]}]};
 store.setState({sessionPath:path,connection:'open',sessionsUpdatedAt:Date.now(),sessions:[{path,title:'Synthetic A',status:'waiting',pendingAsk,...(bridge?{bridge:true}:{})}],
 messages:[{id:'ask-message',sourceEntryId:'ask-message',role:'assistant',text:'',parts:[{kind:'tool',callId:'q1',name:'ask',state:'running',args}]}]});
 if(bridge){
   void controller.openSession(path);
   store.getState().setExtensionDialogs(state=>reduceExtensionUiRequest(state,{id:'native-q1',method:'ask',questions:[{id:'q0',question:'Which environment?',options:['Staging'],form:{required:true,allowCustom:false,initialOptions:[0]}}]},Date.now()));
   window.fixture.cancelNative=()=>store.getState().setExtensionDialogs(state=>reduceExtensionUiRequest(state,{method:'cancel',targetId:'native-q1'},Date.now()));
 }
 window.fixture.rows=store.getState().sessions;
 // What the daemon says of the chat's question: a form in a terminal it is not linked to, or an open dialog.
 const question=(options,extra)=>({id:'q0',question:pendingAsk.question,multi:false,options:options.map(label=>({label})),...extra});
 window.fixture.asks=formOwner==='file'
  ?{session:path,requests:[],asked:{questions:[question(['Staging'],{before:[{type:'text',spans:[{text:'Staging is safe.'}]}]})]}}
  :{session:path,requests:[{id:'d1',method:'ask',questions:[question(['First','Second'])]}],asked:null};
 // As App does for every screen.
 controller.startSessionsPolling();void controller.loadSessions().catch(()=>undefined);}
 // App mounts <Notices/> beside the chat; the chat's error portals into it.
 const child=chat?h(Fragment,null,h(Notices),h(ChatScreen,{controller,onBack(){}})):h(App);
 r.render(strict?h(StrictMode,null,child):child);
 return {unmount(){r.unmount();controller?.dispose()}};
}};
`, [pluginHostStub, {
  name: 'session-refresh-platform-boundaries',
  transform(code, id) {
    if (id.endsWith('/server-version.ts') || id.endsWith('/service-worker.ts')) return code.replaceAll('import.meta', JSON.stringify({env:{VITE_PROTOCOL_VERSION:1,VITE_RELEASE_ID:'unit'}}));
  },
  resolveId(id, importer) {
    if (importer?.endsWith('/QuickReplies.tsx') && id === '@/runtime/rpc-client'
      || importer?.endsWith('/AnswerSheet.tsx') && id === '../../runtime/rpc-client') return '\0answer-service';
    return null;
  },
  load(id) {
    if (id === '\0answer-service') return `
      const answer=(...args)=>new Promise((resolve,reject)=>window.fixture.answers.push({args,resolve,reject}));
      export const answerPane=answer;
      export class DaemonApi{openAsks(){return Promise.resolve(window.fixture.asks)} answerDialog(...args){return answer(...args)}}`;
  },
}]);

async function fixture(t, options = {}) {
  const dom = createDomFixture(code, { standstill: true }), w = dom.window, f = w.fixture;
  // The new-chat home (the screen under the page) keeps drafts in IndexedDB.
  const memory = memoryIndexedDb();
  Object.assign(w, {Headers, Response, Request, TextEncoder, TextDecoder, indexedDB: memory.indexedDB, IDBKeyRange: {bound: (lower, upper, lowerOpen = false, upperOpen = false) => ({lower, upper, lowerOpen, upperOpen})}});
  w.Element.prototype.getAnimations = () => [];
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.HTMLElement.prototype.scrollTo = () => {};
  w.localStorage.setItem('omp-remote-token', 'synthetic-token');
  w.fetch = async url => {
    // The search field also searches messages (/api/search) once a query has two letters;
    // home reads the folder list, model catalogue and usage for its project pill and model chip.
    assert.match(String(url), /^\/api\/(awaiting|agents\?|search\?|browse|rpc|model-usage|version)/);
    return new Response(JSON.stringify({sessions:[], agents:[], hits:[], ok:true, path:'/', parent:null, dirs:[], data:{models:[]}, usage:[]}), {headers:{'Content-Type':'application/json'}});
  };
  // Own the polling clock so slow CI cannot add unrelated timed requests.
  const pollTimers=new Map();let timerId=-1;
  const setTimeout=w.setTimeout.bind(w),clearTimeout=w.clearTimeout.bind(w);
  w.setTimeout=(callback,delay,...args)=>{
    if(delay===3000){const id=timerId--;pollTimers.set(id,()=>callback(...args));return id;}
    return setTimeout(callback,delay,...args);
  };
  w.clearTimeout=id=>{if(!pollTimers.delete(id))clearTimeout(id);};
  const poll=()=>{const next=pollTimers.entries().next().value;assert.ok(next,'controller polling remains scheduled');pollTimers.delete(next[0]);next[1]();};
  let mounted, unmounted = false;
  await f.act(async () => { mounted = f.mount(options); });
  const act = async fn => {
    await f.act(async () => { await fn?.(); });
    await f.act(() => dom.clock.pass(20));
  };
  const unmount = async () => { if (!unmounted) {unmounted = true; await act(() => mounted.unmount());} };
  t.after(async () => {
    try { await unmount(); assert.deepEqual(dom.blocked, []); }
    finally { dom.close(); }
  });
  const reply = async (i, status=503, body={error:'Synthetic session listing unavailable'}) => act(() => {
    assert.ok(f.requests[i], 'request '+i);
    f.requests[i].resolve(new Response(JSON.stringify(body), {status,headers:{'Content-Type':'application/json'}}));
  });
  // Retry is found by its visible label (its accessible name), not by markup.
  const get = selector => selector === RETRY
    ? [...w.document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Retry') ?? null
    : w.document.querySelector(selector);
  const click = selector => act(() => {const el=get(selector);assert.ok(el, selector);el.click();});
  if (!options.chat) {
    // The app opens on home. Startup and the launch decision share one listing
    // request: answer it with one old chat (not fresh, so home stays) so the
    // page has a search field, then open the All chats page. Its own request is
    // request 0 from here on.
    await reply(0, 200, {sessions:[], nextCursor:null});
    f.requests.splice(0);
    await act(() => f.openSwitcher());
  }
  return {w,f,clock:dom.clock,get,act,click,reply,unmount,poll,controller:()=>f.controllers.at(-1),text:()=>w.document.body.textContent};
}

const RETRY = 'retry-button';
for (const strict of [false,true]) test(`actual App drawer initial failure keeps visible Retry without escaped rejection (StrictMode=${strict})`, async t => {
  const f=await fixture(t,{strict});
  assert.equal(f.f.requests.length,1,'the drawer issues one listing request');
  await f.reply(0);
  assert.match(f.get('[data-testid="switcher-error"]').textContent,/Synthetic session listing unavailable/);
  assert.ok(f.get(RETRY));
  assert.equal(f.f.requests.length,1,'handling failure does not issue a retry');
  await f.click(RETRY);
  const retryIdx=f.f.requests.findLastIndex(r=>r.url.includes('limit=12')&&!r.init?.signal?.aborted);
  await f.reply(retryIdx,503,{error:'Retry also unavailable'});
  assert.match(f.get('[data-testid="switcher-error"]').textContent,/Retry also unavailable/);
  await f.click(RETRY);
  const okIdx=f.f.requests.findLastIndex(r=>r.url.includes('limit=12')&&!r.init?.signal?.aborted);
  await f.reply(okIdx,200,{sessions:[{path:'/synthetic/recovered',title:'Recovered session'}],nextCursor:null});
  assert.match(f.text(),/Recovered session/);
  assert.equal(f.get('[data-testid="switcher-error"]') === null, true);
});

for (const mode of ['navigation', 'unmount', 'newer-query']) test(`pending failed Retry after ${mode} cannot overwrite a newer view`, async t => {
  const f=await fixture(t);await f.reply(0);await f.click(RETRY);
  const retryIdx=f.f.requests.findLastIndex(r=>r.url.includes('limit=12')&&!r.init?.signal?.aborted);
  const c=f.controller();
  if(mode==='unmount')await f.unmount();
  else if(mode==='navigation')await f.act(()=>{
    f.w.history.replaceState({},'', '#s='+encodeURIComponent('/synthetic/new-view'));
    f.w.dispatchEvent(new f.w.Event('hashchange'));
  });
  else {
    await f.click('[data-testid="switcher-search-toggle"]');
    await f.act(()=>{
      const input=f.get('[data-testid="session-search"]');assert.ok(input);
      Object.getOwnPropertyDescriptor(f.w.HTMLInputElement.prototype,'value').set.call(input,'newer');
      input.dispatchEvent(new f.w.Event('input',{bubbles:true}));
    });
    await f.act(()=>f.clock.pass(300));
    const searchIdx=f.f.requests.findLastIndex(r=>r.url.includes('q=newer'));
    assert.ok(searchIdx>=0);
    await f.reply(searchIdx,200,{sessions:[{path:'/synthetic/newer',title:'Newer search result'}],nextCursor:null});
  }
  for(let i=0;i<f.f.requests.length;i++){
    if(i===retryIdx)await f.reply(i,503,{error:'Obsolete retry failure'});
  }
  assert.equal(c.getStore().getState().error === null, true);
  assert.ok(!f.text().includes('Obsolete retry failure'));
  if(mode==='navigation')assert.equal(c.getStore().getState().sessionPath,'/synthetic/new-view');
  if(mode==='newer-query')assert.match(f.text(),/Newer search result/);
});

test('awaited controller callers still receive the original rejection',async t=>{
  const f=await fixture(t);await f.reply(0,200,{sessions:[],nextCursor:null});
  const idx=f.f.requests.length;
  let pending, rejected; await f.act(()=>{pending=f.controller().loadSessions(); rejected=assert.rejects(pending,/Direct caller unavailable/);});
  await f.reply(idx,503,{error:'Direct caller unavailable'});await rejected;
});

test('old startup failure cannot replace a newer search result',async t=>{
  const f=await fixture(t),c=f.controller();
  let current;await f.act(()=>{current=c.loadSessions({query:'newer'});});
  await f.reply(1,200,{sessions:[{path:'/synthetic/new',title:'Newer result'}],nextCursor:null});await current;
  // Remove the old UI owner as real navigation does, before its failure lands.
  await f.unmount();
  await f.reply(0);
  assert.equal(c.getStore().getState().sessions[0].title,'Newer result');
  assert.equal(c.getStore().getState().error === null, true);
  assert.equal(f.f.requests.length,2);
});

test('startup rejection after unmount has no stale UI write or retry',async t=>{
  const f=await fixture(t),c=f.controller();await f.unmount();await f.reply(0);
  assert.equal(c.getStore().getState().error === null, true);
  assert.equal(f.f.requests.length,1);
});

test('a linked desktop form has one waiting entry point and does not reopen from a stale listing after handoff',async t=>{
  const f=await fixture(t,{chat:true,formOwner:'bridge'});
  await f.reply(0,200,{sessions:f.f.rows,nextCursor:null});
  const dialog='[data-testid="extension-dialog"]', banner='[data-testid="question-banner"]';
  const fallback='[data-testid="answer-sheet"]';
  await f.click(dialog+' [data-testid="sheet-close"]');
  assert.equal(f.get(dialog)===null,true);
  assert.equal(f.get('[data-testid="extension-dialog-reopen"]')===null,true);
  assert.equal(f.get(fallback)===null,true);
  await f.click(banner);
  await f.click(dialog+' [data-testid="extension-dialog-submit"]');
  assert.equal(f.f.nativeAnswers.length,1);
  const [sent]=f.f.nativeAnswers;
  assert.deepEqual(JSON.parse(JSON.stringify(sent.body)),{sessionPath:'/synthetic/a',requestId:'native-q1',response:{answers:[{id:'q0',selectedOptions:['Staging']}]}});
  await f.act(()=>sent.resolve(new Response(JSON.stringify({ok:true,delivery:'handoff'}),{headers:{'Content-Type':'application/json'}})));
  await f.act(f.f.cancelNative);
  assert.equal(f.controller().getStore().getState().sessions[0].status,'waiting','the listing has not refreshed');
  for(const selector of [dialog,banner,fallback,'[data-testid="quick-reply-other"]'])assert.equal(f.get(selector)===null,true,selector);
  assert.equal(f.f.answers.length,0);
});

test('a file-only waiting form still opens, whole and read-only',async t=>{
  const f=await fixture(t,{chat:true,formOwner:'file'});
  await f.reply(0,200,{sessions:f.f.rows,nextCursor:null});
  assert.match(f.get('[data-testid="answer-on-computer"]').textContent,/answered there/);
  assert.match(f.get('[data-testid="ask-record"]').textContent,/Staging is safe\..*Which environment\?.*Staging/);
  assert.equal(f.get('[data-testid="extension-dialog"]')===null,true);
});

async function answered(t, sheet=false) {
  const f=await fixture(t,{chat:true});
  assert.equal(f.f.requests.length,1,'question polling kickoff');
  const rows=f.f.rows;
  await f.reply(0,200,{sessions:rows,nextCursor:null});
  if(sheet){await f.click('[data-testid="quick-reply-other"]');
    await f.click('[data-testid="extension-dialog-ask-option"]');
    await f.click('[data-testid="extension-dialog-submit"]');
  }else await f.click('[data-testid="quick-reply-option"]');
  assert.equal(f.f.answers.length,1);
  await f.act(()=>f.f.answers[0].resolve());
  assert.equal(f.f.requests.length,2,'one post-answer refresh');
  return f;
}

for(const sheet of [false,true])test(`${sheet?'AnswerSheet':'quick reply'} refresh rejection is consumed; polling still reports failures`,async t=>{
  const f=await answered(t,sheet);
  await f.reply(1);
  assert.equal(f.f.answers.length,1,'accepted answer never resent');
  assert.equal(f.controller().getStore().getState().error === null, true, 'observer does not fabricate a second error state');
  // Advance the actual controller-owned polling callback without wall-clock delay.
  await f.act(f.poll);
  assert.equal(f.f.requests.length,3);
  await f.reply(2,503,{error:'Background listing unavailable'});
  assert.match(f.get('[data-testid="chat-error"]').textContent,/Background listing unavailable/);
  await f.act(f.poll);
  await f.reply(3,200,{sessions:f.controller().getStore().getState().sessions,nextCursor:null});
  assert.equal(f.get('[data-testid="chat-error"]') === null, true);
});

for(const mode of ['navigation','unmount'])for(const sheet of [false,true])test(`${sheet?'sheet':'quick reply'} late refresh rejection after ${mode} adds no stale error`,async t=>{
  const f=await answered(t,sheet),c=f.controller();
  if(mode==='unmount')await f.unmount();else await f.act(()=>c.getStore().setState({sessionPath:'/synthetic/b',sessions:[],messages:[],error:null}));
  await f.reply(1);
  assert.equal(c.getStore().getState().error === null, true);
  assert.equal(f.f.answers.length,1);assert.equal(f.f.requests.length,2);
});
