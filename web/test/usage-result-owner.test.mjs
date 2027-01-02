import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
const code = await bundleDomFixture(`
import {createElement as h, act} from ${JSON.stringify(require.resolve('react'))};
import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
import {ChatScreen} from ${JSON.stringify(resolve(root, 'web/src/app/ChatScreen.tsx'))};
import {GlobalPalette} from ${JSON.stringify(resolve(root, 'web/src/app/commands/GlobalPalette.tsx'))};
import {createOmpStore} from ${JSON.stringify(resolve(root, 'web/src/runtime/omp-store.ts'))};
import {DaemonApi} from ${JSON.stringify(resolve(root, 'web/src/runtime/rpc-client.ts'))};
const store = createOmpStore();
store.setState({sessionPath:'/synthetic/usage', connection:'open'});
const calls = [], stats = [];
let owned = false, counting;
DaemonApi.prototype.rpc = async (...args) => {stats.push(args); if (args[1] === "get_session_stats") await counting; if (owned && args[1] === "get_session_stats") throw Object.assign(new Error("Synthetic ownership"),{code:"session_owned_by_terminal"}); return {totalTokens:123};};
DaemonApi.prototype.runCommand = (...args) => new Promise((resolve,reject) => calls.push({args,resolve,reject}));
DaemonApi.prototype.planLimits = () => new Promise((resolve,reject) => calls.push({args:['plan limits'],resolve,reject}));
// The track strip reads the working tree; this chat is not in a repository.
DaemonApi.prototype.getChangesSummary = async () => ({cwd:'/synthetic',repoRoot:null,branch:null,notRepo:true,files:[],totals:{files:0,additions:0,deletions:0},truncated:false});
// The header looks for dev servers half a second after a chat opens, and a slow machine gets that far.
DaemonApi.prototype.previewServers = async () => [];
// ChatScreen fetches its own listing row when the controller's list lacks it.
const emptyInbox={phase:'ready',daemonId:null,items:[],pending:new Map(),canMutate:false};
const controller = {noteUserActivity(){},notificationInbox:{subscribe:()=>()=>{},getSnapshot:()=>emptyInbox,view:()=>({visible:[],unread:0}),start(){},stop(){},invalidate(){},noteTap(){}},getReceiptScope:()=>"", getStore:()=>store, loadCommands:async()=>[{name:'usage',source:'builtin'},{name:'context',source:'builtin'}],
setAtBottom(){},setViewportMetrics(){}, loadSessions:async()=>{}, peekSessionState:async()=>({}), prewarm(){}};
// The palette is App's (it runs the chat's commands through the slash source).
window.fixture = {act,calls,stats,store,setOwned:()=>{owned=true},setCounting:(until)=>{counting=until},mount(){const r=createRoot(document.getElementById('root'));r.render(h('div',null,h(ChatScreen,{controller,onBack(){}}),h(GlobalPalette,{store,inChat:true,onOpenSession(){}})));return r;}};
`, [{name:'test-import-meta',options(options){return {...options,transform:{...options.transform,define:{...options.transform?.define,'import.meta':'{}'}}}}}]);

async function fixture(t) {
  const dom = createDomFixture(code), w = dom.window, {act,calls,stats} = w.fixture;
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.Element.prototype.getAnimations = () => [];
  let mounted;
  await act(async () => {mounted=w.fixture.mount()});
  stats.length = 0;
  t.after(async () => {try {await act(async()=>mounted.unmount());assert.deepEqual(dom.blocked,[])} finally {dom.close()}});
  const click = selector => act(async()=>{const el=w.document.querySelector(selector);assert.ok(el, selector);el.click()});
  const text = () => w.document.body.textContent;
  return {w,act,calls,stats,text,click,
    async open(name="usage"){
      await click('button[aria-label="More actions"]');
      await click('[data-testid="composer-commands"]');
      await act(async()=>{const row=[...w.document.querySelectorAll('[data-testid="command-row"]')].find(e=>e.querySelector('[data-testid="command-name"]')?.textContent.replace(/^\//,'').toLowerCase()===name);assert.equal(!!row,true);row.click()});
    },
    // The palette can still be in its exit transition; close the sheet that is open.
    close:()=>click('[role="dialog"][data-open] button[aria-label="Close"]'),
    finish:(i,output)=>act(async()=>calls[i].resolve({output,agentInvoked:false})),
    // A plan whose one note is `text`, so a test can tell whose answer is on screen.
    limits:(i,text,limits=[])=>act(async()=>calls[i].resolve([{provider:'synthetic-provider',notes:[text],limits}])),
    fail:(i,message)=>act(async()=>calls[i].reject(new Error(message))),
  };
}

test('the header gauge still shows the active context when stats only report totals',async t=>{
  const f=await fixture(t);
  await f.act(async()=>f.w.fixture.store.setState({sessionModel:{ctxPercent:34,contextWindow:200000}}));
  await f.click('header [data-testid="composer-context"]');
  const meter=f.w.document.querySelector('[data-testid="usage-context"]');
  assert.equal(meter?.getAttribute('aria-label'),'Context 34% used');
  assert.match(meter.textContent,/68K of 200K/);
  await f.limits(0,'');
});

test('Usage opens at the tap with what the phone knows, and the counts fill in when the agent has started',async t=>{
  const f=await fixture(t);let started;f.w.fixture.setCounting(new Promise((resolve,reject)=>{started={resolve,reject}}));
  await f.act(async()=>f.w.fixture.store.setState({sessionModel:{ctxPercent:34,contextWindow:200000}}));
  await f.click('header [data-testid="composer-context"]');
  const q=id=>f.w.document.querySelector(`[data-testid="${id}"]`);
  assert.equal(q('usage-context')?.getAttribute('aria-label'),'Context 34% used');assert.ok(q('usage-details-loading'));
  await f.limits(0,'Plan note');assert.ok(f.text().includes('Plan note'),'the limits do not wait for the counts');
  await f.act(async()=>started.resolve());
  assert.ok(!q('usage-details-loading'));assert.ok(f.text().includes('Plan note'),'the counts leave the limits alone');
});
test('counts that cannot be had say so and leave the rest of Usage',async t=>{
  const f=await fixture(t);let started;f.w.fixture.setCounting(new Promise((resolve,reject)=>{started={resolve,reject}}));
  await f.open();await f.limits(0,'Plan note');await f.act(async()=>started.reject(new Error('Synthetic refusal')));
  assert.ok(f.w.document.querySelector('[data-testid="usage-details-error"]'));assert.ok(f.text().includes('Plan note'));
});

test('old provider limits cannot replace a reopened Usage result',async t=>{
  const f=await fixture(t);await f.open();assert.equal(f.calls.length,1);
  await f.close();await f.open();assert.equal(f.calls.length,2);
  await f.limits(1,'Fresh provider limits');assert.ok(f.text().includes('Fresh provider limits'));
  await f.limits(0,'Old provider limits');assert.ok(f.text().includes('Fresh provider limits'));assert.ok(!f.text().includes('Old provider limits'));
});
test('old provider error cannot replace a reopened Usage result',async t=>{
  const f=await fixture(t);await f.open();await f.close();await f.open();
  await f.limits(1,'Fresh provider limits');await f.fail(0,'Old provider failure');
  assert.ok(f.text().includes('Fresh provider limits'));assert.ok(!f.text().includes('Old provider failure'));
});

test('an older completion leaves the new visit loading until its own result arrives',async t=>{
  const f=await fixture(t);await f.open();await f.close();await f.open();
  await f.limits(0,'Old provider limits');assert.ok(f.text().includes('Checking provider limits'));
  assert.ok(!f.text().includes('Old provider limits'));
  await f.fail(1,'Current provider failure');assert.ok(f.text().includes('Current provider failure'));
  assert.ok(!f.text().includes('Checking provider limits'));assert.equal(f.calls.length,2);
});
test('the limits draw as meters and are asked for once',async t=>{
  const f=await fixture(t);await f.open();
  assert.ok(f.text().includes('Checking provider limits'));
  await f.limits(0,'',[{label:'Five hour',percent:24,endsAt:Date.now()+7_230_000,expires:false,notes:[]}]);
  const bar=f.w.document.querySelector('[data-testid="usage-limit"]');assert.equal(bar?.getAttribute('aria-label'),'Synthetic Provider Five hour: 24% used');
  assert.equal(bar?.getAttribute('aria-valuenow'),'24');assert.ok(f.text().includes('Resets in 2h'));
  assert.deepEqual(Array.from(f.calls[0].args),['plan limits']);
  assert.equal(f.stats.length,1);assert.equal(f.stats[0][1],'get_session_stats');assert.equal(f.calls.length,1);
});
test('a dismissed Usage sheet stays closed after the provider request completes',async t=>{
  const f=await fixture(t);await f.open();await f.close();await f.limits(0,'Dismissed limits');
  assert.ok(!f.text().includes('Dismissed limits'));
  // Exit-animation DOM can remain after dismissal; a late result must not reopen it.
  assert.equal(f.w.document.querySelector('[role="dialog"][data-open]') === null, true);
});
test('a different command result cannot receive old Usage limits',async t=>{
  const f=await fixture(t);await f.open();await f.close();await f.open('context');
  // /context prints omp's own breakdown (calls[1]); the old limits must not land on it.
  assert.equal(f.calls.length,2);assert.deepEqual(Array.from(f.calls[1].args),['/synthetic/usage','/context']);
  await f.limits(0,'Old usage limits');assert.ok(!f.text().includes('Old usage limits'));
  await f.finish(1,'Context window: 200000 tokens (7% used)\n  Messages         [░░░░] 1%  1473 tokens\n  Free             [███░] 78%  156174 tokens');
  assert.ok(f.text().includes('Context'));assert.ok(f.text().includes('156,174'));assert.ok(!f.text().includes('Old usage limits'));
  assert.equal(f.w.document.querySelector('[aria-label="Context usage 7 percent"]')?.getAttribute('aria-valuenow'),'7');
});

test('derived Usage fallback has the same request ownership after reopen',async t=>{
  const f=await fixture(t);f.w.fixture.setOwned();await f.open();await f.close();await f.open();
  await f.limits(1,'Fresh derived limits');await f.fail(0,'Old derived failure');
  assert.ok(f.text().includes('Fresh derived limits'));assert.ok(!f.text().includes('Old derived failure'));
  assert.equal(f.calls.length,2);
});
