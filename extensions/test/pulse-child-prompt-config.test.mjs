import test from 'node:test';
import assert from 'node:assert/strict';
import install from '../omp-pulse-child.ts';

function fixture(version = '18.10.4', loadSpeed) {
  const commands = new Map();
  const settings = new Map();
  let tools = ['task', 'eval'];
  let modelCalls = 0;
  const session = {
    settings: { rawValue: ({ segments }) => settings.get(segments.join('.')) },
    getEnabledToolNames: () => tools,
    scopedModels: [],
    modelRegistry: { getAvailable: () => [{ provider: 'p', id: 'base', name: 'Base' }] },
    findMentionableModel: (selector) => selector === 'p/base' || selector === 'q/scoped',
    prompt() { modelCalls++; throw new Error('metadata must not prompt'); },
  };
  install({
    pi: { VERSION: version, AgentRegistry: { global: () => ({ get: (id) => id === 'child' ? { session } : undefined }) } },
    on() { },
    registerCommand(name, command) { commands.set(name, command); },
  }, undefined, loadSpeed);
  return {
    session, settings,
    setTools(value) { tools = value; },
    get modelCalls() { return modelCalls; },
    async request(name, params = {}) {
      let reply;
      const ctx = {
        agent: { id: 'child' },
        model: session.model,
        sessionManager: { getSessionId: () => 'fixture-session' },
        isIdle: () => true,
        ui: { setStatus(key, value) { assert.equal(key, 'omp-pulse:r1'); reply = JSON.parse(value); } },
      };
      await commands.get(name).handler('r1 ' + JSON.stringify(params), ctx);
      return reply;
    },
  };
}

test('phone metadata applies enabled keyword switches and required tools without a model turn', async () => {
  const f = fixture();
  const words = async () => (await f.request('pulse-prompt-config')).magicKeywords.map(({ word }) => word);
  assert.deepEqual(await words(), ['ultrathink', 'orchestrate', 'workflowz', 'jevify']);
  f.settings.set('magicKeywords.ultrathink', false);
  f.setTools(['eval']);
  assert.deepEqual(await words(), ['jevify']);
  f.settings.set('magicKeywords.enabled', false);
  assert.deepEqual(await words(), []);
  assert.equal(f.modelCalls, 0);
});

test('unavailable phone configuration refuses without assuming defaults', async () => {
  const f = fixture();
  delete f.session.settings;
  const reply = await f.request('pulse-prompt-config');
  assert.equal(reply.ok, false);
  assert.match(reply.error, /configuration is unavailable/);
  assert.equal('magicKeywords' in reply, false);
  assert.equal(f.modelCalls, 0);
});

test('model mention choices use scoped models before the registry and validate exact selectors', async () => {
  const f = fixture();
  assert.deepEqual((await f.request('pulse-model-mention-choices')).choices, [{ selector: 'p/base', name: 'Base', provider: 'p' }]);
  f.session.scopedModels = [{ model: { provider: 'q', id: 'scoped' } }, { model: { provider: 'q', id: 'invalid' } }];
  assert.deepEqual((await f.request('pulse-model-mention-choices')).choices, [{ selector: 'q/scoped', name: 'scoped', provider: 'q' }]);
  delete f.session.findMentionableModel;
  assert.equal((await f.request('pulse-model-mention-choices')).ok, false);
  assert.equal(f.modelCalls, 0);
});

test('refreshing models re-reads the list, or asks the one provider whose model omp could not find', async () => {
  const f = fixture();
  const calls = [];
  f.session.modelRegistry = {
    async refresh(strategy) { calls.push(strategy); },
    async refreshProvider(provider) { calls.push(provider); throw new Error('offline'); },
  };
  assert.deepEqual(await f.request('pulse-refresh-models'), { ok: true });
  assert.deepEqual(await f.request('pulse-refresh-models', { provider: 'anthropic' }), { ok: true });
  assert.deepEqual(calls, ['online-if-uncached', 'anthropic']);
});

test('model mention choices use the current native resolver and hide unavailable models', async () => {
  const f = fixture();
  f.session.findMentionableModel = () => { throw new Error('legacy resolver should not be needed'); };
  f.session.scopedModels = [{ model: { provider: 'q', id: 'scoped' } }, { model: { provider: 'q', id: 'invalid' } }];
  f.session.resolveModelMention = (selector) => selector === 'q/scoped' ? { selector, name: 'Scoped model' } : undefined;
  assert.deepEqual((await f.request('pulse-model-mention-choices')).choices, [{ selector: 'q/scoped', name: 'scoped', provider: 'q' }]);
  assert.equal(f.modelCalls, 0);
});

test('phone speed tier distinguishes ultrafast from fast and stays unavailable on older owners', async () => {
  const f = fixture();
  const tier = async () => (await f.request('pulse-prompt-config')).fastModeTier;
  assert.equal(await tier(), undefined);
  f.session.isFastModeEnabled = () => true;
  assert.equal(await tier(), undefined, 'one accessor cannot distinguish tiers');
  f.session.isUltrafastModeEnabled = () => true;
  assert.equal(await tier(), 'ultrafast');
  f.session.isUltrafastModeEnabled = () => false;
  assert.equal(await tier(), 'fast');
  f.session.isFastModeEnabled = () => false;
  assert.equal(await tier(), 'off');
});

test('19.1 child uses the native setters without inventing newer speed options', async () => {
  const f = fixture('19.1.0', async () => ({
    serviceTierFamily: () => 'openai',
    isServiceTierForFamily: () => true,
    shouldSendServiceTier: (tier, model) => model.serviceTiers.includes(tier),
    realizesPriorityServiceTier: (tier, model) => model.serviceTiers.includes(tier),
  }));
  const model = { provider: 'openai-codex', id: 'codex', serviceTiers: ['priority', 'ultrafast', 'flex', 'scale'] };
  const set = (tier) => {
    if (tier === undefined) delete f.session.serviceTierByFamily.openai;
    else f.session.serviceTierByFamily.openai = tier;
    return true;
  };
  Object.assign(f.session, {
    model, serviceTierByFamily: { anthropic: 'priority' },
    isFastModeActive: () => f.session.serviceTierByFamily.openai === 'ultrafast',
    getSlowModeScope: () => 'session',
    setFastMode: () => set('priority'),
    setSlowMode: () => set('flex'),
    setUltrafastMode: () => set('ultrafast'),
    setServiceTierFamily: (family, tier) => { assert.equal(family, 'openai'); set(tier); },
  });
  const read = () => f.request('pulse-prompt-config').then(reply => reply.modelSpeed);
  const choose = (speed) => f.request('pulse-set-model-speed', { provider: model.provider, modelId: model.id, speed });
  const before = await read();
  assert.deepEqual(before.choices, ['std', 'fast', 'slow', 'ultrafast']);
  assert.equal(before.active, 'std');
  assert.equal((await choose('scale')).ok, false);
  const fast = (await choose('fast')).modelSpeed;
  assert.equal(fast.configured, 'fast');
  assert.equal(fast.active, null, 'a withheld tier is not active');
  assert.equal((await choose('ultrafast')).modelSpeed.active, 'ultrafast');
  assert.equal((await choose('slow')).modelSpeed.active, 'slow');
  assert.equal((await choose('std')).modelSpeed.active, 'std');
  assert.deepEqual(f.session.serviceTierByFamily, { anthropic: 'priority' }, 'Standard clears this model family only');
});

test('catalogue speed choices describe each target model without switching the current model', async () => {
  const f = fixture('19.1.0', async () => ({
    serviceTierFamily: (model) => model.family,
    isServiceTierForFamily: (family, tier) => family === 'openai' && tier === 'flex',
    shouldSendServiceTier: (tier, model) => model.serviceTiers.includes(tier),
    realizesPriorityServiceTier: (tier, model) => model.serviceTiers.includes(tier),
  }));
  const claude = { provider: 'claude-account', id: 'same', family: 'anthropic', serviceTiers: [] };
  const proxy = { provider: 'relay', id: 'same', family: 'openai', serviceTiers: ['priority', 'ultrafast', 'flex', 'scale'] };
  const unsupported = { provider: 'relay', id: 'other', serviceTiers: ['priority', 'ultrafast', 'flex'] };
  Object.assign(f.session, {
    model: claude,
    getAvailableModels: () => [claude, proxy, unsupported],
    serviceTierByFamily: { anthropic: 'priority' },
    isFastModeActive: () => false,
    getSlowModeScope: () => 'global',
    isSlowModeEnabled: () => true,
    setFastMode: () => assert.fail('catalogue must not write mode'),
    setSlowMode: () => assert.fail('catalogue must not write mode'),
    setUltrafastMode: () => assert.fail('catalogue must not write mode'),
    setServiceTierFamily: () => assert.fail('catalogue must not write tier'),
  });
  assert.deepEqual((await f.request('pulse-model-speed-catalogue')).models, [
    { provider: 'claude-account', id: 'same', speedChoices: ['std'] },
    { provider: 'relay', id: 'same', speedChoices: ['std', 'fast', 'slow', 'ultrafast'] },
    { provider: 'relay', id: 'other', speedChoices: [] },
  ]);
  assert.strictEqual(f.session.model, claude);
  assert.deepEqual(f.session.serviceTierByFamily, { anthropic: 'priority' });
  assert.equal(f.modelCalls, 0);
});

test('catalogue defers to native speeds and only includes effective explicit tiers', async () => {
  const f = fixture('19.4.3', async () => ({
    serviceTierFamily: () => 'openai',
    isServiceTierForFamily: () => true,
    shouldSendServiceTier: () => assert.fail('native speed discovery must win'),
    realizesPriorityServiceTier: () => assert.fail('native speed discovery must win'),
    supportedModelSpeeds: () => ['std', 'fast', 'ultrafast'],
    realizesServiceTierSetting: (tier) => tier === 'scale',
  }));
  const model = { provider: 'relay', id: 'm', serviceTiers: ['scale', 'default', 'flex'] };
  Object.assign(f.session, {
    getAvailableModels: () => [model],
    serviceTierByFamily: {},
    isFastModeActive: () => false,
    setModelSpeed: () => assert.fail('catalogue must not write mode'),
    setServiceTierFamily: () => assert.fail('catalogue must not write tier'),
  });
  assert.deepEqual((await f.request('pulse-model-speed-catalogue')).models, [
    { provider: 'relay', id: 'm', speedChoices: ['std', 'fast', 'ultrafast', 'scale'] },
  ]);
});

test('child metadata only offers chillax on hosts that implement the keyword', async () => {
  for (const [version, supported] of [['18.16.0', false], ['18.17.0', true], ['19.4.1', true]]) {
    const f = fixture(version);
    const enabled = async () => (await f.request('pulse-prompt-config')).magicKeywords.some(({ word }) => word === 'chillax');
    assert.equal(await enabled(), supported, version);
    f.settings.set('magicKeywords.chillax', false);
    assert.equal(await enabled(), false);
  }
});
