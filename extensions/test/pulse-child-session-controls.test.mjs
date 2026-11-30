import test from 'node:test';
import assert from 'node:assert/strict';
import install from '../omp-pulse-child.ts';

function fixture() {
  const handlers = new Map();
  const listeners = new Map();
  const configured = new Map([['session.maxCost', 10], ['providers.cacheWarming', 'idle']]);
  const runtime = new Map([['session.warnCost', 2]]);
  const session = {
    settings: {},
    costGate: { spent: 1.25 },
    getPrewalkState: () => ({ target: { provider: 'openai', id: 'mini' } }),
    isAdvisorEnabled: () => true,
    formatAdvisorStatus: () => 'Advisor setting is enabled, but no model is assigned to the advisor role.',
  };
  const lookup = (id) => id === 'providers.cacheWarming' || id.startsWith('session.') ? {
    get: (scope) => {
      assert.equal(scope, session.settings);
      return runtime.get(id) ?? configured.get(id);
    },
    provenance: () => runtime.has(id) ? 'runtime' : 'global',
    override: (scope, value) => {
      assert.equal(scope, session.settings);
      if (value === undefined) runtime.delete(id);
      else runtime.set(id, value);
    },
  } : undefined;
  install({
    pi: { AgentRegistry: { global: () => ({ get: () => ({ session }) }) } },
    on(name, handler) {
      listeners.set(name, (listeners.get(name) ?? []).concat(handler));
    },
    registerCommand(name, command) { handlers.set(name, command); },
  }, async () => ({ lookup }));
  let id = 'a';
  let reply;
  const ctx = {
    agent: { id: 'Main', kind: 'main' },
    sessionManager: { getSessionId: () => id },
    ui: { setStatus(key, text) { if (key === 'omp-pulse:r1') reply = JSON.parse(text); } },
  };
  return {
    runtime, configured,
    commands: handlers,
    async call(name, params = {}) {
      reply = undefined;
      await handlers.get(name).handler(`r1 ${JSON.stringify(params)}`, ctx);
      return reply;
    },
    async switchSession(next) {
      id = next;
      for (const listener of listeners.get('session_switch') ?? []) await listener({ type: 'session_switch', reason: 'resume' }, ctx);
    },
  };
}

test('spending caps are read and overridden on the live owner, not in persisted defaults', async () => {
  const { call, configured, runtime } = fixture();
  const before = await call('pulse-session-controls');
  assert.deepEqual(before.cost, { spent: 1.25, warnCost: 2, maxCost: 10 });
  assert.deepEqual(before.prewalk, { target: 'openai/mini' });
  assert.equal(before.advisor.enabled, true);
  assert.equal(before.cacheWarming, 'idle');
  const result = await call('pulse-cost-caps', { warnCost: 0.75, maxCost: 1.5 });
  assert.deepEqual(result.cost, { spent: 1.25, warnCost: 0.75, maxCost: 1.5 });
  assert.equal(configured.get('session.maxCost'), 10);
  assert.equal(runtime.get('session.maxCost'), 1.5);
});

test('invalid amounts do not partially change the live cap; blank inherits the startup value', async () => {
  const { call } = fixture();
  await call('pulse-cost-caps', { warnCost: 1, maxCost: 3 });
  for (const params of [{ warnCost: 4, maxCost: 3 }, { warnCost: 0, maxCost: 3 }, { warnCost: 1 }, { warnCost: null, maxCost: '3' }]) {
    assert.equal((await call('pulse-cost-caps', params)).ok, false);
    assert.deepEqual((await call('pulse-session-controls')).cost, { spent: 1.25, warnCost: 1, maxCost: 3 });
  }
  assert.deepEqual((await call('pulse-cost-caps', { warnCost: null, maxCost: null })).cost,
    { spent: 1.25, warnCost: 2, maxCost: 10 });
});

test('a bound runtime override is removed before serving a different conversation', async () => {
  const { call, switchSession } = fixture();
  await call('pulse-cost-caps', { warnCost: 1, maxCost: 3 });
  await switchSession('b');
  assert.deepEqual((await call('pulse-session-controls')).cost, { spent: 1.25, warnCost: 2, maxCost: 10 });
});

test('ordinary managed children never register the private project role writer', () => {
  assert.equal(fixture().commands.has('pulse-project-model-roles'), false);
});
