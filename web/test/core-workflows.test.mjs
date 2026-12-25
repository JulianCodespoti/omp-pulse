import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
const src = path => JSON.stringify(resolve(root, 'web/src', path));
const code = await bundleDomFixture(`
import {createElement as h,Fragment,act} from ${JSON.stringify(require.resolve('react'))};
import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
import {ChatScreen} from ${src('app/ChatScreen.tsx')};
import {GlobalPalette} from ${src('app/commands/GlobalPalette.tsx')};
import {closePalette} from ${src('app/commands/palette.ts')};
import {QueuedMessage} from ${src('app/parts/QueuedMessage.tsx')};
import {createOmpStore,selectBackgroundWork} from ${src('runtime/omp-store.ts')};
import {OmpSessionController} from ${src('runtime/omp-session-controller.ts')};
import {tellChat} from ${JSON.stringify(resolve(root, 'web/test/support/transcript.mjs'))};
import {DaemonApi} from ${src('runtime/rpc-client.ts')};
import {setPanelsSession} from ${src('app/nav/panels.ts')};
import {seedDraft,readDraft,flushAllDraftWrites} from ${src('app/composer/use-draft.ts')};
const runCalls=[];
DaemonApi.prototype.rpc=async(sessionPath,command,params)=>{
 if(command==='resume'||command==='abort_and_deliver_queue'||command==='fork'){
  runCalls.push({sessionPath,command,params});
  if(command==='abort_and_deliver_queue')return {aborted:true};
  if(command==='fork')return {cancelled:false,sessionPath:'/synthetic/forked'};
 }
 return {};
};
DaemonApi.prototype.getPromptConfig=async()=>({magicKeywords:[]});
DaemonApi.prototype.getChangesSummary=async()=>({notRepo:true,files:[],totals:{files:0,additions:0,deletions:0}});
DaemonApi.prototype.getDesktopAgentRoster=async()=>{if(window.desktopRoster)return window.desktopRoster;const e=new Error('No desktop host');e.code='host_unavailable';throw e;};
DaemonApi.prototype.getDesktopAgentFollowUp=async()=>({available:true});
DaemonApi.prototype.sendDesktopAgentFollowUp=async(path,target,text)=>{window.delivered.push({path,...target,text});return {delivery:'handoff'}};
DaemonApi.prototype.getSubagents=async()=>({subagents:window.agentRoster ?? []});
const path='/synthetic/core-workflow',store=createOmpStore();
const controller=new OmpSessionController(store,'synthetic-token');
controller.chat.path=path;
controller.sends.getReceiptScope=()=>'';
controller.loadCommands=async()=>[{name:'usage',source:'builtin',description:'Usage'}];
controller.listing.loadSessions=async()=>{};
controller.startSessionsPolling=()=>{};
controller.stopSessionsPolling=()=>{};
controller.prewarm=()=>{};
store.getState().beginSession(path);store.setState({connection:'open',isOpening:false});
setPanelsSession(path);
window.fixture={grown:tellChat(store).grown,act,path,store,controller,selectBackgroundWork,seedDraft,readDraft,flushAllDraftWrites,closePalette,
 runCalls,setOwnerState(state){controller.peekSessionState=async()=>state;},
 mount(){const r=createRoot(document.getElementById('root'));r.render(h(Fragment,null,h(ChatScreen,{controller,onBack(){}}),h(GlobalPalette,{store,inChat:true,onOpenSession(){}})));return r;},
 status(props){const r=createRoot(document.getElementById('root'));const render=p=>r.render(h(QueuedMessage,p));render(props);return{render,unmount:()=>r.unmount()};}};
`);
async function fixture(t, { draft = '', status } = {}) {
 const dom = createDomFixture(code), w = dom.window, f = w.fixture;
 // The controller asks the link once at boot (runtime/link-state.ts); answer it so the probe is not a blocked network call.
 Object.assign(w, { Headers, Response, Request, TextEncoder, TextDecoder, fetch: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }) });
 w.Element.prototype.getAnimations = () => []; w.HTMLElement.prototype.scrollIntoView = () => { };
 if (draft) f.seedDraft(f.path, draft);
 let mounted; await f.act(async () => { mounted = status ? f.status(status) : f.mount() });
 t.after(async () => { try { await f.act(async () => mounted.unmount()); f.controller.dispose(); assert.deepEqual(dom.blocked, []) } finally { dom.close() } });
 return {
  w, f, mounted, act: f.act,
  saved: entries => f.controller.frames.handleFrame(f.grown(entries), f.controller.chat.generation, f.path), q: id => w.document.querySelector('[data-testid="' + id + '"]'),
  click: el => f.act(async () => { assert.equal(!!el, true); el.click() })
 };
}

test('browsing and dismissing Commands preserves the editor and persisted draft', async t => {
 const c = await fixture(t, { draft: 'Keep my unfinished explanation' });
 const input = () => c.w.document.querySelector('[data-testid="composer-input"]');
 await c.click(c.q('composer-plus-btn'));
 await c.click(c.q('composer-commands'));
 assert.equal(input().value, 'Keep my unfinished explanation');
 assert.equal(c.w.document.querySelector('[role="dialog"]') !== null, true);
 await c.act(async () => c.f.closePalette());
 await c.act(async () => c.f.flushAllDraftWrites());
 assert.equal(input().value, 'Keep my unfinished explanation');
 assert.equal(c.f.readDraft(c.f.path), 'Keep my unfinished explanation');
});

const authority = (revision, backgroundWork) => ({ daemonInstanceId: 'core-test', revision, bindingEpoch: 1, owner: { kind: 'child' }, turn: 'idle', confidence: 'confirmed', connection: 'connected', observedAt: Date.now(), activity: null, capabilities: { send: true, read: true }, ...(backgroundWork === undefined ? {} : { backgroundWork }) });
test('background work stays separate from turn activity and unknown connectivity', async t => {
 const c = await fixture(t, { draft: 'I can still send' });
 const update = record => c.act(async () => c.f.store.getState().reconcileSessionState(c.f.path, { sessionState: record }, record.revision));
 await update(authority(1, true));
 assert.equal(c.q('background-work')?.dataset.state, 'pending');
 assert.equal(c.f.store.getState().agentWorking, false);
 assert.equal(c.q('composer-send-btn').disabled, false);
 await c.act(async () => c.f.store.setState({ connection: 'reconnecting' }));
 assert.equal(c.q('background-work')?.dataset.state, 'unconfirmed');
 await c.act(async () => c.f.store.setState({ connection: 'open' }));
 await update(authority(2, false));
 assert.equal(c.q('background-work') === null, true);
 await update(authority(1, true));
 assert.equal(c.q('background-work') === null, true);
 await update(authority(3, undefined));
 assert.equal(c.f.selectBackgroundWork(c.f.store.getState()), null);
});

test('agents keep the chat indicator running without taking Send or giving the parent a Stop', async t => {
 const c = await fixture(t, { draft: 'The parent can take this prompt' });
 const update = record => c.act(async () => c.f.store.getState().reconcileSessionState(c.f.path, { sessionState: record }, record.revision));
 await update({ ...authority(1, true), capabilities: { send: true, stop: true }, activeAgents: 2 });
 assert.equal(c.q('active-agents')?.textContent.trim(), '2 agents running');
 assert.equal(c.q('background-work') === null, true, 'the same work is not announced twice');
 assert.equal(c.q('composer-send-btn').disabled, false);
 assert.equal(c.q('composer-stop-btn') === null, true);
 assert.equal(c.f.store.getState().agentWorking, false);
 await update(authority(2, false));
 assert.equal(c.q('active-agents') === null, true);
 assert.equal(c.q('composer-send-btn').disabled, false);
});

async function targetWorker(t) {
 const c = await fixture(t, { draft: 'Parent draft' });
 const worker = { kind: 'sub', id: 'worker', displayName: 'Worker', createdAt: 7, status: 'running', hasSessionFile: true };
 c.w.delivered = [];
 c.w.desktopRoster = { ok: true, agents: [worker], connectionId: 'desktop-1' };
 await c.act(async () => {
  c.f.store.getState().reconcileSessionState(c.f.path, { sessionState: { ...authority(1, true), owner: { kind: 'bridge' }, activeAgents: 1 } }, 1);
  c.f.store.setState({ liveAgents: [worker] });
 });
 await c.click(c.q('composer-agent-target'));
 const field = c.q('composer-input');
 assert.equal(field.value, '');
 await c.act(async () => {
  Object.getOwnPropertyDescriptor(c.w.HTMLTextAreaElement.prototype, 'value').set.call(field, 'Review this file');
  field.dispatchEvent(new c.w.Event('input', { bubbles: true }));
 });
 return c;
}

test('a targeted message addresses the actual bridge and worker, not a draft key or the parent', async t => {
 const c = await targetWorker(t);
 await c.click(c.q('composer-send-btn'));
 assert.deepEqual(JSON.parse(JSON.stringify(c.w.delivered)), [{ path: c.f.path, agentId: 'worker', expectedCreatedAt: 7, expectedConnectionId: 'desktop-1', daemonInstanceId: 'core-test', bindingEpoch: 1, text: 'Review this file' }]);
 await c.click(c.q('composer-agent-target'));
 assert.equal(c.q('composer-input').value, 'Parent draft');
});

test('a reused worker id cannot receive the old draft, even on the same tap as the roster change', async t => {
 const c = await targetWorker(t);
 const button = c.q('composer-send-btn');
 await c.act(async () => {
  c.f.store.setState({ liveAgents: [{ ...c.w.desktopRoster.agents[0], createdAt: 8 }] });
  button.click();
 });
 assert.equal(c.w.delivered.length, 0);
 await c.click(c.q('composer-agent-target'));
 assert.equal(c.q('composer-input').value, 'Parent draft');
});

test('dismissing another chat’s question exposes the next one and never hides a replacement', async t => {
 const c = await fixture(t);
 const ask = (name, id) => ({ path: '/' + name, title: name, status: 'waiting', pendingAsk: { id, question: 'Continue?' } });
 const update = id => c.act(async () => c.f.store.getState().setSessions([ask('One', id), ask('Two', 'second')]));
 await update('first');
 const pill = () => c.q('elsewhere-needs-you-pill');
 assert.match(pill().textContent, /One/);
 await c.click(pill().querySelector('[aria-label="Dismiss"]'));
 assert.match(pill().textContent, /Two/);
 await update('new');
 assert.match(pill().textContent, /One/);
});

test('the chat and Agents list use the live count instead of four pending transcript spawns', async t => {
 const c = await fixture(t), now = Date.now();
 const ids = ['A', 'B', 'C', 'D'];
 const update = (revision, activeAgents) => c.act(async () => {
  c.f.store.getState().reconcileSessionState(c.f.path, { sessionState: { ...authority(revision, false), turn: 'running', activeAgents } }, revision);
 });
 await c.act(async () => c.f.store.setState({
  messages: [{
   id: 'spawn', role: 'assistant', text: '', createdAt: new Date(now), parts: [{
    kind: 'tool', name: 'task', callId: 'task', state: 'ok', endedAt: now,
    args: { tasks: ids.map(name => ({ name })) }, agents: ids.map(id => ({ id, status: 'pending' })),
   }],
  }]
 }));
 assert.equal(c.q('active-agents')?.textContent.trim(), '4 agents running', 'the transcript is useful before a live count arrives');
 c.w.agentRoster = ids.map((id, index) => ({ id, name: id, status: index < 2 ? 'running' : 'completed' }));
 await update(1, 2);
 assert.equal(c.q('active-agents')?.textContent.trim(), '2 agents running');
 assert.equal(c.q('tab-badge-agents')?.textContent, '2');
 await c.click(c.q('active-agents'));
 assert.match(c.q('agents-summary')?.textContent ?? '', /^2 running/);
 assert.equal(c.w.document.querySelectorAll('[data-ring="live"][data-rpc-agent]').length, 2);
 c.w.agentRoster = [];
 await update(2);
 assert.equal(c.q('active-agents') === null, true, 'a child omits activeAgents for zero, not for unknown');
 assert.equal(c.q('tab-badge-agents') === null, true);
 await c.click(c.q('workspace-close'));
 await c.click(c.q('session-actions'));
 await c.click(c.q('open-workspace'));
 assert.doesNotMatch(c.q('agents-summary')?.textContent ?? '', /running/, 'historical spawns do not become live when the roster is empty');
});

const message = (id, parentId, timestamp, text) => ({ id, parentId, timestamp, type: 'message', message: { role: 'user', content: [{ type: 'text', text }] } });

test('run actions follow the live owner, turn and queued input', async t => {
 const c = await fixture(t);
 const openActions = () => c.q('composer-plus-sheet') ? Promise.resolve() : c.click(c.q('composer-plus-btn'));
 const ownedTurn = (revision, turn, reply, owner = { kind: 'child' }) => c.act(async () => {
  c.f.setOwnerState(reply);
  c.f.store.getState().reconcileSessionState(c.f.path, {
   sessionState: {
    ...authority(revision), bindingEpoch: revision, owner, turn, capabilities: { send: true, stop: true, queue: true },
   }
  }, revision);
 });

 await c.act(async () => c.saved([message('first', null, 1000, 'A real prompt')]));
 await ownedTurn(1, 'idle', { thinkingLevels: ['auto'], messageCount: 1 });
 await openActions();
 assert.equal(c.q('composer-deliver-queue') === null, true);
 assert.equal(c.q('composer-stop-and-fork') === null, true);
 assert.equal(c.q('composer-continue')?.textContent, 'Continue');
 await c.click(c.q('composer-continue'));
 assert.equal(c.f.runCalls.at(-1)?.command, 'resume');

 await ownedTurn(2, 'running', { thinkingLevels: ['auto'], messageCount: 1 });
 await openActions();
 assert.equal(c.q('composer-continue') === null, true);
 assert.equal(c.q('composer-deliver-queue') === null, true);
 assert.ok(c.q('composer-stop-and-fork'));
 await c.act(async () => c.f.store.getState().setQueuedMessages({ steering: [], followUp: ['Queued input'], liveSteered: 0 }));
 await c.click(c.q('composer-deliver-queue'));
 assert.equal(c.f.runCalls.at(-1)?.command, 'abort_and_deliver_queue');
 assert.equal(c.f.runCalls.at(-1)?.sessionPath, c.f.path);

 await ownedTurn(3, 'running', { messageCount: 1 }); // omp 18: no run controls.
 await openActions();
 assert.equal(c.q('composer-deliver-queue') === null, true);
 await ownedTurn(4, 'idle', { thinkingLevels: [], messageCount: 0 });
 assert.equal(c.q('composer-continue') === null, true);
 await ownedTurn(5, 'running', { runControls: { resume: true, deliverQueue: true } }, { kind: 'bridge' });
 await c.act(async () => c.f.store.getState().setQueuedMessages({ steering: ['Queued on desktop'], followUp: [], liveSteered: 0 }));
 assert.ok(c.q('composer-deliver-queue'));
 assert.ok(c.q('composer-stop-and-fork'), 'a linked desktop bridge can stop and fork');
 await ownedTurn(6, 'running', { runControls: { resume: true, deliverQueue: true } }, { kind: 'foreign' });
 assert.equal(c.q('composer-stop-and-fork') === null, true, 'an unlinked foreign owner cannot stop and fork');
});

test('a busy managed conversation requires an explicit stop before fork', async t => {
 const c = await fixture(t);
 const opened = [];
 c.f.controller.openSession = async path => { opened.push(path); };
 await c.act(async () => c.f.store.getState().reconcileSessionState(c.f.path, {
  sessionState: {
   ...authority(1), turn: 'running', capabilities: { send: true, stop: true },
  }
 }, 1));
 await c.click(c.q('composer-plus-btn'));
 await c.click(c.q('composer-stop-and-fork'));
 assert.equal(c.f.runCalls.length, 0);
 assert.ok(c.q('stop-and-fork-confirm'));
 await c.click(c.q('stop-and-fork-confirm'));
 assert.equal(c.f.runCalls[0]?.params.stop, true);
 assert.deepEqual(opened, ['/synthetic/forked']);
});
test('a metadata-only clear boundary repaints and survives rebuilding history without deleting messages', async t => {
 const c = await fixture(t);
 const first = message('before', null, 1000, 'Saved older message');
 const boundary = { id: 'clear', parentId: 'before', type: 'reset_boundary', timestamp: 2000 };
 await c.act(async () => c.saved([first]));
 assert.equal(c.w.document.querySelectorAll('[data-testid="transcript-marker"]').length, 0);
 await c.act(async () => c.saved([boundary]));
 assert.equal(c.w.document.querySelectorAll('[data-testid="transcript-marker"]').length, 1);
 assert.deepEqual(Array.from(c.f.store.getState().messages, m => m.id), ['before']);
 await c.act(async () => c.saved([boundary]));
 assert.equal(c.w.document.querySelectorAll('[data-testid="transcript-marker"]').length, 1);
 await c.act(async () => c.saved([message('after', 'clear', 3000, 'New context message')]));
 const rows = [...c.w.document.querySelectorAll('[data-entry-id], [data-testid="transcript-marker"]')];
 assert.deepEqual(rows.map(r => r.dataset.entryId ?? r.dataset.testid), ['before', 'transcript-marker', 'after']);
 assert.deepEqual(Array.from(c.f.store.getState().messages, m => m.id), ['before', 'after']);
 const reopened = await fixture(t);
 await reopened.act(async () => reopened.saved([first, boundary, message('after', 'clear', 3000, 'New context message')]));
 assert.equal(reopened.w.document.querySelectorAll('[data-testid="transcript-marker"]').length, 1);
 assert.deepEqual(Array.from(reopened.f.store.getState().messages, m => m.id), ['before', 'after']);
});

test('removing an unconfirmed bubble requires consent and stale consent cannot target another message', async t => {
 let removed = 0, checked = 0;
 const entry = { id: 'uncertain', commandId: 'uncertain', state: 'uncertain', createdAt: 1, updatedAt: 2 };
 const c = await fixture(t, { status: { entry, onCancel: () => removed++, onRetry: () => checked++ } });
 await c.click(c.w.document.querySelector('[aria-label="Check"]'));
 assert.equal(checked, 1);
 await c.click(c.w.document.querySelector('[aria-label="Remove"]'));
 assert.equal(removed, 0);
 assert.equal(c.w.document.querySelector('[role="dialog"]') !== null, true);
 await c.act(async () => c.mounted.render({ entry: { ...entry, commandId: 'new', id: 'new', state: 'saved', updatedAt: 3 }, onCancel: () => removed += 10, onRetry: () => { } }));
 assert.equal(removed, 0);
 await c.act(async () => c.q('confirm-sheet-confirm')?.click());
 assert.equal(removed, 0);
});

test('pending abandoned-tail receipts defer to completed active metadata without repinning a later live choice', async t => {
 const c = await fixture(t), at = Date.now();
 const abandoned = { from: 'provider/old', to: 'provider/abandoned', role: 'default', reason: 'Abandoned fallback' };
 c.f.controller.http.request = async () => ({ data: { source: 'file', sessionModelPending: true, thinkingLevel: 'high', modelFallback: abandoned } });
 await c.act(async () => c.f.controller.owner.seedQueuedMessages(c.f.controller.chat.generation, c.f.path));
 const entries = [
  { id: 'abandoned-config', parentId: 'unloaded-parent', timestamp: at - 2, type: 'thinking_level_change', configured: 'high', thinkingLevel: 'high' },
  { id: 'abandoned-fallback', parentId: 'abandoned-config', timestamp: at - 1, type: 'custom', customType: 'omp-pulse-model-fallback', data: abandoned },
  message('recent', 'abandoned-fallback', at, 'Abandoned branch reply'),
  { id: 'late-usage', parentId: 'recent', timestamp: at + 1, type: 'model_usage', activeLeafId: 'active-outside-page' },
 ];
 await c.act(async () => c.f.controller.pages.takeTail({ entries, sessionModelPending: true, nextBefore: 123 }));
 assert.equal(c.f.store.getState().sessionModel?.thinkingLevel, undefined);
 assert.equal(c.f.store.getState().sessionModel?.effectiveThinkingLevel, undefined);
 assert.equal(c.f.store.getState().sessionModel?.modelFallback, undefined);
 await c.act(async () => c.f.controller.pages.takeTail({ entries, sessionModelPending: false, sessionModel: { configuredThinkingLevel: 'auto', thinkingLevel: 'high', thinkingAt: at - 10000, modelFallback: null }, nextBefore: 123 }));
 assert.equal(c.f.store.getState().sessionModel.thinkingLevel, 'auto');
 assert.equal(c.f.store.getState().sessionModel.effectiveThinkingLevel, 'high');
 assert.equal(c.f.store.getState().sessionModel.modelFallback, null);
 await c.act(async () => c.f.controller.events.handleEventFrame({ type: 'event', event: { type: 'config_update', thinkingLevel: 'low' } }, c.f.controller.chat.generation, c.f.path));
 assert.equal(c.f.store.getState().sessionModel.thinkingLevel, 'auto');
 assert.equal(c.f.store.getState().sessionModel.effectiveThinkingLevel, 'low');
 const liveFallback = { from: 'provider/current', to: 'provider/live', role: 'default', entryId: 'live-fallback', at: at + 10 };
 c.f.controller.http.request = async () => ({});
 await c.act(async () => {
  c.f.controller.events.handleEventFrame({ type: 'event', event: { type: 'thinking_level_changed', thinkingLevel: 'low' } }, c.f.controller.chat.generation, c.f.path);
  c.f.controller.events.handleEventFrame({ type: 'event', event: { type: 'retry_fallback_applied', ...liveFallback } }, c.f.controller.chat.generation, c.f.path);
 });
 await c.act(async () => c.f.controller.owner.adoptSessionConfiguration({ configuredThinkingLevel: 'auto', thinkingLevel: 'high', thinkingAt: at - 10000, modelFallback: null }));
 assert.equal(c.f.store.getState().sessionModel.thinkingLevel, 'low');
 assert.equal(c.f.store.getState().sessionModel.effectiveThinkingLevel, 'low');
 assert.equal(c.f.store.getState().sessionModel.modelFallback.entryId, 'live-fallback');
});

test('offline file-only Auto catches up to desktop High and fallback after the owner exits', async t => {
 const c = await fixture(t), at = Date.now();
 c.f.controller.http.request = async () => ({ data: { source: 'file', sessionModelPending: false, configuredThinkingLevel: 'auto', thinkingLevel: 'low', modelFallback: null } });
 await c.act(async () => c.f.controller.owner.seedQueuedMessages(c.f.controller.chat.generation, c.f.path));
 assert.equal(c.f.store.getState().sessionModel.thinkingLevel, 'auto');
 assert.equal(c.f.store.getState().sessionModel.modelFallback, null);
 const fallback = { from: 'provider/primary', to: 'provider/recovery', role: 'default', reason: 'Desktop provider failed', entryId: 'desktop-fallback', at };
 await c.act(async () => c.f.store.setState({ connection: 'reconnecting' }));
 c.f.controller.pages.takeTail({ entries: [message('held', null, at - 10, 'Held')], nextBefore: null, endOffset: 123 });
 c.f.controller.pages.fetchHistory = async (_path, options) => {
  assert.equal(options.after, 123);
  return {
   entries: [
    { id: 'desktop-high', parentId: 'held', type: 'thinking_level_change', timestamp: at - 1, configured: 'high', thinkingLevel: 'high' },
    { id: fallback.entryId, parentId: 'desktop-high', type: 'custom', customType: 'omp-pulse-model-fallback', timestamp: at, data: fallback },
   ], sessionModelPending: false, sessionModel: { configuredThinkingLevel: 'high', thinkingLevel: 'high', thinkingAt: at - 1, modelFallback: fallback }, endOffset: 456
  };
 };
 await c.act(async () => c.f.controller.recovery.catchUp('poll'));
 assert.equal(c.f.store.getState().sessionModel.thinkingLevel, 'high');
 assert.equal(c.f.store.getState().sessionModel.effectiveThinkingLevel, 'high');
 assert.equal(c.f.store.getState().sessionModel.modelFallback.entryId, 'desktop-fallback');
 assert.equal(c.f.store.getState().sessionModel.modelFallback.reason, fallback.reason);
 // File-only peeks use the same provenance contract, including known null.
 c.f.controller.http.request = async () => ({ data: { source: 'file', sessionModelPending: false, configuredThinkingLevel: 'high', thinkingLevel: 'high', modelFallback: null } });
 await c.act(async () => c.f.controller.owner.seedQueuedMessages(c.f.controller.chat.generation, c.f.path));
 assert.equal(c.f.store.getState().sessionModel.thinkingLevel, 'high');
 assert.equal(c.f.store.getState().sessionModel.modelFallback, null);
 assert.equal(c.f.store.getState().sessionModelProvenance.thinkingLevel, 'file');
 assert.equal(c.f.store.getState().sessionModelProvenance.modelFallback, 'file');
});

for (const releaseViaListing of [false, true]) test(`authoritative owner-scan release retires live Auto ${releaseViaListing ? 'before' : 'during'} completed desktop High catchup`, async t => {
 const c = await fixture(t), at = Date.now();
 const owner = authority(10, false);
 await c.act(async () => c.f.store.getState().reconcileSessionState(c.f.path, { sessionState: owner }, 10));
 const oldFallback = { from: 'provider/old', to: 'provider/old-recovery', role: 'default', entryId: 'old-fallback', at: at - 100 };
 c.f.controller.http.request = async () => ({ data: { configuredThinkingLevel: 'auto', thinkingLevel: 'low', modelFallback: oldFallback } });
 await c.act(async () => c.f.controller.owner.seedQueuedMessages(c.f.controller.chat.generation, c.f.path));
 assert.equal(c.f.store.getState().sessionModelProvenance.thinkingLevel, 'live');
 assert.equal(c.f.store.getState().sessionModelProvenance.modelFallback, 'live');
 await c.act(async () => c.f.store.setState({ connection: 'reconnecting' }));
 const released = { ...owner, revision: 12, bindingEpoch: 3, owner: { kind: 'none' }, confidence: 'inferred', connection: 'connected', capabilities: { read: true } };
 const fallback = { from: 'provider/desktop', to: 'provider/desktop-recovery', role: 'default', entryId: 'desktop-receipt', at };
 if (releaseViaListing) {
  await c.act(async () => c.f.controller.state.reconcileSessionState(c.f.path, { sessionState: released }, 11));
  assert.equal(c.f.controller.owner.configurationPending, true, 'a release without a fold rearms metadata catchup');
 }
 c.f.controller.http.request = async url => {
  assert.equal(url.startsWith('/api/history?'), true);
  return { entries: [], sessionState: released, sessionModelPending: false, sessionModel: { configuredThinkingLevel: 'high', thinkingLevel: 'high', modelFallback: fallback }, endOffset: 456 };
 };
 await c.act(async () => c.f.controller.recovery.catchUp('poll'));
 assert.equal(c.f.store.getState().sessionAuthorities[c.f.path].owner.kind, 'none');
 assert.equal(c.f.controller.owner.configurationPending, false);
 assert.equal(c.f.store.getState().sessionModel.thinkingLevel, 'high');
 assert.equal(c.f.store.getState().sessionModel.effectiveThinkingLevel, 'high');
 assert.equal(c.f.store.getState().sessionModel.modelFallback.entryId, 'desktop-receipt');
 assert.equal(c.f.store.getState().sessionModelProvenance.thinkingLevel, 'file');
 assert.equal(c.f.store.getState().sessionModelAuthority, null);
});

test('native fallback handoff becomes one durable explanation and survives cold reopen', async t => {
 const c = await fixture(t), at = Date.now();
 const fallback = { from: 'provider/original', to: 'provider/recovery', role: 'default', reason: 'Provider refused this request.' };
 c.f.controller.http.request = async () => ({ data: { modelFallback: { ...fallback, entryId: 'fallback', at } } });
 await c.act(async () => c.f.controller.events.handleEventFrame({ type: 'event', event: { type: 'retry_fallback_applied', ...fallback } }, c.f.controller.chat.generation, c.f.path));
 assert.equal(c.w.document.querySelectorAll('[data-testid="transcript-marker"]').length, 1);
 await c.click(c.q('marker-detail-toggle'));
 assert.equal(c.q('marker-detail').textContent.includes(fallback.reason), true);
 const durable = { id: 'fallback', parentId: null, type: 'custom', customType: 'omp-pulse-model-fallback', timestamp: at, data: fallback };
 await c.act(async () => c.saved([durable, message('next', 'fallback', at + 1, 'Recovered response')]));
 assert.equal(c.w.document.querySelectorAll('[data-testid="transcript-marker"]').length, 1);
 const reopened = await fixture(t);
 await reopened.act(async () => reopened.f.controller.pages.takeTail({ entries: [message('later', null, at + 60000, 'A much later message')], sessionModel: { modelFallback: { ...fallback, entryId: 'fallback', at } }, nextBefore: 123 }));
 assert.equal(reopened.w.document.querySelectorAll('[data-testid="transcript-marker"]').length, 1);
 assert.equal(reopened.f.store.getState().sessionModel.modelFallback.reason, fallback.reason);
});

test('standing extension updates take no composer space, and the plus menu opens them without touching the draft', async t => {
 const c = await fixture(t, { draft: 'Finish this thought' });
 const store = c.f.store;
 const receive = (feedback) => c.act(async () => store.getState().setExtensionFeedback(previous => ({ ...previous, ...feedback })));
 await receive({
  statuses: [{ key: 'lint', text: 'Checks passed' }],
  widgets: ['aboveEditor', 'belowEditor'].map(placement => ({ key: placement, placement, lines: ['Formatting report'] })),
 });
 assert.doesNotMatch(c.w.document.body.textContent, /Checks passed|Formatting report/);
 await c.click(c.q('composer-plus-btn'));
 assert.match(c.q('composer-extensions').textContent, /Extensions3/);
 await c.click(c.q('composer-extensions'));
 assert.equal(c.q('extension-sheet').querySelectorAll('[data-testid="extension-widget"]').length, 2);
 assert.match(c.q('extension-sheet').textContent, /Checks passed/);
 assert.equal(c.q('composer-input').value, 'Finish this thought');
 await c.act(async () => store.getState().beginSession('/synthetic/elsewhere'));
 assert.equal(!!c.q('extension-sheet'), false, 'changing session cannot leave the old reader open');
});

test('a burst of hook messages shows one error first and clears notices without clearing status', async t => {
 const c = await fixture(t);
 const notices = ['error', 'warning', 'info'].map(severity => ({ id: severity, severity, message: `${severity} message`, receivedAt: Date.now() }));
 await c.act(async () => c.f.store.getState().setExtensionFeedback(previous => ({ ...previous, notices, statuses: [{ key: 'branch', text: 'main' }] })));
 assert.equal(c.q('extension-notice').dataset.severity, 'error');
 assert.equal(c.w.document.querySelectorAll('[data-testid="extension-notice"]').length, 1);
 await c.click(c.q('extension-notice-toggle'));
 assert.deepEqual(Array.from(c.q('extension-sheet').querySelectorAll('[data-testid="extension-notice-detail"]'), el => el.textContent), notices.map(n => n.message));
 await c.click(Array.from(c.q('extension-sheet').querySelectorAll('button')).find(el => el.textContent === 'Clear'));
 assert.equal(c.q('extension-notice') === null, true);
 assert.match(c.q('extension-statuses').textContent, /main/);
});

test('many running agents have one recipient picker, including workers beyond the first four', async t => {
 const c = await fixture(t, { draft: 'For the parent' });
 const workers = Array.from({ length: 6 }, (_, index) => ({ kind: 'sub', id: `worker-${index}`, displayName: 'Review', createdAt: 7 + index, status: 'running', hasSessionFile: true }));
 c.w.desktopRoster = { ok: true, agents: workers, connectionId: 'desktop-1' };
 await c.act(async () => {
  c.f.store.getState().reconcileSessionState(c.f.path, { sessionState: { ...authority(1, true), owner: { kind: 'bridge' }, activeAgents: workers.length } }, 1);
  c.f.store.setState({ liveAgents: workers });
 });
 assert.equal(c.w.document.querySelectorAll('[data-testid="composer-agent-target"]').length, 1);
 await c.click(c.q('composer-agent-target'));
 const rows = c.q('agent-recipient-sheet').querySelectorAll('[data-testid="agent-recipient"]');
 assert.equal(rows.length, workers.length);
 assert.match(rows[5].textContent, /worker-5/);
 await c.click(rows[5]);
 assert.equal(c.q('composer-input').value, '');
 assert.match(c.q('composer-agent-target').getAttribute('aria-label'), /Close reply/);
 await c.click(c.q('composer-agent-target'));
 assert.equal(c.q('composer-input').value, 'For the parent');
});

test('Activity keeps routine updates out of a busy dock without disturbing the draft', async t => {
 const c = await fixture(t, { draft: 'Still typing' });
 const { store, path } = c.f;
 await c.act(async () => {
  store.setState({ sessionModel: { ctxPercent: 89 } });
  store.getState().setExtensionFeedback(previous => ({ ...previous,
   statuses: [{ key: 'cron', text: '16 of 16 jobs' }],
   notices: [{ id: 'n', severity: 'info', message: 'Background checks complete', receivedAt: Date.now() }],
  }));
 });
 assert.equal(c.q('compact-pill'), null);
 assert.doesNotMatch(c.w.document.body.textContent, /16 of 16 jobs|Background checks complete/);
 // At rest the menu has nothing to say about Activity, which stays a row of Chat settings.
 await c.click(c.q('session-actions'));
 assert.deepEqual(Array.from(c.w.document.querySelectorAll('[data-testid="session-actions-sheet"] [role="menuitem"]'), item => item.textContent),
  ['New chat', 'Workspace', 'Rename', 'Share', 'Open on computer', 'Chat settings']);
 await c.click(c.q('session-actions'));
 await c.act(async () => {
  store.getState().reconcileSessionState(path, { sessionState: { ...authority(1, true), activeAgents: 2 } }, 1);
  store.getState().setExtensionFeedback(previous => ({ ...previous, notices: [...previous.notices,
   { id: 'err', severity: 'error', message: 'Hook failed', receivedAt: Date.now() }] }));
 });
 assert.ok(c.q('active-agents'));
 assert.equal(c.q('extension-notice'), null);
 await c.click(c.q('session-actions'));
 assert.equal(c.w.document.querySelector('[data-testid="session-actions-sheet"] [role="menuitem"]'), c.q('session-activity'), 'what the dot is about comes first');
 await c.click(c.q('session-activity'));
 const sheet = c.q('extension-sheet');
 assert.match(sheet.textContent, /Hook failed/);
 assert.match(sheet.textContent, /16 of 16 jobs/);
 assert.equal(c.q('composer-input').value, 'Still typing');
});

test('overlapping passive peeks share one POST; forced and later reads do not reuse it', async t => {
 const { f: { controller, path } } = await fixture(t);
 const requests = [];
 controller.http.request = async (url, init) => {
  requests.push(JSON.parse(init.body));
  return { data: { n: requests.length } };
 };
 const reads = Array.from({ length: 10 }, () => controller.owner.peekSessionState(path));
 assert.equal(requests.length, 1);
 const forced = controller.owner.peekSessionState(path, true);
 assert.equal(requests.length, 2);
 for (const value of await Promise.all(reads)) assert.equal(value.n, 1);
 assert.equal((await forced).n, 2);
 assert.equal((await controller.owner.peekSessionState(path)).n, 3);
 assert.ok(requests.every(r => r.peek && r.sessionPath === path && r.command === 'get_state'));
});
