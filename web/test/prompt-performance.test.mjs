import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';
import { settle } from './support/virtual-clock.mjs';

test('one model read per scope with independent cancellation; predictions use the native word contract', async t => {
  const vite = await createServer({ root: new URL('..', import.meta.url).pathname, configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    resolve: { alias: { '@': new URL('../src', import.meta.url).pathname } }, logLevel: 'error' });
  t.after(() => vite.close());
  const { DaemonApi } = await vite.ssrLoadModule('/src/runtime/rpc-client.ts');
  const calls = [];
  const {promise, resolve} = Promise.withResolvers();
  t.mock.method(DaemonApi.prototype, 'fetchJson', async (_path, init) => {
    const { command, params } = JSON.parse(init.body);
    calls.push({command, params, signal: init.signal});
    if (command === 'get_available_models') return promise;
    return {ok:true, data:{suffix:'ing'}};
  });
  const api = new DaemonApi('fixture');
  const cancel = new AbortController();
  const one = api.getAvailableModels('chat', cancel.signal);
  const others = Array.from({length:4}, () => new DaemonApi('fixture').getAvailableModels('chat'));
  assert.equal(calls.length, 1);
  cancel.abort();
  await assert.rejects(one, {name:'AbortError'});
  assert.equal(calls[0].signal.aborted, false);
  const independent = [api.getAvailableModels('chat', undefined, true), api.getAvailableModels('other'),
    new DaemonApi('other').getAvailableModels('chat'), new DaemonApi('fixture', 'http://fixture.invalid').getAvailableModels('chat')];
  assert.equal(calls.length, 5);
  assert.equal(calls[1].params.cacheOnly, true);
  resolve({ok:true, data:[{id:'model'}]});
  for (const rows of await Promise.all([...others,...independent])) assert.equal(rows[0].id, 'model');
  await api.getAvailableModels('chat');
  assert.equal(calls.length, 6, 'a settled read is not cached');
  assert.equal((await api.predictWord('chat','test',4)).suggestion, 'ing');
  await api.predictWordFeedback('chat','test',4,true,'ing');
  assert.deepEqual(calls.at(-1).params, {text:'test',cursor:4,accepted:true,suggestion:'ing'});
});

// Actual send, native queue snapshots, owner events and transcript row. jsdom
// has no viewport: supply intersections explicitly, including stale callbacks.
const require = createRequire(resolve(root, 'web/package.json'));
const src = path => JSON.stringify(resolve(root, 'web/src', path));
const code = await bundleDomFixture(`
import { act, createElement } from ${JSON.stringify(require.resolve('react'))};
import { createRoot } from ${JSON.stringify(require.resolve('react-dom/client'))};
import { OmpSessionController } from ${src('runtime/omp-session-controller.ts')};
import { createOmpStore } from ${src('runtime/omp-store.ts')};
import { TranscriptMessage } from ${src('app/chat/LiveRows.tsx')};
import { bufferedRows } from ${src('platform/telemetry.ts')};
const store = createOmpStore();
const mounted = createRoot(document.getElementById('root'));
window.fixture = { act, store, bufferedRows, controller: () => new OmpSessionController(store, 'synthetic', 'http://synthetic.invalid'),
  render: (timing, message) => act(async () => mounted.render(createElement(TranscriptMessage, {
    timing, message, sessionPath: store.getState().sessionPath, bindings: {}, animate: false, finalReply: true, nearTail: true,
  }))), unmount: () => act(async () => mounted.unmount()) };
`);
const path = '/synthetic/private_chatA.jsonl';
const reply = (responseId, text = '') => ({ role: 'assistant', responseId, content: [{type:'text', text}] });

async function phone(t) {
  const dom = createDomFixture(code, { standstill: true, before: `
    localStorage.setItem('omp-telemetry','1');
    window.rows = [];
    window.OmpOutbox = { postMessage(json) {
      const {op, command, id, commandId} = JSON.parse(json);
      if (op === 'enqueue') rows.push({...command, id:command.commandId, imageCount:0, imageBytes:0, createdAt:Date.now(), updatedAt:Date.now()});
      const value = op === 'list' ? rows : rows.find(e => e.commandId === (command?.commandId ?? commandId));
      this.onmessage({data: JSON.stringify({id, ok:true, value, changeEvents:true})});
    }};
  ` });
  const w = dom.window, f = w.fixture, measures = [], observers = [];
  Object.assign(w, { TextEncoder, TextDecoder });
  w.fetch = async () => ({ status:200, headers:{get:()=>'application/json'}, body:null });
  w.performance.measure = name => measures.push(name);
  w.IntersectionObserver = class {
    constructor(callback) { this.callback = callback; }
    observe(node) { if (node.dataset.testid === 'reply-text') observers.push(this); }
    unobserve() {}
    disconnect() { this.disconnected = true; }
    report(height = 8) { this.callback([{isIntersecting:true, intersectionRect:{width:10, height}}]); }
  };
  const c = f.controller();
  c.opening.begin = c.listing.refreshSessions = c.sends.reconcileReceipts = async () => {};
  c.socket.reviveSocket = c.socket.startLivenessProbe = c.feed.resume = c.recovery.recover = () => {};
  c.upkeep.stopOfflineTicker();
  c.upkeep.startOfflineTicker = () => {};
  t.after(async () => {
    try { await f.unmount(); c.dispose(); assert.deepEqual(dom.blocked, []); } finally { dom.close(); }
  });
  await c.openSession(path);
  await settle();
  const frame = value => c.frames.handleFrame(value, c.chat.generation, c.chat.path);
  const rows = cmd => Array.from(f.bufferedRows()).filter(r => r.k === 'send.timing' && r.cmd === cmd);
  return { c, w, measures, observers, rows, frame, stages: cmd => rows(cmd).map(r => r.stage),
    event: event => frame({type:'event', event}), pass: ms => dom.clock.pass(ms),
    render: message => f.render(c.promptTiming, message),
    async send() { return (await c.sendPrompt('private prompt')).commandId; },
    async status(cmd, state, code, changes = {}) {
      const entry = w.rows.find(e => e.commandId === cmd);
      const receipt = {commandId:cmd, state, code, createdAt:1, updatedAt:2, sessionPath:'/private/canonical', ...changes};
      Object.assign(entry, {state, receipt, receiptBinding:{ version:1, requestedSessionPath:entry.sessionPath, canonicalSessionPath:'/private/canonical' }});
      w.OmpOutbox.onmessage({data:JSON.stringify({event:'outbox-changed'})});
      await settle();
    },
    hidden(hidden) {
      Object.defineProperty(w.document, 'visibilityState', {configurable:true, value:hidden ? 'hidden' : 'visible'});
      Object.defineProperty(w.document, 'hidden', {configurable:true, value:hidden});
      w.document.dispatchEvent(new w.Event('visibilitychange'));
    },
  };
}

test('Android waiting survives until a bound receipt; thinking, prose, commit and viewport are distinct', async t => {
  const p = await phone(t), cmd = await p.send();
  assert.deepEqual(p.stages(cmd), ['press','saved','waiting']);
  await p.pass(30);
  p.event({type:'agent_start', commandId:cmd});
  p.event({type:'message_start', message:{role:'user'}});
  p.event({type:'message_end', commandId:cmd, message:{role:'user', content:'private prompt'}});
  p.event({type:'message_start', message:reply('private-response')});
  p.frame({type:'md', id:'private-response', a:' ', th:{a:'private reasoning'}});
  assert.deepEqual(p.stages(cmd).slice(3), ['agent','progress']);
  await p.pass(10);
  p.frame({type:'md', id:'private-response', a:'private answer'});
  await p.pass(20);
  await p.render(p.w.fixture.store.getState().streamingMessage);
  assert.deepEqual(p.stages(cmd).slice(5), ['text','commit']);
  const visible = p.observers.at(-1);
  visible.report(0);
  await p.status(cmd, 'received', undefined, {commandId:'other'});
  await p.status(cmd, 'running', undefined, {sessionPath:'wrong'});
  assert.deepEqual(p.stages(cmd).slice(5), ['text','commit']);
  await p.status(cmd, 'running');
  await p.pass(10);
  visible.report(); visible.report();
  await p.status(cmd, 'completed');
  assert.deepEqual(p.stages(cmd).slice(5), ['text','commit','ack','visible','completed']);
  assert.deepEqual(p.rows(cmd).slice(5,9).map(r => r.ms), [40,60,60,70]);
  assert.deepEqual(p.measures, ['pulse.send.text','pulse.send.commit','pulse.send.ack','pulse.send.visible']);
  assert.ok(p.rows(cmd).every(r => r.eligible && r.foreground && !r.returned));
  assert.doesNotMatch(JSON.stringify(p.rows(cmd)), /private|synthetic/);
});

test('receipts follow a command across chats; only the same reply can be seen on return', async t => {
  const p = await phone(t), cmd = await p.send();
  p.event({type:'agent_start', commandId:cmd});
  p.event({type:'message_start', message:reply('r')});
  p.c.closeSession();
  await p.c.openSession('/synthetic/chatB.jsonl');
  const second = await p.send();
  await p.status(cmd, 'completed');
  assert.deepEqual(p.stages(cmd).slice(-3), ['switched','ack','completed']);
  assert.equal(p.rows(cmd).at(-1).foreground, false);
  assert.equal(p.rows(cmd).at(-1).chat, 'chatA');
  await p.c.openSession(path);
  const saved = {role:'assistant', id:'file-entry', text:'answer', parts:[{kind:'text',text:'answer'}]};
  await p.render({...saved, responseKey:'response:other'});
  assert.equal(p.stages(cmd).at(-1), 'returned');
  await p.render({...saved, responseKey:'response:r'});
  p.observers.at(-1).report();
  assert.deepEqual(p.stages(cmd).slice(-3), ['text','commit','visible']);
  assert.equal(p.rows(cmd).at(-1).returned, true);
  assert.deepEqual(p.stages(second), ['press','saved','waiting','switched']);
});

test('a hidden commit is not a view; reopening a covered chat needs a fresh intersection', async t => {
  const p = await phone(t), cmd = await p.send();
  p.hidden(true);
  p.event({type:'message_end', commandId:cmd, message:reply('r', 'answer')});
  const root = p.w.document.getElementById('root');
  root.dataset.screen = 'chat';
  await p.render(p.w.fixture.store.getState().messages.find(row => row.role === 'assistant'));
  const observer = p.observers.at(-1);
  observer.report();
  assert.equal(p.rows(cmd).at(-1).foreground, false);
  assert.equal(p.stages(cmd).at(-1), 'commit');
  root.setAttribute('inert','');
  p.hidden(false);
  observer.report();
  assert.equal(p.stages(cmd).at(-1), 'returned');
  const before = p.observers.length;
  root.removeAttribute('inert');
  await settle();
  assert.ok(p.observers.length > before);
  observer.report();
  assert.equal(p.stages(cmd).at(-1), 'visible');
  assert.equal(observer.disconnected, true);
});

test('aborts, refusals, interruption and failure are explicit and never infer prose from the next turn', async t => {
  const p = await phone(t);
  for (const [code, outcome] of [['agent_aborted','aborted'], ['agent_refused','refused'], ['agent_interrupted','interrupted'], ['agent_rejected','failed']]) {
    const cmd = await p.send();
    await p.status(cmd, outcome === 'failed' ? 'failed' : 'completed', code);
    p.event({type:'message_start', message:reply('unrelated','answer')});
    assert.equal(p.stages(cmd).at(-1), outcome);
    assert.ok(!p.stages(cmd).includes('text'));
  }
  const cmd = await p.send();
  p.event({type:'prompt_result', commandId:cmd, status:'aborted'});
  assert.equal(p.stages(cmd).at(-1), 'aborted');
});

test('a receipt alone, another owner command and a stream gap cannot bind a reply', async t => {
  const p = await phone(t), cmd = await p.send();
  await p.status(cmd, 'received');
  p.event({type:'message_start', message:reply('unlabelled','answer')});
  p.event({type:'agent_start', commandId:'other'});
  p.event({type:'message_start', message:reply('other','answer')});
  p.event({type:'agent_start', commandId:cmd});
  p.c.promptTiming.gap();
  p.event({type:'message_start', message:reply('later','answer')});
  await p.status(cmd, 'completed');
  const ended = await p.send();
  p.event({type:'agent_start', commandId:ended});
  p.event({type:'agent_end', commandId:ended});
  await p.status(ended, 'running'); // native snapshot predates the terminal event
  const done = await p.send();
  p.event({type:'agent_start', commandId:done});
  p.event({type:'prompt_result', commandId:done, status:'completed'});
  await p.status(done, 'completed');
  const more = await p.send();
  p.event({type:'agent_start', commandId:more});
  p.w.performance.now = () => 1e8;
  p.c.promptTiming.expire();
  assert.deepEqual(p.stages(cmd), ['press','saved','waiting','ack','agent','completed','unattributed']);
  assert.equal(p.stages(ended).at(-1), 'unconfirmed');
  assert.deepEqual(p.stages(done).slice(-3), ['completed','ack','unattributed']);
  assert.equal(p.stages(more).at(-1), 'still_running');
  assert.equal(p.c.promptTiming.pending, false);
});

test('a saved reply already on screen when its receipt arrives needs one uncontested user row inside the receipt window', async t => {
  const p = await phone(t), cmd = await p.send();
  const user = {role:'user', sourceEntryId:'user1', text:'private prompt', parts:[{kind:'text',text:'private prompt'}], startedAt:10};
  const reply = {role:'assistant', id:'file', sourceEntryId:'saved1', text:'private answer', parts:[{kind:'text',text:'private answer'}], startedAt:15};
  await p.render(reply);
  await p.status(cmd, 'completed', undefined, {createdAt:1,updatedAt:20});
  const entry = {...p.w.rows.find(row => row.commandId === cmd), imageCount:0};
  const bind = (...rows) => p.c.promptTiming.transcript(path,rows,[entry]);
  p.c.promptTiming.transcript(path,[user,reply],[entry,{...entry,commandId:'other'}]);
  bind(user,{...user,sourceEntryId:'user2'},reply);
  bind(user,{...reply,startedAt:21});
  bind({...user,text:'other',parts:[{kind:'text',text:'other'}]},reply);
  assert.ok(!p.stages(cmd).includes('text'));
  bind(user,reply);
  assert.deepEqual(p.stages(cmd).slice(-3), ['progress','text','commit']);
  p.observers.at(-1).report();
  assert.equal(p.stages(cmd).at(-1), 'visible');
  assert.equal(p.rows(cmd).at(-1).via,'saved');
  assert.doesNotMatch(JSON.stringify(p.rows(cmd)), /private|synthetic/);
});
