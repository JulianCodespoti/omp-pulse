import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
const code = await bundleDomFixture(`
  import { createElement as h, act } from ${JSON.stringify(require.resolve('react'))};
  import { createRoot } from ${JSON.stringify(require.resolve('react-dom/client'))};
  import { ModelPicker } from ${JSON.stringify(resolve(root, 'web/src/app/sessions/ModelPicker.tsx'))};
  import * as meta from ${JSON.stringify(resolve(root, 'web/src/app/sessions/model-meta.ts'))};
  import { DaemonApi } from ${JSON.stringify(resolve(root, 'web/src/runtime/rpc-client.ts'))};

  const MODELS = [
    {
      provider: 'anthropic',
      id: 'claude-fable-5-2',
      name: 'Claude Fable 5.2',
      contextWindow: 1_000_000,
      maxTokens: 128_000,
      cost: { input: 8, output: 40 },
      tps: 109.6,
      int: 64.8,
      input: ['text', 'image'],
      reasoning: true,
      thinking: { efforts: ['low', 'medium', 'high', 'max'] },
    },
    {
      provider: 'openai',
      id: 'gpt-5-mini',
      name: 'GPT-5 Mini',
      contextWindow: 400_000,
      maxTokens: 64_000,
      cost: { input: 0.25, output: 2 },
      tps: 210.4,
      int: 41.2,
      input: ['text', 'image'],
      reasoning: true,
      thinking: { efforts: ['low', 'medium', 'high'] },
    },
    {
      provider: 'github-copilot',
      id: 'claude-haiku-4-5',
      name: 'Claude Haiku 4.5',
      contextWindow: 200_000,
      premiumMultiplier: 0.33,
      tps: 148,
      int: 38,
      input: ['text'],
      reasoning: false,
    },
  ];

  window.fixture = {
    act,
    meta,
    mount() {
      DaemonApi.prototype.getAvailableModels = async () => MODELS;
      DaemonApi.prototype.getRecentModels = async () => [];
      DaemonApi.prototype.getModelPicker = async () => null;
      DaemonApi.prototype.getState = async () => ({});
      const r = createRoot(document.getElementById('root'));
      r.render(h(ModelPicker, {
        open: true,
        onOpenChange() {},
        sessionPath: '/synthetic/meta',
        sessionModelHint: { provider: 'anthropic', model: 'claude-fable-5-2', thinkingLevel: 'high' },
      }));
      return r;
    },
  };
`);

async function fixture(t) {
  const dom = createDomFixture(code);
  const w = dom.window;
  const { act, meta } = w.fixture;
  w.Element.prototype.getAnimations = () => [];
  let mounted;
  await act(async () => { mounted = w.fixture.mount(); });
  t.after(async () => {
    try { await act(async () => mounted.unmount()); assert.deepEqual(dom.blocked, []); }
    finally { dom.close(); }
  });
  return { w, act, meta };
}

test('Tern metadata helpers format price, multiplier, speed, intelligence, and highlights cleanly', async (t) => {
  const { meta } = await fixture(t);
  assert.equal(meta.formatModelPrice({ provider: 'a', id: '1', cost: { input: 8, output: 40 } }), '$8/$40');
  assert.equal(meta.formatModelPrice({ provider: 'a', id: '2', cost: { input: 0.25, output: 2 } }), '$0.25/$2');
  assert.equal(meta.formatModelPrice({ provider: 'a', id: '3', premiumMultiplier: 0.33 }), '0.33×');
  assert.equal(meta.formatModelPrice({ provider: 'a', id: '4', cost: { input: 0, output: 0 } }), 'Free');
  assert.equal(meta.formatModelSpeed({ provider: 'a', id: '1', tps: 109.6 }), '110 t/s');
  assert.equal(meta.formatModelIntelligence({ provider: 'a', id: '1', int: 64.8 }), 'Int 65');
  assert.deepEqual(JSON.parse(JSON.stringify(meta.highlightMatch('Claude Fable 5.2', 'fable'))), [
    { text: 'Claude ', hit: false },
    { text: 'Fable', hit: true },
    { text: ' 5.2', hit: false },
  ]);
});

test('ModelPicker discloses metrics without selecting a model and retains the effort slider, provider and sort filters', async (t) => {
  const { w, act } = await fixture(t);
  const metrics = [];
  const picked = () => w.document.querySelector('[data-testid="model-current-check"]')?.closest('button')?.dataset.model;
  const initial = picked();
  assert.equal(w.document.querySelector('[data-testid="model-metrics"]'), null);
  for (const button of w.document.querySelectorAll('[data-testid="model-info"]')) {
    await act(async () => button.click());
    assert.equal(button.getAttribute('aria-expanded'), 'true');
    assert.equal(w.document.querySelectorAll('[data-testid="model-metrics"]').length, 1);
    metrics.push(w.document.querySelector('[data-testid="model-metrics"]').textContent);
    assert.equal(picked(), initial);
  }
  assert.ok(metrics.some((text) => text.includes('1M') && text.includes('$8/$40')), JSON.stringify(metrics));
  assert.ok(metrics.some((text) => text.includes('200K') && text.includes('0.33×')), JSON.stringify(metrics));

  // No redundant spec strip above thinking
  assert.equal(w.document.querySelector('[data-testid="model-spec-strip"]'), null);
  assert.ok(w.document.querySelector('[data-testid="model-thinking"] [data-testid="effort-slider-indicator"]'), 'sleek slider thumb renders');

  // Filter to OpenAI via the provider dropdown
  const providerTrigger = w.document.querySelector('[data-testid="model-provider-filter"]');
  assert.ok(providerTrigger, 'provider dropdown trigger rendered');
  await act(async () => providerTrigger.click());
  const openaiOption = w.document.querySelector('[data-testid="model-filter-openai"]');
  assert.ok(openaiOption, 'OpenAI option rendered inside provider dropdown');
  await act(async () => openaiOption.click());
  const filteredModels = Array.from(w.document.querySelectorAll('[data-testid="model-item"]')).map((el) => el.dataset.model);
  assert.deepEqual(filteredModels, ['openai/gpt-5-mini']);

  // Reset provider filter to All providers
  await act(async () => w.document.querySelector('[data-testid="model-provider-filter"]').click());
  await act(async () => w.document.querySelector('[data-testid="model-filter-all"]').click());

  // Sort by Fastest via the sort dropdown
  const sortTrigger = w.document.querySelector('[data-testid="model-sort"]');
  assert.ok(sortTrigger, 'sort dropdown trigger rendered');
  await act(async () => sortTrigger.click());
  const fastestOption = w.document.querySelector('[data-testid="model-sort-fastest"]');
  assert.ok(fastestOption, 'Fastest option rendered inside sort dropdown');
  await act(async () => fastestOption.click());
  assert.ok(w.document.querySelector('[data-testid="model-sort"]').textContent.includes('Fastest'));
  const fastestOrder = Array.from(w.document.querySelectorAll('[data-testid="model-group-sorted:fastest"] [data-testid="model-item"]')).map((el) => el.dataset.model);
  assert.deepEqual(fastestOrder, ['openai/gpt-5-mini', 'github-copilot/claude-haiku-4-5']);
});
