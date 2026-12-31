import {test as nodeTest} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {bundleDomFixture, createDomFixture, root} from './support/react-dom.mjs';

const test = (name, fn) => nodeTest(name, {timeout: 10000}, fn);
// Real controller, store, selector, Markdown and Copy controls; network-blocked
// synthetic DOM only. This suite makes no browser-paint or geometry claim.
const require = createRequire(resolve(root, 'web/package.json'));
const code = await bundleDomFixture(`
import {createElement as h, act, useSyncExternalStore} from ${JSON.stringify(require.resolve('react'))};
import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
import {MessageParts} from ${JSON.stringify(resolve(root, 'web/src/app/parts/MessageParts.tsx'))};
import {CopyButton} from ${JSON.stringify(resolve(root, 'web/src/app/parts/CopyButton.tsx'))};
import {tellChat} from ${JSON.stringify(resolve(root, 'web/test/support/transcript.mjs'))};
import {getRawAssistantText, getAssistantDisplayBoundaries} from ${JSON.stringify(resolve(root, 'web/src/domain/message-provenance.ts'))};
import {createOmpStore} from ${JSON.stringify(resolve(root, 'web/src/runtime/omp-store.ts'))};
import {OmpSessionController} from ${JSON.stringify(resolve(root, 'web/src/runtime/omp-session-controller.ts'))};
import {saveTail, loadTail, tailOf, pageOfTail} from ${JSON.stringify(resolve(root, 'web/src/runtime/offline-cache.ts'))};
import {entryToUiMessage} from ${JSON.stringify(resolve(root, 'web/src/domain/messages.ts'))};

const store = createOmpStore();
store.getState().beginSession('/synthetic');
const controller = new OmpSessionController(store, '', 'http://synthetic.invalid');
controller.upkeep.stopOfflineTicker();
Object.assign(controller.chat, {path: '/synthetic', generation: 1});
// Reads are forbidden here: no desktop authority, no socket, no timers.
controller.http.fetchAuthed = async () => { throw new Error('No reads in this fixture') };
controller.sends.reconcileReceipts = async () => {};
controller.upkeep.startOfflineTicker = controller.socket.startLivenessProbe = () => {};
// Exercise openSession's real reset and first-bundle lifecycle without a socket.
controller.socket.connectSocket = (generation, path) =>
 controller.frames.handleFrame({type: 'bundle', history: {entries: [], nextBefore: null, endOffset: 0}, running: false}, generation, path);
const writes = [];
Object.defineProperty(navigator, 'clipboard', {value: {writeText: async text => { writes.push(text) }}});
function Transcript() {
 const messages = useSyncExternalStore(store.subscribe, () => store.getState().messages);
 return h('section', {'data-history': true}, messages.map(message => h('article', {key: message.id, 'data-row': message.id},
  h(MessageParts, {message, finalReply: true}),
  h(CopyButton, {text: message.text, label: 'Copy full reply'}))));
}
function Live() {
 const shown = useSyncExternalStore(store.subscribe, () => store.getState().streamingMessage);
 return shown ? h('section', {'data-live': true}, h(MessageParts, {message: shown, isStreaming: true}),
  h(CopyButton, {text: shown.text, label: 'Copy live reply'})) : null;
}
window.fixture = {act, tailOf, pageOfTail, store, grown: tellChat(store).grown, controller, createOmpStore, writes, getRawAssistantText, getAssistantDisplayBoundaries, saveTail, loadTail, entryToUiMessage,
 mount() { const r = createRoot(document.getElementById('root')); r.render(h('main', {}, h(Transcript), h(Live))); return r },
};
`, [{name: 'test-import-meta', options(options) {
 return {...options, transform: {...options.transform, define: {...options.transform?.define, 'import.meta': '{}'}}};
}}]);

const prose = 'The final answer should appear once.';
const wire = (responseId = 'r1', value = prose, extra = {}) => ({
 role: 'assistant', responseId, timestamp: 1700000000000,
 content: [{type: 'text', text: value}], ...extra,
});
const entry = (message, id = 'persisted') => ({type: 'message', id, message});
const multipart = (responseId, first, last, extra = {}) => wire(responseId, first, {
 content: [{type: 'text', text: first}, {type: 'text', text: last}], ...extra,
});
const tool = {type: 'toolCall', id: 't1', name: 'bash', arguments: {command: 'synthetic command'}};
const startEntry = {type: 'custom', customType: 'tool_execution_start', data: {
 toolCallId: 't1', toolName: 'bash', args: tool.arguments, startedAt: 1700000000000,
}};
const resultEntry = {type: 'message', id: 'result1', message: {
 role: 'toolResult', toolCallId: 't1', toolName: 'bash', content: [{type: 'text', text: 'synthetic result'}],
}};

async function fixture(t) {
 const dom = createDomFixture(code), w = dom.window;
 const {act, store, controller, writes} = w.fixture;
 w.HTMLElement.prototype.scrollTo = () => {};
 const frames = new Map(); let next = 0;
 w.requestAnimationFrame = callback => { const id = ++next; frames.set(id, callback); return id };
 w.cancelAnimationFrame = id => frames.delete(id);
 let mounted;
 await act(async () => { mounted = w.fixture.mount() });
 const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) });
 const change = async fn => { await act(async () => fn()); await settle() };
 t.after(async () => {
  try {
   await act(async () => { controller.closeSession(); mounted.unmount() });
   assert.equal(frames.size, 0, 'controller and React cleanup cancel every scheduled frame');
   assert.deepEqual(dom.blocked, [], 'no fixture attempted network access');
  } finally { dom.close() }
 });
 const frame = value => change(() => controller.frames.handleFrame(value, controller.chat.generation, controller.chat.path));
 return {
  w, d: w.document, store, controller, frames, writes, change, frame,
  event: event => frame({type: 'event', event}), history: entries => frame(w.fixture.grown(entries)),
  live: () => store.getState().streamingMessage,
  count: (value = prose) => w.document.querySelector('main').textContent.split(value).length - 1,
  async copy(selector) {
   const button = w.document.querySelector(selector);
   assert.ok(button, `Copy control exists: ${selector}`);
   await change(() => button.click());
   return writes.at(-1);
  },
  async flush() {
   for (let i = 0; frames.size && i < 32; i++) {
    const pending = [...frames.values()]; frames.clear();
    await change(() => { for (const callback of pending) callback(0) });
   }
   assert.equal(frames.size, 0, 'synthetic frame drain is bounded');
  },
 };
}

const authority = (turn, revision) => ({daemonInstanceId: 'synthetic-daemon', revision, bindingEpoch: 1,
 owner: {kind: 'child', pid: 123, processStart: 10}, turn, confidence: 'confirmed', connection: 'connected', observedAt: 1700000000000, activity: null,
 capabilities: {read: true, stream: true, control: true, send: true, stop: true, answer: true, settings: true, bash: true}});

test('an accepted running bundle restores an in-flight message before another token',async t=>{
 const f=await fixture(t);
 const a=authority('running',3);
 const live={message:wire('live-probe','Already here'),bindingEpoch:a.bindingEpoch,daemonInstanceId:a.daemonInstanceId,sequence:23};
 await f.frame({type:'bundle',history:{entries:[]},sessionState:a,live});
 assert.equal(f.store.getState().streamingMessage?.text,'Already here');
 await f.frame({type:'md',id:'live-probe',a:' now'});await f.flush();
 assert.equal(f.store.getState().streamingMessage.text,'Already here now');
 await f.event({type:'message_end',message:wire('live-probe','Already here now')});
 await f.history([entry(wire('live-probe','Already here now'))]);
 assert.equal(f.count('Already here now'),1);
});
for (const invalid of ['owner','daemon','idle','non-assistant','invalid sequence']) test(`reject checkpoint: ${invalid}`,async t=>{
 const f=await fixture(t);const a=authority(invalid==='idle'?'idle':'running',3);
 const live={message:wire('live-probe'),bindingEpoch:a.bindingEpoch,daemonInstanceId:a.daemonInstanceId,sequence:2};
 if(invalid==='owner')live.bindingEpoch++;
 if(invalid==='daemon')live.daemonInstanceId='previous';
 if(invalid==='non-assistant')live.message.role='user';
 if(invalid==='invalid sequence')live.sequence=-2;
 await f.frame({type:'bundle',history:{entries:[]},sessionState:a,live});
 assert.equal(f.store.getState().streamingMessage,null);
});

test('a first bundle overtaken by newer word of the agent still brings its page',async t=>{
 const f=await fixture(t),path='/synthetic-late';
 f.controller.socket.connectSocket=()=>{};
 await f.change(()=>f.controller.openSession(path));
 // An HTTP answer says the turn went on before the socket's bundle got through.
 await f.change(()=>f.controller.state.reconcileSessionState(path,{sessionState:authority('running',5)}));
 await f.frame({type:'bundle',sessionState:authority('idle',4),history:{entries:[entry(wire())],nextBefore:null,endOffset:100},running:false});
 assert.equal(f.count(),1);
 assert.equal(f.store.getState().isOpening,false);
 assert.equal(f.store.getState().sessionAuthorities[path].turn,'running','what it said of the turn is older than what is known');
});

test('a tool-only checkpoint joins existing calls by ID without reopening completed calls',async t=>{
 const f=await fixture(t); const a=authority('running',2);
 const calls=[tool,{...tool,id:'t2'}];
 const tools=calls.map((c,i)=>({type:'tool_execution_update',toolName:c.name,toolCallId:c.id,partialResult:{content:[{type:'text',text:'line '+i}]}}));
 const live={daemonInstanceId:a.daemonInstanceId,bindingEpoch:a.bindingEpoch,sequence:6,tools};
 const history={entries:[entry(wire('tools','',{content:calls}))]};
 await f.frame({type:'bundle',sessionState:a,history,live});
 const snapshot=()=>f.store.getState().messages.flatMap(m=>m.parts.filter(p=>p.kind==='tool'));
 assert.deepEqual(Array.from(snapshot(),c=>c.output),['line 0','line 1']);
 assert.equal(f.live(),null);
 await f.event({type:'tool_execution_end',toolCallId:'t1',toolName:'bash',result:'done'});
 assert.equal(snapshot()[0].state,'ok');
 assert.equal(snapshot()[1].state,'running');
});

test('history read after the subscription cut wins over stale tool progress',async t=>{
 const f=await fixture(t);const a=authority('running',3);
 const live={daemonInstanceId:a.daemonInstanceId,bindingEpoch:a.bindingEpoch,sequence:15,tools:[
  {type:'tool_execution_update',toolName:'bash',toolCallId:'t1',partialResult:'obsolete'},
 ]};
 const history={entries:[entry(wire('tools','',{content:[tool]})),entry({role:'toolResult',toolCallId:'t1',toolName:'bash',content:[{type:'text',text:'complete'}]},'result')]};
 await f.frame({type:'bundle',sessionState:a,history,live});
 const call=f.store.getState().messages[0].parts.find(p=>p.kind==='tool');
 assert.equal(call.state,'ok');assert.equal(call.output,'complete');
});

test('malformed checkpoint metadata cannot mint or overwrite a response',async t=>{
 const f=await fixture(t);const a=authority('running',3);
 const good={daemonInstanceId:a.daemonInstanceId,bindingEpoch:a.bindingEpoch,sequence:7,message:wire('one','earlier')};
 for(const bad of [null,0,{},[],false,'string',true,1.2,-1,Number.MAX_SAFE_INTEGER+1]){
   for(const cut of [bad,{...good,sequence:bad},{...good,message:bad},{...good,message:null,tools:[bad]}]){
     await f.frame({type:'bundle',sessionState:a,history:{entries:[]},live:cut});
     assert.equal(f.live(),null);
   }
 }
 await f.frame({type:'bundle',sessionState:a,history:{entries:[]},live:good});
 await f.frame({type:'bundle',sessionState:{...a,revision:2},history:{entries:[]},live:{...good,message:wire('two','stale')}});
 assert.equal(f.live().text,'earlier');
});

const prediction = (reply, extra={}) => ({type:'model_usage',id:'suggest',parentId:'persisted',composerPrediction:reply,...extra});
const finished = {...entry(wire('r1','All done.',{stopReason:'stop'})),parentId:null};
test('composer offer survives tail reopen, but is not part of history and cannot cross turns',async t=>{
 const f=await fixture(t);
 await f.frame({type:'bundle',history:{entries:[finished,prediction('Run it now')]}});
 assert.deepEqual(Array.from(f.store.getState().replyOffer.choices),['Run it now']);
 assert.equal(f.store.getState().messages.length,1);
 await f.event({type:'agent_start'});assert.equal(f.store.getState().replyOffer,null);
 await f.history([{...entry({role:'user',content:'next'},'followup'),parentId:'suggest'}]);
 assert.equal(f.store.getState().replyOffer,null);
});
test('file-only append recovers alternatives, bounded and safe for a phone composer',async t=>{
 const f=await fixture(t);await f.history([finished]);
 await f.history([prediction('1. “Show me the diff”\n2. Show me the diff!\n3. /clear\n4. !cmd\n5. Run the tests\n6. Next\n7. More\n8. Fifth')]);
 assert.deepEqual(Array.from(f.store.getState().replyOffer.choices),['Show me the diff','Run the tests','Next','More']);
 await f.history([{...entry({role:'user',content:'hi'},'next'),parentId:'suggest'}]);assert.equal(f.store.getState().replyOffer,null);
});
for(const [label,item] of Object.entries({older:prediction('Old',{parentId:'older'}),abandoned:prediction('Wrong',{activeLeafId:'persisted'}),dangling:prediction('Wrong',{activeLeafId:'unknown'}),skip:prediction('NO_PREDICTION'),command:prediction('/delete'),secret:prediction('Use $$SEC1$$'),oversize:prediction('a'.repeat(501)),empty:prediction(' ')}))test(`ignore ${label} prediction`,async t=>{
 const f=await fixture(t);await f.history([finished,item]);assert.equal(f.store.getState().replyOffer,null);
});

for (const split of [true,false]) test(`a desktop metadata marker does not lose an offered reply (split=${split})`,async t=>{
 const f=await fixture(t);
 const meta={type:'custom',id:'note',customType:'ui-state',parentId:finished.id};
 const item=prediction('Show me the changes',{activeLeafId:'note'});
 if(split){await f.history([finished,meta]);await f.history([item])}
 else await f.history([finished,meta,item]);
 assert.equal(f.store.getState().replyOffer?.choices[0],'Show me the changes');
 await f.history([{...entry({role:'user',content:'next'},'user2'),parentId:'note'}]);
 assert.equal(f.store.getState().replyOffer,null);
});

// The file can arrive as a bundle, a series of appends or a cached page.
// The suggestion belongs to the same assistant turn in every partition.
for (const desktop of [false, true]) test(`metadata after a reply cannot eat the suggestion (desktop=${desktop})`, async t => {
 const f = await fixture(t);
 const note = {type:'custom', id:'note', customType:'ui-state', parentId:finished.id};
 const item = prediction('Show the diff\nRun the tests', desktop ? {activeLeafId:note.id} : {});
 const marker = {type:'custom', id:'ui', customType:'ui-state', parentId:desktop ? note.id : item.id};
 const cost = {type:'model_usage', id:'cost', parentId:marker.id};
 const rows = [finished, ...(desktop ? [note] : []), item, marker, cost];
 const expected = ['Show the diff', 'Run the tests'];
 for (let split = 1; split <= rows.length; split++) {
   await f.change(() => f.store.getState().beginSession('/synthetic'));
   await f.history(rows.slice(0,split));
   if (split < rows.length) await f.history(rows.slice(split));
   assert.deepEqual(Array.from(f.store.getState().replyOffer?.choices ?? []), expected, `split at ${split}`);
   const tail = f.w.fixture.tailOf(f.store.getState().transcript);
   assert.equal(tail.messages.length, 1);
   const reopened = f.w.fixture.createOmpStore();
   reopened.getState().beginSession('/synthetic');
   reopened.getState().apply({type:'page', page:f.w.fixture.pageOfTail(structuredClone(tail))});
   assert.deepEqual(Array.from(reopened.getState().replyOffer?.choices ?? []), expected);
   assert.equal(reopened.getState().messages.length, 1);
 }
 await f.event({type:'agent_start'});
 await f.history([{type:'custom',id:'again',parentId:cost.id,customType:'ui-state'}]);
 assert.equal(f.store.getState().replyOffer, null, 'an append cannot resurrect the prior turn');
});

test('a damaged offline offer cannot insert commands, mentions or secret references', async t => {
 const f = await fixture(t);
 await f.history([finished, prediction('Run the checks')]);
 const tail = f.w.fixture.tailOf(f.store.getState().transcript);
 const line = tail.place.lines.find(row => row.id === 'suggest');
 for (const choices of [['/new'], ['@path'], ['Use $$SEC1$$'], ['hello\n!who'], [null], Array(5).fill('ok')]) {
   line.replyChoices = choices;
   const page = f.w.fixture.pageOfTail(tail);
   assert.equal(page.lines.find(row => row.id === 'suggest').replyChoices, undefined);
 }
});

test('a tree move and a newer reply both retire suggestions, including on reopen',async t=>{
 const f=await fixture(t);
 await f.history([finished,prediction('Prior')]);
 await f.history([{type:'custom',customType:'omp-pulse-goto',id:'branch',parentId:'persisted'}]);
 assert.equal(f.store.getState().replyOffer,null);
 await f.history([{...entry(wire('r2','New reply'), 'later'),parentId:'branch'},prediction('Current',{id:'current',parentId:'later'})]);
 assert.deepEqual(Array.from(f.store.getState().replyOffer.choices),['Current']);
 const tail=f.w.fixture.tailOf(f.store.getState().transcript);
 assert.ok(!JSON.stringify(tail).includes('Prior'), 'the offline copy needs only the current offer');
});
