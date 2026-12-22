import test from 'node:test';
import assert from 'node:assert/strict';
import install from '../omp-pulse-child.ts';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

const base = { provider: 'local', id: 'execution', name: 'Execution' };
const planner = { provider: 'local', id: 'planning', name: 'Planning' };
const fast = { provider: 'local', id: 'fast', name: 'Fast' };
const settle = () => new Promise((resolve) => setTimeout(resolve, 15));

function fixture({
  plan = { model: planner, thinkingLevel: 'high', explicitThinkingLevel: true },
  transport = 'xdev', builtinWrite = true, initialTools,
} = {}) {
  const commands = new Map();
  const events = new Map();
  const answers = [];
  const dialogs = [];
  const notices = [];
  const messages = [];
  const implementations = [];
  const modelHistory = [];
  let state;
  let proposal;
  let tools = initialTools ?? (transport === 'bash' ? ['read', 'bash', 'task', 'mcp__lookup'] : ['read', 'mcp__lookup']);
  let mounted = transport === 'direct' ? [] : ['task'];
  const builtIns = new Set(['read', 'bash', 'task', ...(builtinWrite ? ['write'] : [])]);
  const registered = new Set([...builtIns, 'write', 'propose', 'mcp__lookup', 'existing_extension']);
  const present = (names) => {
    if (transport === 'xdev') return names;
    // In omp 19.1 the registry, not the caller's selection, presents the
    // special `propose` tool whenever Bash is not hosting it.
    const enabled = names.filter((name) => name !== 'propose');
    if (state?.enabled && !enabled.includes('bash')) enabled.push('propose');
    return enabled;
  };
  let thinking = 'medium';
  let context = { mode: 'none', models: {} };
  let compactImpl = async () => { };
  let compactCalls = 0;
  let roleOrder;
  let planEnabled;
  const session = {
    model: base,
    isStreaming: false,
    scopedModels: [],
    modelRegistry: { getAvailable: () => [base, planner, fast] },
    settings: { rawValue: ({ segments }) => ({ cycleOrder: roleOrder, 'plan.enabled': planEnabled })[segments.join('.')] },
    configuredThinkingLevel: () => thinking,
    resolveRoleModelWithThinking: (role) => { assert.equal(role, 'plan'); return plan; },
    setThinkingLevel: (level) => { thinking = level; },
    async setModelTemporary(model, level) {
      session.model = model;
      // Native temporary switches without a level keep current reasoning unless
      // the target model declares its own default; they do not clear to unset.
      thinking = level ?? model.thinking?.defaultLevel ?? thinking;
      modelHistory.push({ id: model.id, thinking });
    },
    getRoleModelCycle(roles) {
      const all = [
        { role: 'smol', model: fast, thinkingLevel: 'low', explicitThinkingLevel: true },
        { role: 'default', model: base, thinkingLevel: undefined, explicitThinkingLevel: false },
        { role: 'slow', model: base, thinkingLevel: 'high', explicitThinkingLevel: true },
      ];
      return { models: roles.flatMap((role) => all.filter((choice) => choice.role === role)), currentIndex: 0 };
    },
    async applyRoleModel(choice) {
      session.model = choice.model;
      thinking = choice.explicitThinkingLevel && choice.thinkingLevel !== undefined
        ? choice.thinkingLevel : choice.model.thinking?.defaultLevel ?? thinking;
      modelHistory.push({ id: choice.model.id, thinking, role: choice.role });
    },
    getPlanModeState: () => state,
    setPlanModeState: (value) => { state = value; },
    setPlanProposalHandler: (handler) => { proposal = handler; },
    preparePlanForReview: async (title) => ({ details: { title, planFilePath: 'local://PLAN.md' } }),
    getPlanReferencePath: () => undefined,
    setPlanReferencePath() { },
    getEnabledToolNames: () => tools,
    getAllToolNames: () => [...registered],
    ...(transport === 'xdev'
      ? { getMountedXdevToolNames: () => mounted }
      : { getMountedToolCommandNames: () => mounted }),
    hasBuiltInTool: (name) => builtIns.has(name),
    async setActiveToolsByName(names) { tools = present(names); },
    async setActiveToolPresentation(enabled, mounts) { tools = present(enabled); mounted = mounts; },
    async restoreNonMCPToolPresentation(enabled, mounts, previousRegistry) {
      const keep = (name) => name.startsWith('mcp__') || (!builtIns.has(name) && !previousRegistry.includes(name));
      tools = present([...enabled, ...tools.filter(keep)]);
      mounted = [...mounts, ...mounted.filter(keep)];
    },
    async sendPlanModeContext() { },
    async runModeExitTeardown(fn) { await fn(); },
    async abort() { session.isStreaming = false; },
    markPlanInternalAbortPending() { },
    clearPlanInternalAbortPending() { },
    async prompt(text, options) {
      implementations.push({ model: session.model.id, thinking, options });
      messages.push(text);
    },
  };
  const ui = {
    async select(title, choices) {
      dialogs.push({ title, choices });
      const answer = answers.shift();
      return typeof answer === 'function' ? answer(choices) : answer;
    },
    notify(message) { notices.push(message); },
    setStatus(_key, value) { reply = JSON.parse(value); },
  };
  const ctx = {
    agent: { id: 'Main', kind: 'main' }, cwd: '/tmp', ui,
    sessionManager: {
      appendModeChange(mode, modeData) { context = { ...context, mode, modeData }; },
      buildSessionContext: () => context,
      async flush() { },
    },
    async compact(options) { compactCalls++; await compactImpl(options); },
  };
  let reply;
  install({
    pi: { AgentRegistry: { global: () => ({ get: () => ({ session }) }) } },
    on(name, handler) { events.set(name, handler); },
    registerCommand(name, command) { commands.set(name, command); },
    sendUserMessage(message) { messages.push(message); },
  });
  return {
    session, ctx, answers, dialogs, notices, messages, modelHistory, implementations,
    get state() { return state; }, get tools() { return tools; }, get mounted() { return mounted; },
    get thinking() { return thinking; },
    get compactCalls() { return compactCalls; }, get hasProposal() { return typeof proposal === 'function'; },
    setContext(value) { context = value; }, setRoleOrder(value) { roleOrder = value; },
    setPlanEnabled(value) { planEnabled = value; },
    registerTool(name) { registered.add(name); },
    setCompact(fn) { compactImpl = fn; },
    async toggle(enabled) { await commands.get('pulse-plan').handler(`r1 ${JSON.stringify({ enabled })}`, ctx); return reply; },
    async propose(...choices) {
      assert.ok(transport === 'xdev' ? tools.includes('write') : tools.includes('bash') || tools.includes('propose'),
        'the agent must be able to submit a plan on the active tool surface');
      answers.push(...choices);
      return proposal('Ship it');
    },
    async event(name, event = {}) { await events.get(name)({ type: name, ...event }, ctx); await settle(); },
  };
}

test('enter applies configured planning model/reasoning once and exit restores original tools/model/reasoning', async () => {
  const f = fixture();
  assert.equal((await f.toggle(true)).enabled, true);
  assert.equal(f.session.model.id, 'planning');
  assert.equal(f.thinking, 'high');
  assert.ok(f.tools.includes('write'));
  await f.toggle(true);
  await f.toggle(false);
  assert.equal(f.session.model.id, 'execution');
  assert.equal(f.thinking, 'medium');
  assert.deepEqual(f.tools, ['read', 'mcp__lookup']);
  assert.equal(f.hasProposal, false);
});

for (const transport of ['bash', 'direct']) test(`omp 19.1 can propose via ${transport}, keep planning, then discard and restore tools`, async () => {
  const f = fixture({ transport });
  const originalTools = f.tools;
  const originalMounts = f.mounted;
  assert.equal((await f.toggle(true)).enabled, true);
  assert.ok(f.tools.includes('write'));
  assert.equal(f.tools.includes('propose'), transport === 'direct');
  await f.propose('Keep planning');
  assert.equal(f.state.enabled, true);
  await f.propose('Discard');
  assert.equal(f.state, undefined);
  assert.deepEqual(f.tools, originalTools);
  assert.deepEqual(f.mounted, originalMounts);
});

test('entering plan mode disables a shadowing write tool and restores it on exit', async () => {
  const f = fixture({ transport: 'direct', builtinWrite: false, initialTools: ['read', 'write'] });
  assert.equal((await f.toggle(true)).enabled, true);
  assert.deepEqual(f.tools, ['read', 'propose']);
  await f.propose('Discard');
  assert.deepEqual(f.tools, ['read', 'write']);
});

test('restoring plan tools keeps live MCP and newly registered extension tools, not other planning selections', async () => {
  const f = fixture({ transport: 'bash' });
  const originalMounts = f.mounted;
  await f.toggle(true);
  f.registerTool('mcp__new');
  f.registerTool('late_extension');
  await f.session.setActiveToolPresentation(
    ['read', 'bash', 'task', 'write', 'existing_extension', 'mcp__new', 'late_extension'],
    ['mcp__new', 'late_extension'],
  );
  await f.toggle(false);
  assert.deepEqual(f.tools, ['read', 'bash', 'task', 'mcp__new', 'late_extension']);
  assert.deepEqual(f.mounted, [...originalMounts, 'mcp__new', 'late_extension']);
});

test('run approval restores tool commands and makes the durable plan readable on the execution turn', async () => {
  const f = fixture({ transport: 'bash', initialTools: ['bash', 'task'] });
  await f.toggle(true);
  await f.propose('Approve and run', 'default: Execution');
  await f.event('agent_end');
  assert.equal(f.state, undefined);
  assert.deepEqual(f.tools, ['bash', 'task', 'read']);
  assert.deepEqual(f.mounted, ['task']);
  assert.equal(f.implementations.length, 1);
  assert.equal(f.ctx.sessionManager.buildSessionContext().modeData.approvedPlanFilePath, 'local://PLAN.md');
});

test('clearing context drops deferred approval without losing the active plan tool snapshot', async () => {
  const f = fixture({ transport: 'direct' });
  await f.toggle(true);
  f.session.isStreaming = true;
  await f.propose('Approve and run', 'default: Execution');
  await f.event('session_clear');
  await f.event('agent_end');
  assert.equal(f.implementations.length, 0);
  assert.equal(f.state.enabled, true);
  assert.ok(f.tools.includes('propose'));
  await f.propose('Discard');
  assert.deepEqual(f.tools, ['read', 'mcp__lookup']);
});

test('same-model planning changes only explicitly configured reasoning', async () => {
  for (const explicit of [false, true]) {
    const f = fixture({ plan: { model: base, thinkingLevel: 'high', explicitThinkingLevel: explicit } });
    await f.toggle(true);
    assert.equal(f.thinking, explicit ? 'high' : 'medium');
    assert.equal(f.modelHistory.length, 0);
    await f.toggle(false);
    assert.equal(f.thinking, 'medium');
  }
});

test('inherited same-model reasoning is restored on exit and discard, including streaming', async () => {
  for (const streaming of [false, true]) {
    for (const exit of ['toggle', 'Discard']) {
      const f = fixture({ plan: { model: base, thinkingLevel: 'high', explicitThinkingLevel: true } });
      f.session.setThinkingLevel(undefined);
      f.session.isStreaming = streaming;
      await f.toggle(true);
      assert.equal(f.thinking, 'high');
      await f.toggle(true);
      if (exit === 'toggle') await f.toggle(false);
      else await f.propose(exit);
      assert.equal(f.state, undefined);
      assert.equal(f.session.model.id, 'execution');
      assert.equal(f.thinking, undefined);
      assert.deepEqual(f.tools, ['read', 'mcp__lookup']);
      f.session.isStreaming = false;
      await f.event('agent_end');
      assert.equal(f.thinking, undefined);
      assert.equal(f.modelHistory.length, 0);
    }
  }
});

test('missing planner reasoning does not override configured or inherited same-model reasoning', async () => {
  for (const original of [undefined, 'medium', 'auto']) {
    const f = fixture({ plan: { model: base, explicitThinkingLevel: true } });
    f.session.setThinkingLevel(original);
    await f.toggle(true);
    assert.equal(f.thinking, original);
    await f.toggle(false);
    assert.equal(f.thinking, original);
  }
});

test('same-model run and compact approval restore inherited reasoning before execution', async () => {
  for (const approval of ['Approve and run', 'Approve and compact context']) {
    const f = fixture({ plan: { model: base, thinkingLevel: 'high', explicitThinkingLevel: true } });
    f.session.setThinkingLevel(undefined);
    await f.toggle(true);
    f.setCompact(async () => assert.equal(f.thinking, 'high'));
    f.session.isStreaming = true;
    await f.propose(approval, 'default: Execution');
    assert.equal(f.thinking, 'high');
    await f.event('agent_end', { willContinue: true });
    assert.equal(f.thinking, 'high');
    assert.equal(f.messages.length, 0);
    await f.event('agent_end', { willContinue: false });
    assert.equal(f.state, undefined);
    assert.equal(f.session.model.id, 'execution');
    assert.equal(f.thinking, undefined);
    assert.equal(f.messages.length, 1);
    if (approval === 'Approve and run') {
      assert.deepEqual(f.implementations, [{ model: 'execution', thinking: undefined, options: { synthetic: true } }]);
    } else {
      assert.equal(f.compactCalls, 1);
    }
    await f.event('agent_end');
    assert.equal(f.thinking, undefined);
    assert.equal(f.messages.length, 1);
  }
});

test('an explicit same-model executor override supersedes inherited pre-plan reasoning', async () => {
  for (const approval of ['Approve and run', 'Approve and compact context']) {
    const f = fixture({ plan: { model: base, thinkingLevel: 'low', explicitThinkingLevel: true } });
    f.session.setThinkingLevel(undefined);
    await f.toggle(true);
    assert.equal(f.thinking, 'low');
    await f.propose(approval, 'slow: Execution (high)');
    await f.event('agent_end');
    assert.equal(f.session.model.id, 'execution');
    assert.equal(f.thinking, 'high');
    assert.equal(f.messages.length, 1);
  }
});

test('cancelled same-model compaction restores inherited reasoning without starting execution', async () => {
  const f = fixture({ plan: { model: base, thinkingLevel: 'high', explicitThinkingLevel: true } });
  f.session.setThinkingLevel(undefined);
  await f.toggle(true);
  f.setCompact(async () => { throw new Error('compaction cancelled'); });
  await f.propose('Approve and compact context', 'default: Execution');
  await f.event('agent_end');
  assert.equal(f.state, undefined);
  assert.equal(f.thinking, undefined);
  assert.equal(f.messages.length, 0);
});

test('deferred model restoration retains an explicitly unset reasoning snapshot', async () => {
  const f = fixture();
  f.session.setThinkingLevel(undefined);
  await f.toggle(true);
  assert.equal(f.session.model.id, 'planning');
  assert.equal(f.thinking, 'high');
  f.session.isStreaming = true;
  await f.propose('Discard');
  assert.equal(f.state, undefined);
  assert.equal(f.session.model.id, 'planning');
  assert.equal(f.thinking, 'high');
  f.session.isStreaming = false;
  await f.event('agent_end', { willContinue: true });
  assert.equal(f.session.model.id, 'planning');
  await f.event('agent_end', { willContinue: false });
  assert.equal(f.session.model.id, 'execution');
  assert.equal(f.thinking, undefined);
  assert.deepEqual(f.modelHistory, [
    { id: 'planning', thinking: 'high' },
    { id: 'execution', thinking: 'high' },
  ]);
  await f.event('agent_end');
  assert.equal(f.thinking, undefined);
  assert.equal(f.modelHistory.length, 2);
});

test('inherited reasoning survives cancellation of a deferred planner switch', async () => {
  const f = fixture();
  f.session.setThinkingLevel(undefined);
  f.session.isStreaming = true;
  await f.toggle(true);
  await f.toggle(false);
  await f.event('agent_end');
  assert.equal(f.state, undefined);
  assert.equal(f.session.model.id, 'execution');
  assert.equal(f.thinking, undefined);
  assert.equal(f.modelHistory.length, 0);
});

test('streaming enter waits for terminal agent_end, not a continuing boundary', async () => {
  const f = fixture();
  f.session.isStreaming = true;
  await f.toggle(true);
  assert.equal(f.session.model.id, 'execution');
  f.session.isStreaming = false;
  await f.event('agent_end', { willContinue: true });
  assert.equal(f.session.model.id, 'execution');
  await f.event('agent_end', { willContinue: false });
  assert.equal(f.session.model.id, 'planning');
  await f.toggle(false);
  assert.equal(f.thinking, 'medium');
});

test('exit before deferred plan switch removes the stale pending switch', async () => {
  const f = fixture();
  f.session.isStreaming = true;
  await f.toggle(true);
  await f.toggle(false);
  await f.event('agent_end');
  assert.equal(f.session.model.id, 'execution');
  assert.equal(f.thinking, 'medium');
});

test('approval offers configured execution cycle with default role first and preserves implicit original thinking', async () => {
  const f = fixture();
  f.setRoleOrder(['slow', 'default', 'smol']);
  await f.toggle(true);
  await f.propose('Approve and run', (choices) => {
    assert.deepEqual(choices, ['default: Execution', 'smol: Fast (low)', 'slow: Execution (high)']);
    return choices[0];
  });
  assert.equal(f.messages.length, 0);
  await f.event('agent_end');
  assert.equal(f.state, undefined);
  assert.equal(f.session.model.id, 'execution');
  assert.equal(f.thinking, 'medium');
});

test('explicit same-model execution reasoning is honored rather than restored over', async () => {
  const f = fixture();
  await f.toggle(true);
  await f.propose('Approve and run', 'slow: Execution (high)');
  await f.event('agent_end');
  assert.equal(f.session.model.id, 'execution');
  assert.equal(f.thinking, 'high');
});

test('execution-model dialog cancellation and keep/discard choices retain native model semantics', async () => {
  const f = fixture();
  await f.toggle(true);
  await f.propose('Approve and run', undefined);
  assert.equal(f.state.enabled, true);
  assert.equal(f.session.model.id, 'planning');
  await f.propose('Keep planning');
  assert.equal(f.state.enabled, true);
  await f.propose('Discard');
  assert.equal(f.state, undefined);
  assert.equal(f.session.model.id, 'execution');
  assert.equal(f.thinking, 'medium');
});

test('streaming approval switches selected execution role only at terminal boundary', async () => {
  const f = fixture();
  await f.toggle(true);
  f.session.isStreaming = true;
  await f.propose('Approve and run', 'smol: Fast (low)');
  assert.equal(f.session.model.id, 'planning');
  f.session.isStreaming = false;
  await f.event('agent_end', { willContinue: true });
  assert.equal(f.session.model.id, 'planning');
  await f.event('agent_end', { willContinue: false });
  assert.equal(f.session.model.id, 'fast');
  assert.equal(f.thinking, 'low');
  assert.deepEqual(f.implementations, [{ model: 'fast', thinking: 'low', options: { synthetic: true } }]);
  await f.event('agent_end');
  assert.equal(f.implementations.length, 1);
});

test('failed selected execution switch retains original executor after streaming approval', async () => {
  const f = fixture();
  await f.toggle(true);
  f.session.isStreaming = true;
  f.session.applyRoleModel = async () => { throw new Error('provider unavailable'); };
  await f.propose('Approve and run', 'smol: Fast (low)');
  f.session.isStreaming = false;
  await f.event('agent_end');
  assert.equal(f.session.model.id, 'execution');
  assert.equal(f.thinking, 'medium');
  assert.ok(f.notices.some((notice) => /provider unavailable/.test(notice)));
  assert.equal(f.implementations.length, 0);
});

test('failed plan model switch warns and leaves a functional planning session that exits cleanly', async () => {
  const f = fixture();
  const setModel = f.session.setModelTemporary;
  f.session.setModelTemporary = async () => { throw new Error('no auth'); };
  assert.equal((await f.toggle(true)).enabled, true);
  assert.equal(f.session.model.id, 'execution');
  assert.ok(f.notices.some((notice) => /no auth/.test(notice)));
  f.session.setModelTemporary = setModel;
  await f.toggle(false);
  assert.equal(f.state, undefined);
  assert.equal(f.thinking, 'medium');
});

test('failed exit rolls plan state/tools/model back and permits a later successful exit', async () => {
  const f = fixture();
  await f.toggle(true);
  const setModel = f.session.setModelTemporary;
  f.session.setModelTemporary = async () => { throw new Error('restore failed'); };
  assert.equal((await f.toggle(false)).ok, false);
  assert.equal(f.state.enabled, true);
  assert.equal(f.session.model.id, 'planning');
  assert.ok(f.tools.includes('write'));
  assert.equal(f.hasProposal, true);
  f.session.setModelTemporary = setModel;
  await f.toggle(false);
  assert.equal(f.session.model.id, 'execution');
  assert.equal(f.thinking, 'medium');
});

test('compact approval retains planning model for compaction, restores execution, and then dispatches', async () => {
  const f = fixture({ transport: 'direct' });
  await f.toggle(true);
  f.setCompact(async ({ readerModel }) => {
    assert.equal(readerModel, fast, 'the model that will execute must be able to read the native summary');
    assert.equal(f.session.model.id, 'planning');
    assert.equal(f.thinking, 'high');
  });
  await f.propose('Approve and compact context', 'smol: Fast (low)');
  assert.deepEqual(f.tools, ['read', 'mcp__lookup']);
  assert.equal(f.ctx.sessionManager.buildSessionContext().modeData.approvedPlanFilePath, 'local://PLAN.md');
  await f.event('agent_end', { willContinue: true });
  assert.equal(f.compactCalls, 0);
  await f.event('agent_end', { willContinue: false });
  assert.equal(f.compactCalls, 1);
  assert.equal(f.session.model.id, 'fast');
  assert.equal(f.messages.length, 1);
});

test('cancelled compact restores original thinking but does not dispatch execution', async () => {
  const f = fixture();
  await f.toggle(true);
  f.setCompact(async () => { throw new Error('compaction cancelled'); });
  await f.propose('Approve and compact context', 'default: Execution');
  await f.event('agent_end');
  assert.equal(f.session.model.id, 'execution');
  assert.equal(f.thinking, 'medium');
  assert.equal(f.messages.length, 0);
});

test('failed compact retains planning model and still dispatches, matching native restoration', async () => {
  const f = fixture();
  await f.toggle(true);
  f.setCompact(async () => { throw new Error('summarizer provider failed'); });
  await f.propose('Approve and compact context', 'default: Execution');
  await f.event('agent_end');
  assert.equal(f.session.model.id, 'planning');
  assert.equal(f.messages.length, 1);
});

test('tree lifecycle preserves destination journal model and invalidates stale deferred work', async () => {
  const f = fixture();
  await f.toggle(true);
  await f.propose('Approve and compact context', 'default: Execution');
  f.session.model = fast;
  f.session.setThinkingLevel('low');
  f.setContext({ mode: 'none', models: { default: 'local/fast' } });
  await f.event('session_tree');
  await f.event('agent_end');
  assert.equal(f.session.model.id, 'fast');
  assert.equal(f.compactCalls, 0);
  assert.equal(f.messages.length, 0);
});

test('resumed plan uses restored journal model without a second role-model assignment', async () => {
  const f = fixture();
  await f.toggle(true);
  f.session.model = fast;
  f.session.setThinkingLevel('low');
  f.setContext({ mode: 'plan', modeData: { planFilePath: 'local://other-plan.md' }, models: { temporary: 'local/fast' } });
  await f.event('session_switch');
  assert.equal(f.state.enabled, true);
  assert.equal(f.state.planFilePath, 'local://other-plan.md');
  assert.equal(f.session.model.id, 'fast');
  await f.toggle(false);
  assert.equal(f.session.model.id, 'fast');
  assert.equal(f.thinking, 'low');
});

test('a reopened plan restores the journaled model and reasoning without reapplying the plan role', async () => {
  for (const [action, reasoning] of [['exit', 'auto'], ['discard', undefined], ['run', 'inherit'], ['compact', 'off']]) {
    const f = fixture({ transport: 'direct' });
    f.session.model = planner;
    f.session.setThinkingLevel('high');
    f.setContext({
      mode: 'plan', models: { temporary: 'local/planning' },
      modeData: { planFilePath: 'local://PLAN.md', prePlanModelIdentity: 'local/execution', prePlanThinkingLevel: reasoning },
    });
    await f.event('session_start');
    assert.equal(f.session.model, planner);
    assert.equal(f.thinking, 'high');
    if (action === 'exit') await f.toggle(false);
    else if (action === 'discard') await f.propose('Discard');
    else {
      await f.propose(action === 'run' ? 'Approve and run' : 'Approve and compact context', 'default: Execution');
      await f.event('agent_end');
      assert.equal(f.messages.length, 1);
    }
    assert.equal(f.session.model, base, action);
    assert.equal(f.thinking, reasoning, action);
  }
});

test('the pre-plan journal preserves a routed model across edits and a child respawn', async () => {
  const baseRow = { provider: 'openrouter', id: 'org/model', name: 'Provider model', compat: { supportsStrictMode: true } };
  const routed = { ...baseRow, id: 'org/model:nitro', compat: { ...baseRow.compat, openRouterRouting: { only: ['google-vertex/global/flex'] } } };
  const plan = { ...routed, compat: { openRouterRouting: { only: ['anthropic'] } } };
  const original = fixture({ plan: { model: plan }, transport: 'direct' });
  original.session.model = routed;
  original.session.setThinkingLevel('auto');
  await original.toggle(true);
  assert.equal(original.session.model, plan, 'a change of upstream is a model switch');
  original.session.preparePlanForReview = async () => ({ details: { planFilePath: 'local://REVISED.md' } });
  await original.propose('Keep planning');
  const saved = original.ctx.sessionManager.buildSessionContext();
  assert.deepEqual(saved.modeData, {
    planFilePath: 'local://REVISED.md', prePlanModelIdentity: 'openrouter/org/model:nitro@google-vertex/global/flex',
    prePlanThinkingLevel: 'auto',
  });

  const reopened = fixture({ transport: 'direct' });
  reopened.session.model = { ...routed, compat: { openRouterRouting: { only: ['another-route'] } } };
  reopened.session.modelRegistry.getAvailable = () => [baseRow];
  reopened.setContext(saved);
  await reopened.event('session_start');
  assert.equal(reopened.state.planFilePath, 'local://REVISED.md');
  await reopened.toggle(false);
  assert.equal(reopened.session.model.id, routed.id);
  assert.deepEqual(reopened.session.model.compat, routed.compat);
  assert.deepEqual(reopened.session.model.compatConfig.openRouterRouting.only, ['google-vertex/global/flex']);
  assert.equal(reopened.thinking, 'auto');
  assert.equal(baseRow.compat.openRouterRouting, undefined, 'the registry row must not be mutated');
});

test('an unavailable native pre-plan identity stays journaled but never switches to another model', async () => {
  const f = fixture({ transport: 'direct' });
  const identity = 'openrouter/org/other@upstream';
  f.session.model = planner;
  f.session.setThinkingLevel('high');
  f.setContext({
    mode: 'plan', models: { temporary: 'local/planning' },
    modeData: { planFilePath: 'local://PLAN.md', prePlanModelIdentity: identity, prePlanThinkingLevel: 'auto' },
  });
  await f.event('session_start');
  f.session.preparePlanForReview = async () => ({ details: { planFilePath: 'local://REVISED.md' } });
  await f.propose('Keep planning');
  assert.deepEqual(f.ctx.sessionManager.buildSessionContext().modeData, {
    planFilePath: 'local://REVISED.md', prePlanModelIdentity: identity, prePlanThinkingLevel: 'auto',
  });
  await f.toggle(false);
  assert.equal(f.session.model, planner);
  assert.equal(f.thinking, 'high');
});

test('streams leaving plan mode hold the queue across tool and model restoration on omp 19', async () => {
  const f = fixture({ transport: 'direct' });
  await f.toggle(true);
  delete f.session.runModeExitTeardown;
  f.session.isStreaming = true;
  let queuedRun;
  let paused = false;
  f.session.withQueueDrainPaused = async (teardown) => {
    paused = true;
    await teardown();
    paused = false;
    queuedRun = { model: f.session.model, tools: f.tools };
  };
  f.session.abort = async () => {
    assert.equal(paused, true, 'aborting without holding the queue can run input with planning tools');
    f.session.isStreaming = false;
  };
  await f.toggle(false);
  assert.deepEqual(queuedRun, { model: base, tools: ['read', 'mcp__lookup'] });
});

test('plan.enabled blocks new plans and clears a journaled active or paused plan', async () => {
  for (const mode of ['plan', 'plan_paused']) {
    const f = fixture();
    f.setPlanEnabled(false);
    assert.equal((await f.toggle(true)).ok, false);
    assert.deepEqual(f.tools, ['read', 'mcp__lookup']);
    f.setContext({ mode, modeData: { planFilePath: 'local://PLAN.md' }, models: {} });
    await f.event('session_start');
    assert.equal(f.state, undefined);
    assert.equal(f.ctx.sessionManager.buildSessionContext().mode, 'none');
  }
});

test('unsupported native model APIs refuse before changing tools or mode', async () => {
  const f = fixture();
  delete f.session.resolveRoleModelWithThinking;
  assert.equal((await f.toggle(true)).ok, false);
  assert.equal(f.state, undefined);
  assert.deepEqual(f.tools, ['read', 'mcp__lookup']);
  assert.equal(f.session.model.id, 'execution');
});

test('same-model explicit planning reasoning applies during streaming and still restores once', async () => {
  const f = fixture({ plan: { model: base, thinkingLevel: 'high', explicitThinkingLevel: true } });
  f.session.isStreaming = true;
  await f.toggle(true);
  assert.equal(f.thinking, 'high');
  await f.toggle(true);
  await f.toggle(false);
  assert.equal(f.thinking, 'medium');
  assert.equal(f.modelHistory.length, 0);
});

test('execution cycle without default prefers the native current index', async () => {
  const f = fixture();
  f.setRoleOrder(['smol', 'slow']);
  const cycle = f.session.getRoleModelCycle;
  f.session.getRoleModelCycle = (roles) => ({ ...cycle(roles), currentIndex: 1 });
  await f.toggle(true);
  await f.propose('Approve and run', (choices) => {
    assert.equal(choices[0], 'slow: Execution (high)');
    return choices[0];
  });
  await f.event('agent_end');
  assert.equal(f.session.model.id, 'execution');
  assert.equal(f.thinking, 'high');
});

test('tool restoration failure preserves planning model, approval handler, and plan tools', async () => {
  const f = fixture();
  await f.toggle(true);
  const restore = f.session.restoreNonMCPToolPresentation;
  f.session.restoreNonMCPToolPresentation = async () => { throw new Error('tool restore failed'); };
  assert.equal((await f.toggle(false)).ok, false);
  assert.equal(f.state.enabled, true);
  assert.equal(f.session.model.id, 'planning');
  assert.equal(f.thinking, 'high');
  assert.equal(f.hasProposal, true);
  assert.ok(f.tools.includes('write'));
  f.session.restoreNonMCPToolPresentation = restore;
  await f.toggle(false);
  assert.equal(f.session.model.id, 'execution');
});

test('failed streaming plan-context delivery rolls back tools and mode before returning an error', async () => {
  const f = fixture();
  f.session.isStreaming = true;
  f.session.sendPlanModeContext = async () => { throw new Error('steer failed'); };
  assert.equal((await f.toggle(true)).ok, false);
  assert.equal(f.state, undefined);
  assert.equal(f.hasProposal, false);
  assert.equal(f.session.model.id, 'execution');
  assert.deepEqual(f.tools, ['read', 'mcp__lookup']);
});

async function freshFixture(t, options) {
  const f = fixture(options);
  f.session.queuedMessageCount = 0;
  const root = await mkdtemp(join(tmpdir(), 'pulse-fresh-plan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'planning.jsonl');
  const destination = join(root, 'implementation.jsonl');
  const original = 'Planning discussion with an intentionally rejected alternative.\n';
  const plan = '# Approved plan\nImplement the chosen design.\n';
  await writeFile(source, original);
  await mkdir(join(source + '.artifacts', 'local'), { recursive: true });
  await writeFile(join(source + '.artifacts', 'local', 'PLAN.md'), plan);
  await writeFile(join(source + '.artifacts', 'local', 'research.txt'), 'durable research');
  let current = source;
  const transitions = [];
  const dispatched = [];
  let newCalls = 0;
  let newImpl = async () => true;
  let support = true;
  let done;
  const finished = new Promise(resolve => { done = resolve; });
  Object.assign(f.ctx.sessionManager, {
    getSessionFile: () => current,
    getArtifactsDir: () => current + '.artifacts',
    getCwd: () => root,
    appendCustomEntry() { },
  });
  f.ctx.ui.confirm = async (title, message) => {
    assert.equal(title, 'omp-pulse-plan-transition');
    const request = JSON.parse(message.slice('omp-pulse:'.length));
    transitions.push(request);
    if (request.phase === 'finish') done();
    return support;
  };
  f.session.newSession = async options => {
    newCalls++;
    if (!await newImpl()) return false;
    current = join(options?.sessionDir ?? join(root, 'native-default'), 'implementation.jsonl');
    await mkdir(dirname(current), { recursive: true });
    await writeFile(current, '{"type":"session"}\n');
    await mkdir(current + '.artifacts', { recursive: true });
    await f.event('session_switch', { reason: 'new', previousSessionFile: source });
    return true;
  };
  f.session.switchSession = async path => {
    current = path;
    await f.event('session_switch', { reason: 'resume' });
    return true;
  };
  f.session.markPlanInternalAbortPending = () => { };
  f.session.clearPlanInternalAbortPending = () => { };
  f.session.markPlanReferenceSent = () => { };
  f.session.prompt = async (text, options) => {
    dispatched.push({ text, options, path: current, model: f.session.model.id, thinking: f.thinking });
  };
  f.session.abort = async () => {
    f.session.isStreaming = false;
    await f.event('agent_end');
  };
  return {
    ...f, source, destination, original, plan, transitions, dispatched, finished,
    current: () => current, newCalls: () => newCalls,
    support(value) { support = value; },
    setNew(fn) { newImpl = fn; },
  };
}

test('fresh approval carries durable plan/artifacts into a distinct context exactly once with selected executor', async t => {
  const f = await freshFixture(t, { transport: 'bash' });
  await f.toggle(true);
  f.session.isStreaming = true;
  await f.propose('Approve with fresh context', 'smol: Fast (low)');
  await f.finished;
  await settle();
  assert.equal(f.current(), f.destination);
  assert.equal(await readFile(f.source, 'utf8'), f.original);
  assert.equal(await readFile(join(f.source + '.artifacts', 'local', 'PLAN.md'), 'utf8'), f.plan);
  assert.equal(await readFile(join(f.destination + '.artifacts', 'local', 'PLAN.md'), 'utf8'), f.plan);
  assert.equal(await readFile(join(f.destination + '.artifacts', 'local', 'research.txt'), 'utf8'), 'durable research');
  assert.equal(f.dispatched.length, 1);
  assert.equal(f.dispatched[0].path, f.destination);
  assert.equal(f.dispatched[0].model, 'fast');
  assert.equal(f.dispatched[0].thinking, 'low');
  assert.deepEqual(f.session.getEnabledToolNames(), ['read', 'bash', 'task', 'mcp__lookup']);
  assert.deepEqual(f.session.getMountedToolCommandNames(), ['task']);
  assert.equal(f.ctx.sessionManager.buildSessionContext().modeData.approvedPlanFilePath, 'local://PLAN.md');
  assert.ok(f.dispatched[0].text.includes(f.plan));
  assert.ok(!f.dispatched[0].text.includes('rejected alternative'));
  await f.event('agent_end');
  assert.equal(f.dispatched.length, 1);
});

test('fresh same-model approval restores inherited reasoning unless a new executor override is selected', async t => {
  for (const execution of ['default: Execution', 'slow: Execution (high)']) {
    const f = await freshFixture(t, {
      plan: { model: base, thinkingLevel: 'low', explicitThinkingLevel: true },
    });
    f.session.setThinkingLevel(undefined);
    await f.toggle(true);
    assert.equal(f.session.configuredThinkingLevel(), 'low');
    f.session.isStreaming = true;
    await f.propose('Approve with fresh context', execution);
    await f.finished;
    await settle();
    assert.equal(f.current(), f.destination);
    assert.equal(f.dispatched.length, 1);
    assert.equal(f.dispatched[0].model, 'execution');
    assert.equal(f.dispatched[0].thinking, execution === 'default: Execution' ? undefined : 'high');
    assert.equal(f.session.configuredThinkingLevel(), f.dispatched[0].thinking);
    assert.equal(await readFile(f.source, 'utf8'), f.original);
  }
});

test('fresh selection cancellation and unavailable native/daemon capabilities do not create a session', async t => {
  const f = await freshFixture(t);
  await f.toggle(true);
  await f.propose('Approve with fresh context', undefined);
  assert.equal(f.newCalls(), 0);
  assert.equal(f.session.getPlanModeState().enabled, true);
  f.support(false);
  await assert.rejects(f.propose('Approve with fresh context', 'smol: Fast (low)'), /daemon cannot safely follow/);
  f.support(true);
  f.session.newSession = undefined;
  await assert.rejects(f.propose('Approve with fresh context', 'smol: Fast (low)'), /omp version/);
  assert.equal(f.newCalls(), 0);
  assert.equal(f.dispatched.length, 0);
  assert.equal(await readFile(f.source, 'utf8'), f.original);
});

test('native new-session cancellation retains planning and never dispatches work', async t => {
  const f = await freshFixture(t);
  f.setNew(async () => false);
  await f.toggle(true);
  f.session.isStreaming = true;
  await f.propose('Approve with fresh context', 'smol: Fast (low)');
  await f.finished;
  await settle();
  assert.equal(f.current(), f.source);
  assert.equal(f.session.getPlanModeState().enabled, true);
  assert.equal(f.dispatched.length, 0);
  assert.equal(f.transitions.at(-1).to, f.source);
});

test('failed fresh executor switch returns to retained planning without dispatch', async t => {
  const f = await freshFixture(t, { transport: 'direct' });
  await f.toggle(true);
  f.session.applyRoleModel = async () => { throw new Error('executor unavailable'); };
  f.session.isStreaming = true;
  await f.propose('Approve with fresh context', 'smol: Fast (low)');
  await f.finished;
  await settle();
  assert.equal(f.current(), f.source);
  assert.equal(f.session.getPlanModeState().enabled, true);
  assert.equal(f.session.model.id, 'planning');
  assert.equal(f.dispatched.length, 0);
  assert.ok(f.session.getEnabledToolNames().includes('propose'));
  assert.equal(await readFile(f.source, 'utf8'), f.original);
  assert.ok(f.notices.some(notice => /executor unavailable/.test(notice)));
});

test('fresh approval refuses queued user messages instead of dropping them during newSession', async t => {
  const f = await freshFixture(t);
  await f.toggle(true);
  f.session.queuedMessageCount = 1;
  await assert.rejects(f.propose('Approve with fresh context', 'smol: Fast (low)'), /queued messages/);
  assert.equal(f.current(), f.source);
  assert.equal(f.newCalls(), 0);
  assert.equal(f.dispatched.length, 0);
  assert.equal(f.session.queuedMessageCount, 1);
});

test('keep-context implementation waits for native abort cleanup before selected model and reasoning dispatch', async () => {
  const f = fixture();
  await f.toggle(true);
  let release;
  const cleanup = new Promise(resolve => { release = resolve; });
  let stopping = false;
  f.session.abort = async () => {
    stopping = true;
    f.session.isStreaming = false;
    await cleanup;
    f.session.setThinkingLevel('medium');
  };
  f.session.isStreaming = true;
  await f.propose('Approve and run', 'smol: Fast (low)');
  assert.equal(stopping, true, 'the planner loop is interrupted before the proposal returns');
  await f.event('agent_end');
  assert.equal(f.implementations.length, 0, 'idle alone is not completion of native abort cleanup');
  release();
  await settle();
  assert.deepEqual(f.implementations, [{ model: 'fast', thinking: 'low', options: { synthetic: true } }]);
  assert.equal(f.thinking, 'low');
});

for (const choice of ['Approve and run', 'Approve and compact context', 'Discard'])
  for (const change of ['lifecycle', 'session file']) test(`${choice} rejects a changed ${change} before touching the destination plan`, async () => {
    const f = fixture();
    let source = '/planning.jsonl';
    f.ctx.sessionManager.getSessionFile = () => source;
    await f.toggle(true);
    const changeSession = async () => {
      if (change === 'lifecycle') {
        f.setContext({ mode: 'none', models: {} });
        await f.event('session_tree');
        await f.toggle(true);
      } else {
        source = '/destination.jsonl';
      }
      return choice === 'Discard' ? choice : 'smol: Fast (low)';
    };
    const answers = choice === 'Discard' ? [changeSession] : [choice, changeSession];
    await assert.rejects(f.propose(...answers), /planning session changed/);
    assert.equal(f.session.getPlanModeState().enabled, true);
    assert.equal(f.session.model.id, 'planning');
    assert.equal(f.hasProposal, true);
    assert.ok(f.tools.includes('write'));
    await f.event('agent_end');
    assert.equal(f.compactCalls, 0);
    assert.equal(f.messages.length, 0);
    assert.equal(f.implementations.length, 0);
  });

test('plan mode restored after a switch is journaled again once omp 19.8 has ended its own', async () => {
  const f = fixture({ transport: 'direct' });
  const journal = [];
  const append = f.ctx.sessionManager.appendModeChange;
  f.ctx.sessionManager.appendModeChange = (mode, data) => { journal.push([mode, data?.planFilePath]); append(mode, data); };
  let settle;
  f.session.waitForSessionTransition = () => new Promise((resolve) => { settle = resolve; });
  f.setContext({ mode: 'plan', modeData: { planFilePath: 'local://CHECK.md' } });
  await f.event('session_switch');
  assert.equal(f.state.enabled, true);
  // omp's RpcPlanController.reconcileSessionSwitch, still inside the transition.
  f.ctx.sessionManager.appendModeChange('none');
  settle();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(journal, [['none', undefined], ['plan', 'local://CHECK.md']]);
  assert.equal(f.state.enabled, true);

  // An omp that leaves the journal alone gets no second record, and a plan
  // mode the user left meanwhile stays left.
  await f.event('session_switch');
  settle();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(journal.length, 2);
  await f.event('session_switch');
  await f.toggle(false);
  settle();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(journal.at(-1)[0], 'none');
});
