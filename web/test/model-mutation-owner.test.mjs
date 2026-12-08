import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';
const require = createRequire(resolve(root, 'web/package.json'));
const code = await bundleDomFixture(`
import {createElement as h,act} from ${JSON.stringify(require.resolve('react'))};
import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
import {ModelPicker} from ${JSON.stringify(resolve(root, 'web/src/app/sessions/ModelPicker.tsx'))};
import {DaemonApi} from ${JSON.stringify(resolve(root, 'web/src/runtime/rpc-client.ts'))};
const calls=[],changed=[],states=[],closed=[];
const models=['one','two','three'].map(id=>({id:'model-'+id,name:'Model '+id,provider:'fixture-provider',reasoning:true,thinking:{efforts:['low','high'],defaultLevel:'high'}}));
let withSpeed = false;
DaemonApi.prototype.getAvailableModels=async()=>models;DaemonApi.prototype.getRecentModels=async()=>[];
DaemonApi.prototype.getState=async()=>withSpeed ? {
  model:models[0], modelSpeed:{provider:models[0].provider,modelId:models[0].id,choices:['std','fast'],active:'std',configured:'std'},
} : {};
DaemonApi.prototype.getModelPicker=async()=>null;
for(const method of ['setModel','setThinkingLevel','setModelSpeed'])DaemonApi.prototype[method]=(...args)=>new Promise((resolve,reject)=>calls.push({method,args,resolve,reject}));
window.fixture={act,calls,changed,states,closed,mount(){const r=createRoot(document.getElementById('root'));const render=(open=true,sessionPath='/synthetic')=>r.render(h(ModelPicker,{open,sessionPath,sessionModelHint:{provider:'fixture-provider',model:'model-one',thinkingLevel:'high',fastMode:false},onOpenChange:v=>closed.push(v),onChanged:v=>changed.push(v),onStateChanged:v=>states.push(v)}));render();return{render,unmount:()=>r.unmount()}}};
window.fixture.enableSpeed = () => { withSpeed = true; };
`);
async function fixture(t, speed = false) { const dom = createDomFixture(code), w = dom.window, { act, calls, changed, states, closed } = w.fixture; w.Element.prototype.getAnimations = () => []; if (speed) w.fixture.enableSpeed(); let r, unmounted = false; await act(async () => { r = w.fixture.mount() }); states.length = 0; const unmount = async () => { if (!unmounted) { unmounted = true; await act(async () => r.unmount()) } }; t.after(async () => { try { await unmount(); assert.deepEqual(dom.blocked, []) } finally { dom.close() } }); const model = id => w.document.querySelector(`button[data-model="fixture-provider/model-${id}"]`); return { w, act, calls, changed, states, closed, model, unmount, render: (open, path) => act(async () => r.render(open, path)), click: id => act(async () => model(id).click()), finish: (index, reply) => act(async () => calls[index].resolve(reply)) }; }
test('same-turn model taps issue one mutation', async t => { const f = await fixture(t); await f.act(async () => { f.model('two').click(); f.model('three').click() }); assert.equal(f.calls.length, 1) });
test('close/reopen of the same session ignores the old model acknowledgement', async t => { const f = await fixture(t); await f.click('two'); await f.render(false); await f.render(true); await f.finish(0); assert.equal(f.changed.length, 0); assert.equal(f.model('one').getAttribute('aria-pressed'), 'true'); assert.equal(f.w.localStorage.getItem('omp-recent-models') === null, true) });
test('unmounted model change cannot notify a later screen', async t => { const f = await fixture(t); await f.click('two'); const before = f.states.length; await f.unmount(); await f.finish(0); assert.equal(f.changed.length, 0); assert.equal(f.states.length, before) });
test('a newer visit can choose while the old request is pending and keeps its busy guard', async t => { const f = await fixture(t); await f.click('two'); await f.render(false); await f.render(true); assert.equal(f.model('three').disabled, false); await f.click('three'); assert.equal(f.calls.length, 2); await f.finish(0); assert.equal(f.model('three').disabled, true); assert.equal(f.changed.length, 0); await f.finish(1); assert.deepEqual(Array.from(f.changed), ['fixture-provider/model-three']) });
test('old failure after reopening cannot show an error in the new picker', async t => { const f = await fixture(t); await f.click('two'); await f.render(false); await f.render(true); await f.act(async () => f.calls[0].reject(new Error('Obsolete failure'))); assert.equal(f.w.document.body.textContent.includes('Obsolete failure'), false) });
test('current model acknowledgement still updates selection and recent choice', async t => { const f = await fixture(t); await f.click('two'); await f.finish(0); assert.equal(f.model('two').getAttribute('aria-pressed'), 'true'); assert.deepEqual(Array.from(f.changed), ['fixture-provider/model-two']); assert.ok(f.w.localStorage.getItem('omp-recent-models').includes('fixture-provider/model-two')) });
test('current failure remains retryable', async t => { const f = await fixture(t); await f.click('two'); await f.act(async () => f.calls[0].reject(new Error('Current failure'))); assert.ok(f.w.document.body.textContent.includes('Current failure')); await f.click('two'); assert.equal(f.calls.length, 2) });
for (const kind of ['thinking', 'speed']) test(`obsolete ${kind} acknowledgement cannot update parent state`, async t => {
  const f = await fixture(t, kind === 'speed');
  const click = selector => f.act(async () => f.w.document.querySelector(selector).click());
  if (kind === 'speed') await click('[data-testid="model-speed"]');
  await click(kind === 'thinking' ? '[data-value="low"]' : '[data-testid="model-speed-fast"]');
  assert.equal(f.calls.length, 1);
  await f.render(false);
  await f.render(true);
  const before = f.states.length;
  await f.finish(0, kind === 'speed' ? { ...f.calls[0].args[1], active: 'fast', configured: 'fast' } : undefined);
  assert.equal(f.states.length, before);
  if (kind === 'speed') assert.equal(f.w.document.querySelector('[data-testid="model-speed"]').textContent, 'Standard');
});
test('Close intent invalidates completion before controlled props update', async t => { const f = await fixture(t); await f.click('two'); await f.act(async () => f.w.document.querySelector('button[aria-label="Close"]').click()); await f.finish(0); assert.deepEqual(Array.from(f.closed), [false]); assert.equal(f.changed.length, 0); assert.equal(f.w.localStorage.getItem('omp-recent-models') === null, true) });
test('changing sessions retains the existing old-path protection', async t => { const f = await fixture(t); await f.click('two'); await f.render(true, '/other'); await f.finish(0); assert.equal(f.changed.length, 0); assert.equal(f.model('one').getAttribute('aria-pressed'), 'true') });
test('ordinary same-visit metadata rerender does not cancel the current choice', async t => { const f = await fixture(t); await f.click('two'); await f.render(true); await f.finish(0); assert.deepEqual(Array.from(f.changed), ['fixture-provider/model-two']); assert.equal(f.model('two').getAttribute('aria-pressed'), 'true') });
