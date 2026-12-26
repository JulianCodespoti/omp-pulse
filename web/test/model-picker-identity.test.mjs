import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { bundleDomFixture, createDomFixture, root } from "./support/react-dom.mjs";

const require = createRequire(resolve(root, 'web/package.json'));
const code = await bundleDomFixture(`
  import {createElement,act} from ${JSON.stringify(require.resolve('react'))};
  import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
  import {ModelPicker} from ${JSON.stringify(resolve(root, 'web/src/app/sessions/ModelPicker.tsx'))};
  import {DaemonApi} from ${JSON.stringify(resolve(root, 'web/src/runtime/rpc-client.ts'))};
  import {resourceKeys,seedResource} from ${JSON.stringify(resolve(root, 'web/src/runtime/resource-cache.ts'))};
  const models=[
    {provider:'provider-a',id:'claude-sonnet-20260101',name:'Sonnet'},
    {provider:'provider-a',id:'claude-sonnet-20260601',name:'Sonnet'},
    {provider:'provider-b',id:'claude-sonnet-other',name:'Sonnet',reasoning:true,thinking:{efforts:['low','high'],defaultLevel:'high'}},
    {provider:'opencode-go',id:'muse-spark-1.3-contributor',name:'Muse Spark 1.3'}
  ];
  const nativeCatalogue=[
    models[2], models[1], models[0],
    {provider:'provider-a',id:'first-by-name',name:'Alpha',identity:{revision:'3.0.0'}},
    {provider:'provider-a',id:'newest-by-release',name:'Zulu',identity:{revision:'4.0.0'}},
    models[3]
  ];
  const calls={catalogue:0,selected:[],changed:[],draft:[],levels:[],native:[]};
  let state={};
  let native = false;
  let gate, page, available;
  DaemonApi.prototype.rpc=async(path,command,params)=>{
    if(command==='get_model_picker'){
      if(gate)await gate.promise;
      if(!native)throw Object.assign(new Error('Owner has no native picker'),{code:'unsupported_rpc'});
      if(params.query==='@')return {rows:[
        {provider:'provider-a',id:models[0].id,name:'Sonnet',role:'default'},
        {provider:'provider-b',id:models[2].id,name:'Sonnet',role:'smol',thinkingLevel:'auto',current:state.model===models[2]},
      ],recent:0,total:2};
      return {
        // omp sends picker metadata here, not the catalogue's release revisions.
        rows:(page ?? nativeCatalogue).map((model,index)=>({
          provider:model.provider,id:model.id,name:model.name,current:state.model===model,
          ...(index===0?{roles:[{role:'smol',label:'Small',auto:true}],overContext:true}:{}),
        })),recent:page ? 0 : 2,total:available?.length ?? nativeCatalogue.length,
      };
    }
    if(command==='set_model'&&native){
      calls.native.push({path,params});
      state={model:models[2],thinkingLevel:'low',configuredThinkingLevel:'auto',thinkingLevels:['off','auto']};
      return {};
    }
    throw new Error('Unexpected fixture RPC: '+command);
  };
  DaemonApi.prototype.getAvailableModels=async()=>{calls.catalogue++;return available ?? (native?nativeCatalogue:models)};
  DaemonApi.prototype.getState=async()=>state;
  DaemonApi.prototype.getRecentModels=async()=>['provider-a/claude-sonnet-20260101'];
  DaemonApi.prototype.setModel=async(...args)=>{calls.selected.push(args)};
  DaemonApi.prototype.setThinkingLevel=async(...args)=>{calls.levels.push(args)};
  window.fixture={act,calls,models,
    mount:()=>{
      const r=createRoot(document.getElementById('root'));
      r.render(createElement(ModelPicker,{open:true,onOpenChange(){},sessionPath:'/synthetic/session',
        sessionModelHint:{provider:'opencode-go',model:'muse-spark-1.3-contributor',fastMode:false},
        onChanged:key=>calls.changed.push(key)}));return r;
    },
    mountAuto:()=>{
      state={model:models[2],thinkingLevel:'high'};
      const r=createRoot(document.getElementById('root'));
      r.render(createElement(ModelPicker,{open:true,onOpenChange(){},sessionPath:'/synthetic/session',
        sessionModelHint:{provider:'provider-b',model:'claude-sonnet-other',thinkingLevel:'auto',effectiveThinkingLevel:'low',
          modelFallback:{from:'provider-a/original',to:'provider-b/claude-sonnet-other',role:'default',reason:'Request failed: 529 overloaded'}}}));
      return r;
    },
    mountNative:()=>{
      native=true;
      state={model:models[0],thinkingLevel:'off',configuredThinkingLevel:'off',thinkingLevels:[]};
      const r=createRoot(document.getElementById('root'));
      r.render(createElement(ModelPicker,{open:true,onOpenChange(){},sessionPath:'/synthetic/session'}));return r;
    },
    // omp has not answered yet: only what the app already knew can be painted.
    mountWarm:(lastAnswer)=>{
      native=true;gate=Promise.withResolvers();
      state={model:models[0],thinkingLevel:'off',configuredThinkingLevel:'off',thinkingLevels:[]};
      const token='synthetic-fixture';
      seedResource(token,resourceKeys.models(),nativeCatalogue);
      seedResource(token,resourceKeys.recentModels(),[2,1].map(i=>models[i].provider+'/'+models[i].id));
      if(lastAnswer)seedResource(token,resourceKeys.modelPicker(),{
        rows:nativeCatalogue.map((model,index)=>({model:{provider:model.provider,id:model.id,name:model.name},overContext:index===0,
          current:model===models[3],...(index===0?{roles:[{role:'smol',label:'Small',auto:true}]}:{})})),recent:2,total:nativeCatalogue.length});
      window.fixture.answer=(partial)=>{
        if(partial){
          // Both Sonnet versions used to be Recent. Only the one from
          // provider-b is still offered outside this chat's first page.
          available=nativeCatalogue.filter(model=>model!==models[1]);
          page=available.slice(1,3);
        }
        gate.resolve();
      };
      const r=createRoot(document.getElementById('root'));
      r.render(createElement(ModelPicker,{open:true,onOpenChange(){},sessionPath:'/synthetic/session',
        sessionModelHint:{provider:'provider-a',model:'claude-sonnet-20260101'}}));return r;
    },
    mountDraft:()=>{
      const r=createRoot(document.getElementById('root'));
      const render=value=>r.render(createElement(ModelPicker,{open:true,onOpenChange(){},draft:{
        catalogue:{models,recent:['provider-a/claude-sonnet-20260101'],loading:false,error:null},
        value,onChange:choice=>{calls.draft.push(choice);render(choice)}}}));
      render(null);return r;
    },
    mountDraftSwitch:()=>{
      const r=createRoot(document.getElementById('root'));
      const backup={id:'model-backup',name:'Backup',provider:'provider-b',reasoning:true,thinking:{efforts:['low','max'],defaultLevel:'max'}};
      const catalogue={models:[models[2],backup],recent:[],loading:false,error:null};
      const render=value=>r.render(createElement(ModelPicker,{open:true,onOpenChange(){},draft:{
        catalogue,value,onChange:choice=>{calls.draft.push(choice);render(choice)}}}));
      render({model:models[2],thinkingLevel:'low'});return r;
    },
  };
`, [{
  name: 'sheet-shell', resolveId: (id, importer) => importer?.endsWith('/ModelPicker.tsx') && id === '../ui/Sheet' ? '\0sheet' : null,
  load: id => id === '\0sheet' ? `import {createElement as h} from ${JSON.stringify(require.resolve('react'))};
export * from ${JSON.stringify(resolve(root, 'web/src/app/ui/Sheet.tsx'))};
export const BottomSheet=({open,subHeader,children,footer})=>open?h('section',{},subHeader,children,footer):null;`: null
}]);

async function fixture(t, mode = 'mount', arg) {
  const dom = createDomFixture(code, { standstill: true }), w = dom.window, { act, calls } = w.fixture;
  w.localStorage.setItem('omp-remote-token', 'synthetic-fixture');
  let mounted; await act(async () => { mounted = w.fixture[mode](arg) });
  t.after(async () => { try { await act(async () => mounted.unmount()); assert.deepEqual(dom.blocked, []) } finally { dom.close() } });
  const rows = () => Array.from(w.document.querySelectorAll('[data-testid="model-item"]'));
  const input = () => w.document.querySelector('[data-testid="model-search"]');
  return {
    w, act, calls, rows, input, clock: dom.clock, row: key => rows().find(r => r.dataset.model === key),
    clear: () => w.document.querySelector('button[aria-label="Clear search"]'),
    groups: () => Array.from(w.document.querySelectorAll('[data-slot="row-group"] > h2'), h => h.textContent),
    type: value => act(async () => { Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, 'value').set.call(input(), value); input().dispatchEvent(new w.Event('input', { bubbles: true })) })
  };
}

test('mixed groups name the provider; provider groups say it once in the title', async t => {
  const f = await fixture(t);
  const label = { 'opencode-go': 'OpenCode Go', 'provider-a': 'Provider A', 'provider-b': 'Provider B' };
  for (const row of f.rows()) {
    const grouped = row.closest('[data-testid^="model-group-provider:"]') !== null;
    assert.equal(row.querySelector('[data-testid="model-provider"]')?.textContent, grouped ? undefined : label[row.dataset.model.split('/')[0]]);
  }
  assert.equal(f.w.document.body.textContent.includes('Fast and capable'), false);
});

test('ambiguous versions show exact ids while unique provider rows stay compact', async t => {
  const f = await fixture(t);
  for (const id of ['claude-sonnet-20260101', 'claude-sonnet-20260601']) {
    assert.equal(f.row('provider-a/' + id).querySelector('[data-testid="model-exact-id"]')?.textContent, id);
  }
  assert.equal(Boolean(f.row('provider-b/claude-sonnet-other').querySelector('[data-testid="model-exact-id"]')), false);
  assert.equal(Boolean(f.row('opencode-go/muse-spark-1.3-contributor').querySelector('[data-testid="model-exact-id"]')), false);
});

test('current, then recent, then providers alphabetically; each model once', async t => {
  const f = await fixture(t);
  assert.deepEqual(f.groups(), ['Current', 'Recent', 'Provider A', 'Provider B']);
  assert.equal(f.rows()[0].dataset.model, 'opencode-go/muse-spark-1.3-contributor');
  assert.equal(f.rows()[1].dataset.model, 'provider-a/claude-sonnet-20260101');
  assert.equal(f.rows().length, 4);
  assert.equal(f.w.document.querySelectorAll('[data-current="true"]').length, 1);
  assert.equal(f.rows()[0].getAttribute('aria-pressed'), 'true');
});

test('searching one version keeps its identity label rather than collapsing it away', async t => {
  const f = await fixture(t); await f.type('20260601'); assert.equal(f.rows().length, 1);
  assert.equal(f.rows()[0].querySelector('[data-testid="model-exact-id"]')?.textContent, 'claude-sonnet-20260601');
  assert.deepEqual(f.groups(), ['Provider A']);
});

test('clear search restores the catalogue and focus without selecting or refetching', async t => {
  const f = await fixture(t); await f.type('provider-b'); assert.equal(f.rows().length, 1);
  const clear = f.clear(); assert.ok(clear);
  assert.equal(clear.classList.contains('size-11'), true);
  await f.act(async () => clear.click()); assert.equal(f.rows().length, 4); assert.equal(f.input().value, '');
  assert.equal(f.w.document.activeElement === f.input(), true); assert.equal(f.calls.selected.length, 0); assert.equal(f.calls.catalogue, 1);
});

test('empty search results stay recoverable through the same clear action', async t => {
  const f = await fixture(t); await f.type('no-such-fixture'); assert.equal(f.rows().length, 0);
  assert.ok(f.w.document.body.textContent.includes('No results'));
  await f.act(async () => f.clear().click()); assert.equal(f.rows().length, 4);
});

test('choosing a duplicate name sends the exact provider and id', async t => {
  const f = await fixture(t); await f.act(async () => f.row('provider-b/claude-sonnet-other').click());
  assert.deepEqual(Array.from(f.calls.selected[0]), ['/synthetic/session', 'provider-b', 'claude-sonnet-other']);
  assert.equal(f.calls.changed[0], 'provider-b/claude-sonnet-other');
  assert.equal(f.row('provider-b/claude-sonnet-other').getAttribute('aria-pressed'), 'true');
});

test('accessible row names retain the full model identity', async t => {
  const f = await fixture(t);
  for (const row of f.rows()) assert.ok(row.getAttribute('aria-label')?.includes(row.dataset.model));
  assert.equal(Boolean(f.clear()), false);
});

test('an unsaved selection returns the choice and applies nothing', async t => {
  const f = await fixture(t, 'mountDraft');
  assert.equal(f.w.document.querySelectorAll('[data-current="true"]').length, 0);
  await f.act(async () => f.row('provider-b/claude-sonnet-other').click());
  const choice = f.calls.draft.at(-1);
  assert.equal(choice.model.id, 'claude-sonnet-other'); assert.equal(choice.thinkingLevel, 'high');
  assert.equal(f.calls.selected.length, 0); assert.equal(f.calls.catalogue, 0);
  assert.equal(f.row('provider-b/claude-sonnet-other').dataset.current, 'true');
  await f.act(async () => f.w.document.querySelector('[data-testid="model-thinking"] [data-value="low"]').click());
  assert.equal(f.calls.draft.at(-1).thinkingLevel, 'low'); assert.equal(f.calls.draft.at(-1).model.id, 'claude-sonnet-other');
});

test('reopening a model picker keeps Auto selected while showing the latest concrete effort', async t => {
  const f = await fixture(t, 'mountAuto');
  const auto = f.w.document.querySelector('[data-testid="model-thinking"] [data-value="auto"]');
  assert.ok(auto);
  assert.equal(auto.getAttribute('aria-checked'), 'true');
  assert.ok(f.w.document.querySelector('[data-testid="model-auto-effort"]')?.textContent.includes('Now high'));
  assert.equal(f.calls.levels.length, 0, 'opening never writes an effort');
  const fallback = f.w.document.querySelector('[data-testid="model-fallback"]')?.textContent;
  assert.ok(fallback.includes('provider-a/original'));
  assert.ok(fallback.includes('provider-b/claude-sonnet-other'));
  assert.ok(fallback.includes('Request failed: 529 overloaded'));
});

test('an unsaved Auto choice survives switching models with a fixed default', async t => {
  const f = await fixture(t, 'mountDraft');
  await f.act(async () => f.row('provider-b/claude-sonnet-other').click());
  await f.act(async () => f.w.document.querySelector('[data-testid="model-thinking"] [data-value="auto"]').click());
  assert.equal(f.calls.draft.at(-1).thinkingLevel, 'auto');
  await f.act(async () => f.row('provider-a/claude-sonnet-20260101').click());
  await f.act(async () => f.row('provider-b/claude-sonnet-other').click());
  assert.equal(f.calls.draft.at(-1).thinkingLevel, 'auto');
  assert.equal(f.w.document.querySelector('[data-testid="model-thinking"] [data-value="auto"]')?.getAttribute('aria-checked'), 'true');
});

test('a draft picker changes model without resetting an effort the new model accepts', async t => {
  const f = await fixture(t, 'mountDraftSwitch');
  await f.act(async () => f.row('provider-b/model-backup').click());
  assert.equal(f.calls.draft.at(-1).model.id, 'model-backup');
  assert.equal(f.calls.draft.at(-1).thinkingLevel, 'low');
  assert.equal(f.w.document.querySelector('[data-value="low"]')?.getAttribute('aria-checked'), 'true');
});

test('the live picker pins Current, keeps native Recent and sorts provider rows by catalogue release', async t => {
  const f = await fixture(t, 'mountNative');
  assert.deepEqual(f.rows().map(row => row.dataset.model), [
    'provider-a/claude-sonnet-20260101',
    'provider-b/claude-sonnet-other', 'provider-a/claude-sonnet-20260601',
    'opencode-go/muse-spark-1.3-contributor',
    'provider-a/newest-by-release', 'provider-a/first-by-name',
  ]);
  assert.deepEqual(f.groups(), ['Current', 'Recent', 'OpenCode Go', 'Provider A']);
  assert.match(f.rows()[1].textContent, /Small \(auto\).*too long for it/);
});

for (const [name, lastAnswer] of [['the last answer', true], ['only the catalogue', false]]) {
  test(`with ${name} cached, omp's answer moves no row a finger may be heading for`, async t => {
    const f = await fixture(t, 'mountWarm', lastAnswer);
    const layout = () => ({ groups: f.groups(), rows: f.rows().map(row => row.dataset.model) });
    const painted = layout();
    assert.deepEqual(painted.groups, ['Current', 'Recent', 'OpenCode Go', 'Provider A']);
    assert.equal(painted.rows[0], 'provider-a/claude-sonnet-20260101', 'this chat’s model, not the last chat’s');
    await f.act(async () => f.w.fixture.answer());
    assert.deepEqual(layout(), painted);
  });
}

test('a short page keeps only Recent models still available in this project, never in search or roles', async t => {
  const f = await fixture(t, 'mountWarm', true);
  const first = 'provider-b/claude-sonnet-other', removed = 'provider-a/claude-sonnet-20260601';
  const keys = () => f.rows().map(row => row.dataset.model);
  const target = f.row(first);
  assert.ok(target && f.row(removed));
  await f.act(async () => f.w.fixture.answer(true));
  assert.equal(keys().includes(removed), false);
  assert.equal(f.row(first) === target, true, 'the model under the finger keeps its button');
  assert.equal(keys().filter(key => key === first).length, 1);
  assert.match(f.w.document.body.textContent, /3 of 5/);
  await f.type('Alpha');
  await f.act(async () => f.clock.pass(180)); // The picker waits for a pause in typing.
  assert.equal(keys().includes(first), false, 'do not add to a filtered answer');
  await f.act(async () => f.w.document.querySelector('[data-testid="model-quick-roles"]').click());
  assert.deepEqual(f.rows().map(row => row.dataset.role), ['default', 'smol']);
  assert.equal(f.calls.catalogue, 1);
});

test('a search typed before omp answers filters at once and survives the answer', async t => {
  const f = await fixture(t, 'mountWarm', true);
  await f.type('muse');
  assert.deepEqual(f.rows().map(row => row.dataset.model), ['opencode-go/muse-spark-1.3-contributor']);
  await f.act(async () => f.w.fixture.answer());
  assert.equal(f.input().value, 'muse');
});

test('the live picker applies a native role and displays its reported Auto setting', async t => {
  const f = await fixture(t, 'mountNative');
  await f.act(async () => f.w.document.querySelector('[data-testid="model-quick-roles"]').click());
  assert.deepEqual(f.rows().map(row => row.dataset.role), ['default', 'smol']);
  await f.act(async () => f.rows()[1].click());
  const selection = f.calls.native[0];
  assert.equal(selection.path, '/synthetic/session');
  assert.equal(selection.params.provider, 'provider-b');
  assert.equal(selection.params.modelId, 'claude-sonnet-other');
  assert.equal(selection.params.role, 'smol');
  assert.equal(selection.params.thinkingLevel, 'auto');
  assert.equal(f.rows()[1].getAttribute('aria-pressed'), 'true');
  assert.equal(f.w.document.querySelector('[data-value="auto"]')?.getAttribute('aria-checked'), 'true');
  assert.equal(f.calls.catalogue, 1, 'search and role changes reuse this visit’s catalogue');
});
