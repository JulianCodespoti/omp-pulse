import test from 'node:test';
import assert from 'node:assert/strict';
import install, { planModelIdentity, resolvePlanModelIdentity } from '../omp-pulse-child.ts';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

const base = { provider: 'local', id: 'execution', name: 'Execution' };
const planner = { provider: 'local', id: 'planning', name: 'Planning' };
const fast = { provider: 'local', id: 'fast', name: 'Fast' };
const settle = () => new Promise((resolve) => setTimeout(resolve, 15));

// `api: 'legacy'` is the omp 18.x surface (xd:// devices, runModeExitTeardown);
// `api: 'current'` is 19.4.1's (tool commands, withQueueDrainPaused, registered names).
function fixture({
  plan = { model: planner, thinkingLevel: 'high', explicitThinkingLevel: true }, api = 'legacy', planEnabled, hasWrite = true,
  initialTools = ['read', 'mcp__lookup'], model: initialModel = base, thinking: initialThinking = 'medium', registry = [base, planner, fast], scoped,
} = {}) {
  const commands = new Map();
  const events = new Map();
  const answers = [];
  const dialogs = [];
  const notices = [];
  const messages = [];
  const implementations = [];
  const modelHistory = [];
  const modeChanges = [];
  const restores = [];
  const compactOptions = [];
  let state;
  let proposal;
  let tools = [...initialTools];
  let mounted = ['task'];
  let thinking = initialThinking;
  let context = { mode: 'none', models: {} };
  let compactImpl = async () => {};
  let compactCalls = 0;
  let roleOrder;
  const session = {
    model: initialModel,
    modelRegistry: { getAvailable: () => registry },
    ...(scoped ? { scopedModels: scoped } : {}),
    isStreaming: false,
    settings: { rawValue: ({ segments }) => {
      const id = segments.join('.');
      return id === 'cycleOrder' ? roleOrder : id === 'plan.enabled' ? planEnabled : undefined;
    } },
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
    setPlanReferencePath() {},
    getEnabledToolNames: () => tools,
    ...(api === 'legacy'
      ? { getMountedXdevToolNames: () => mounted, async runModeExitTeardown(fn) { await fn(); } }
      : {
        getMountedToolCommandNames: () => mounted,
        getAllToolNames: () => ['read', 'write', 'task', 'mcp__lookup'],
        async withQueueDrainPaused(fn) { await fn(); },
      }),
    hasBuiltInTool: (name) => hasWrite && name === 'write',
    async setActiveToolsByName(names) { tools = names; },
    async setActiveToolPresentation(enabled, mounts) { tools = enabled; mounted = mounts; },
    async restoreNonMCPToolPresentation(enabled, mounts, registered) {
      restores.push({ enabled, mounts, registered });
      tools = [...enabled, 'mcp__lookup']; mounted = mounts;
    },
    async sendPlanModeContext() {},
    async abort() { session.isStreaming = false; },
    markPlanInternalAbortPending() {},
    clearPlanInternalAbortPending() {},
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
      appendModeChange(mode, data) { modeChanges.push({ mode, data }); context = { ...context, mode, modeData: data }; },
      buildSessionContext: () => context,
      async flush() {},
    },
    async compact(options) { compactCalls++; compactOptions.push(options); await compactImpl(); },
  };
  let reply;
  install({
    pi: { AgentRegistry: { global: () => ({ get: () => ({ session }) }) } },
    on(name, handler) { events.set(name, handler); },
    registerCommand(name, command) { commands.set(name, command); },
    sendUserMessage(message) { messages.push(message); },
  });
  return {
    session, ctx, answers, dialogs, notices, messages, modelHistory, implementations, modeChanges, restores,
    get mounted() { return mounted; },
    get state() { return state; }, get tools() { return tools; }, get thinking() { return thinking; },
    get compactCalls() { return compactCalls; }, compactOptions, get hasProposal() { return typeof proposal === 'function'; },
    setContext(value) { context = value; }, setRoleOrder(value) { roleOrder = value; },
    setCompact(fn) { compactImpl = fn; },
    async toggle(enabled) { await commands.get('pulse-plan').handler(`r1 ${JSON.stringify({ enabled })}`, ctx); return reply; },
    async propose(...choices) { answers.push(...choices); return proposal('Ship it'); },
    async event(name, event = {}) { await events.get(name)(event, ctx); await settle(); },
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
  const f = fixture();
  await f.toggle(true);
  f.setCompact(async () => {
    assert.equal(f.session.model.id, 'planning');
    assert.equal(f.thinking, 'high');
  });
  await f.propose('Approve and compact context', 'smol: Fast (low)');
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
    appendCustomEntry() {},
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
  f.session.markPlanInternalAbortPending = () => {};
  f.session.clearPlanInternalAbortPending = () => {};
  f.session.markPlanReferenceSent = () => {};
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
  const f = await freshFixture(t);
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
  const f = await freshFixture(t);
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

for (const api of ['legacy', 'current']) test(`plan tool presentation round-trips on the ${api} omp surface`, async () => {
  const f = fixture({ api });
  assert.equal((await f.toggle(true)).enabled, true);
  assert.ok(f.tools.includes('write'));
  assert.equal((await f.toggle(false)).enabled, false);
  // omp 19.1 needs the names registered at entry to tell late tools from the saved set.
  assert.deepEqual(f.restores, [{
    enabled: ['read'], mounts: ['task'],
    registered: api === 'current' ? ['read', 'write', 'task', 'mcp__lookup'] : undefined,
  }]);
  assert.deepEqual(f.mounted, ['task']);
});

test('mid-turn plan exit holds queued input through the omp 19 withQueueDrainPaused teardown', async () => {
  const f = fixture({ api: 'current' });
  await f.toggle(true);
  let held = 0;
  f.session.withQueueDrainPaused = async (teardown) => { held++; await teardown(); };
  f.session.isStreaming = true;
  assert.equal((await f.toggle(false)).enabled, false);
  assert.equal(held, 1);
  assert.equal(f.session.isStreaming, false, 'the live planning turn was interrupted');
  assert.equal(f.state, undefined);
});

test('a plan with no hold-queue teardown on the host refuses a mid-turn exit instead of leaving planning half-exited', async () => {
  const f = fixture({ api: 'current' });
  await f.toggle(true);
  delete f.session.withQueueDrainPaused;
  f.session.isStreaming = true;
  const reply = await f.toggle(false);
  assert.equal(reply.ok, false);
  assert.equal(f.state.enabled, true);
});

for (const approval of ['Approve and run', 'Approve and compact context']) test(`${approval} records the approved plan path for a respawned child and names the executor as compaction reader`, async () => {
  const f = fixture({ api: 'current', plan: { model: base, thinkingLevel: 'high', explicitThinkingLevel: true } });
  await f.toggle(true);
  f.session.isStreaming = true;
  await f.propose(approval, 'default: Execution');
  await f.event('agent_end', { willContinue: false });
  assert.deepEqual(f.modeChanges.at(-1), { mode: 'none', data: { approvedPlanFilePath: 'local://PLAN.md' } });
  if (approval === 'Approve and compact context') {
    assert.equal(f.compactOptions.length, 1);
    assert.equal(f.compactOptions[0].readerModel.id, 'execution');
    assert.equal(f.compactOptions[0].suppressContinuation, true);
  }
});

test('a plain exit or discard does not record an approval', async () => {
  const f = fixture({ api: 'current' });
  await f.toggle(true);
  await f.toggle(false);
  assert.deepEqual(f.modeChanges.at(-1), { mode: 'none', data: undefined });
});

test('an extension-provided write stays disabled while planning, as omp 19 does, and returns on exit', async () => {
  const f = fixture({ api: 'current', hasWrite: false, initialTools: ['read', 'write'] });
  assert.equal((await f.toggle(true)).enabled, true);
  assert.deepEqual(f.tools, ['read']);
  assert.ok(f.notices.some((message) => /extension/.test(message)));
  await f.toggle(false);
  assert.deepEqual(f.tools, ['read', 'write', 'mcp__lookup']);
});

test('hosts that cannot say whether write is built in keep the tool set unchanged', async () => {
  const f = fixture({ initialTools: ['read', 'write'] });
  delete f.session.hasBuiltInTool;
  await f.toggle(true);
  assert.deepEqual(f.tools, ['read', 'write']);
  assert.deepEqual(f.notices, []);
});

test('plan mode refuses to start while plan.enabled is off and clears a journaled plan, as omp does', async () => {
  const f = fixture({ api: 'current', planEnabled: false });
  const reply = await f.toggle(true);
  assert.equal(reply.ok, false);
  assert.match(reply.error, /plan\.enabled/);
  assert.equal(f.state, undefined);
  assert.deepEqual(f.tools, ['read', 'mcp__lookup']);
  f.setContext({ mode: 'plan', modeData: { planFilePath: 'local://PLAN.md' }, models: {} });
  await f.event('session_start');
  assert.equal(f.state, undefined);
  assert.deepEqual(f.modeChanges.at(-1), { mode: 'none', data: undefined });
});

test('fresh approval restores tools with the registered names and journals the approved plan in the new session', async t => {
  const f = await freshFixture(t, { api: 'current' });
  await f.toggle(true);
  f.session.isStreaming = true;
  await f.propose('Approve with fresh context', 'smol: Fast (low)');
  await f.finished;
  await settle();
  assert.equal(f.dispatched.length, 1);
  assert.deepEqual(f.restores.at(-1).registered, ['read', 'write', 'task', 'mcp__lookup']);
  assert.deepEqual(f.modeChanges.at(-1), { mode: 'none', data: { approvedPlanFilePath: 'local://PLAN.md' } });
});

// A child respawned for the same journal: the native lifecycle already restored the planning
// model and reasoning; only the plan's journal data says what to restore on leaving plan mode.
async function respawn(data, { model = planner, thinking = 'high', models = { temporary: `${model.provider}/${model.id}` }, ...options } = {}) {
  const f = fixture({ api: 'current', model, thinking, ...options });
  f.setContext({ mode: 'plan', modeData: data, models });
  await f.event('session_start');
  return f;
}

test('entering plan journals the pre-plan model and every kind of reasoning selector, auto included', async () => {
  for (const thinking of ['medium', 'auto', 'off', 'xhigh', 'max']) {
    const f = fixture({ api: 'current', thinking });
    await f.toggle(true);
    assert.equal(f.session.model.id, 'planning');
    assert.deepEqual(f.modeChanges.at(-1), {
      mode: 'plan',
      data: { planFilePath: 'local://PLAN.md', prePlanModelIdentity: 'local/execution', prePlanThinkingLevel: thinking },
    });
  }
});

test('an unset pre-plan reasoning is journaled as absent, and a same-model planner still records its model', async () => {
  const f = fixture({ api: 'current', plan: { model: base, thinkingLevel: 'high', explicitThinkingLevel: true } });
  f.session.setThinkingLevel(undefined);
  await f.toggle(true);
  assert.deepEqual(f.modeChanges.at(-1), {
    mode: 'plan', data: { planFilePath: 'local://PLAN.md', prePlanModelIdentity: 'local/execution' },
  });
});

test('a plan role that resolves no model journals no pre-plan model', async () => {
  const f = fixture({ api: 'current', plan: {} });
  await f.toggle(true);
  assert.equal(f.session.model.id, 'execution');
  assert.deepEqual(f.modeChanges.at(-1), { mode: 'plan', data: { planFilePath: 'local://PLAN.md' } });
});

test('promoting the reviewed plan path re-journals the same pre-plan model', async () => {
  const f = fixture({ api: 'current', thinking: 'auto' });
  f.session.preparePlanForReview = async (title) => ({ details: { title, planFilePath: 'local://REVISED.md' } });
  await f.toggle(true);
  await f.propose('Keep planning');
  assert.equal(f.state.planFilePath, 'local://REVISED.md');
  assert.deepEqual(f.modeChanges.at(-1), {
    mode: 'plan',
    data: { planFilePath: 'local://REVISED.md', prePlanModelIdentity: 'local/execution', prePlanThinkingLevel: 'auto' },
  });
});

const pinned = (only, provider = 'openrouter') => ({
  provider, id: 'anthropic/claude-sonnet-4.5', baseUrl: `https://${provider}.example`,
  compat: provider === 'openrouter' ? { openRouterRouting: { only } } : { vercelGatewayRouting: { only } },
});

test('model identity follows omp: provider/id, plus @upstream for a single-upstream aggregator pin', () => {
  assert.equal(planModelIdentity(base), 'local/execution');
  assert.equal(planModelIdentity(pinned(['anthropic'])), 'openrouter/anthropic/claude-sonnet-4.5@anthropic');
  assert.equal(planModelIdentity(pinned(['anthropic'], 'vercel-ai-gateway')), 'vercel-ai-gateway/anthropic/claude-sonnet-4.5@anthropic');
  assert.equal(planModelIdentity(pinned(['anthropic', 'azure'])), 'openrouter/anthropic/claude-sonnet-4.5');
  assert.equal(planModelIdentity(pinned([])), 'openrouter/anthropic/claude-sonnet-4.5');
  // A host is recognized by provider or endpoint; routing compat on another host is not a pin.
  assert.equal(planModelIdentity({ ...pinned(['anthropic']), provider: 'proxy', baseUrl: 'https://OPENROUTER.ai/api' }), 'proxy/anthropic/claude-sonnet-4.5@anthropic');
  assert.equal(planModelIdentity({ ...pinned(['anthropic']), provider: 'proxy' }), 'proxy/anthropic/claude-sonnet-4.5');
});

test('a pinned pre-plan model is journaled with its pin and restored only to that exact pin', async () => {
  const routed = pinned(['anthropic']);
  const other = pinned(['azure']);
  const f = fixture({ api: 'current', model: routed, registry: [routed, other, planner], plan: { model: planner } });
  await f.toggle(true);
  assert.equal(f.modeChanges.at(-1).data.prePlanModelIdentity, 'openrouter/anthropic/claude-sonnet-4.5@anthropic');
  await f.toggle(false);
  assert.equal(f.session.model, routed);
  const g = await respawn(f.modeChanges.at(-2).data, { registry: [other, routed, planner] });
  await g.toggle(false);
  assert.equal(g.session.model, routed, 'the registry row with the recorded pin, not another route of the same model');
});

test('a planner that differs from the active model only by upstream pin still switches models', async () => {
  const routed = pinned(['anthropic']);
  const other = pinned(['azure']);
  const f = fixture({ api: 'current', model: routed, registry: [routed, other], plan: { model: other, thinkingLevel: 'high', explicitThinkingLevel: true } });
  await f.toggle(true);
  assert.equal(f.session.model, other);
  await f.toggle(false);
  assert.equal(f.session.model, routed);
});

test('a respawned plan restores the journaled model and reasoning on turn-off and on discard', async () => {
  for (const thinking of ['medium', 'auto', 'low', undefined]) {
    for (const exit of ['toggle', 'Discard']) {
      const entered = fixture({ api: 'current', thinking: thinking ?? 'medium' });
      if (thinking === undefined) entered.session.setThinkingLevel(undefined);
      await entered.toggle(true);
      const g = await respawn(entered.modeChanges.at(-1).data);
      assert.equal(g.state.enabled, true);
      assert.equal(g.session.model.id, 'planning');
      assert.ok(g.hasProposal);
      if (exit === 'toggle') await g.toggle(false);
      else await g.propose(exit);
      assert.equal(g.state, undefined);
      assert.equal(g.session.model.id, 'execution');
      assert.equal(g.thinking, thinking);
      assert.deepEqual(g.modeChanges.at(-1), { mode: 'none', data: undefined });
    }
  }
});

test('a respawned plan restores the journaled model and reasoning before approved work starts', async () => {
  for (const approval of ['Approve and run', 'Approve and compact context']) {
    for (const thinking of ['auto', 'low']) {
      const entered = fixture({ api: 'current', thinking });
      await entered.toggle(true);
      const g = await respawn(entered.modeChanges.at(-1).data);
      g.setCompact(async () => {
        assert.equal(g.session.model.id, 'planning', 'compaction summarizes with the planning model');
        assert.equal(g.thinking, 'high');
      });
      await g.propose(approval, 'default: Execution');
      await g.event('agent_end');
      assert.equal(g.state, undefined);
      assert.equal(g.session.model.id, 'execution');
      assert.equal(g.thinking, thinking);
      assert.equal(g.messages.length, 1);
      if (approval === 'Approve and run') {
        assert.deepEqual(g.implementations, [{ model: 'execution', thinking, options: { synthetic: true } }]);
      } else {
        assert.equal(g.compactOptions[0].readerModel.id, 'execution');
      }
    }
  }
});

test('an explicit executor choice wins over the restored pre-plan model after respawn', async () => {
  const entered = fixture({ api: 'current', thinking: 'auto' });
  await entered.toggle(true);
  const data = entered.modeChanges.at(-1).data;
  for (const [choice, id, thinking] of [['smol: Fast (low)', 'fast', 'low'], ['slow: Execution (high)', 'execution', 'high']]) {
    for (const approval of ['Approve and run', 'Approve and compact context']) {
      const g = await respawn(data);
      await g.propose(approval, choice);
      await g.event('agent_end');
      assert.equal(g.session.model.id, id);
      assert.equal(g.thinking, thinking);
      assert.equal(g.messages.length, 1);
      assert.deepEqual(g.modeChanges.at(-1), { mode: 'none', data: { approvedPlanFilePath: 'local://PLAN.md' } });
    }
  }
});

test('a respawned plan whose pre-plan model was never recorded keeps the model it was reopened on', async () => {
  const f = await respawn({ planFilePath: 'local://legacy.md' });
  f.session.preparePlanForReview = async (title) => ({ details: { title, planFilePath: 'local://revised.md' } });
  assert.equal(f.state.planFilePath, 'local://legacy.md');
  await f.propose('Keep planning');
  // No model is invented for the journal either.
  assert.deepEqual(f.modeChanges.at(-1), { mode: 'plan', data: { planFilePath: 'local://revised.md' } });
  await f.toggle(false);
  assert.equal(f.session.model.id, 'planning');
  assert.equal(f.thinking, 'high');
  assert.deepEqual(f.modelHistory, []);
});

test('a recorded pre-plan model whose base this host does not have is neither restored nor lost from the journal', async () => {
  const identity = 'openrouter/anthropic/claude-sonnet-4.5@anthropic';
  const f = await respawn({ planFilePath: 'local://PLAN.md', prePlanModelIdentity: identity, prePlanThinkingLevel: 'auto' });
  f.session.preparePlanForReview = async (title) => ({ details: { title, planFilePath: 'local://revised.md' } });
  assert.equal(f.state.enabled, true);
  await f.propose('Keep planning');
  assert.deepEqual(f.modeChanges.at(-1), {
    mode: 'plan', data: { planFilePath: 'local://revised.md', prePlanModelIdentity: identity, prePlanThinkingLevel: 'auto' },
  });
  await f.toggle(false);
  assert.equal(f.session.model.id, 'planning');
  assert.equal(f.thinking, 'high');
  assert.deepEqual(f.modelHistory, []);
});

test('an unrecognized journaled reasoning selector restores as unset, like omp', async () => {
  const f = await respawn({ planFilePath: 'local://PLAN.md', prePlanModelIdentity: 'local/execution', prePlanThinkingLevel: 'turbo' });
  await f.toggle(false);
  assert.equal(f.session.model.id, 'execution');
  assert.equal(f.thinking, undefined);
  assert.deepEqual(f.modeChanges.at(-1), { mode: 'none', data: undefined });
});

test('switching sessions or branches never carries one plan\'s pre-plan model into another', async () => {
  const f = fixture({ api: 'current', thinking: 'auto' });
  await f.toggle(true);
  f.session.preparePlanForReview = async (title) => ({ details: { title, planFilePath: 'local://revised.md' } });
  // Another session whose plan predates the recorded pre-plan model.
  f.setContext({ mode: 'plan', modeData: { planFilePath: 'local://legacy.md' }, models: { temporary: 'local/fast' } });
  f.session.model = fast;
  f.session.setThinkingLevel('low');
  await f.event('session_switch');
  assert.equal(f.state.planFilePath, 'local://legacy.md');
  await f.propose('Keep planning');
  assert.deepEqual(f.modeChanges.at(-1), { mode: 'plan', data: { planFilePath: 'local://revised.md' } });
  await f.toggle(false);
  assert.equal(f.session.model.id, 'fast');
  assert.equal(f.thinking, 'low');
  // A branch whose plan recorded its own pre-plan model gets that one back, not the first plan's.
  f.setContext({
    mode: 'plan', models: { temporary: 'local/planning' },
    modeData: { planFilePath: 'local://other.md', prePlanModelIdentity: 'local/fast', prePlanThinkingLevel: 'minimal' },
  });
  f.session.model = planner;
  f.session.setThinkingLevel('high');
  await f.event('session_tree');
  await f.toggle(false);
  assert.equal(f.session.model.id, 'fast');
  assert.equal(f.thinking, 'minimal');
});

test('a plan abandoned by a session switch drops its pre-plan model instead of restoring it later', async () => {
  const f = fixture({ api: 'current' });
  await f.toggle(true);
  f.setContext({ mode: 'none', models: { default: 'local/fast' } });
  f.session.model = fast;
  f.session.setThinkingLevel('low');
  await f.event('session_switch');
  assert.equal(f.state, undefined);
  // A later plan in the new session records its own pre-plan model.
  await f.toggle(true);
  assert.equal(f.modeChanges.at(-1).data.prePlanModelIdentity, 'local/fast');
  assert.equal(f.modeChanges.at(-1).data.prePlanThinkingLevel, 'low');
});

test('a paused plan is cleared when plan.enabled is off, and left alone when it is on', async () => {
  const disabled = fixture({ api: 'current', planEnabled: false });
  disabled.setContext({ mode: 'plan_paused', modeData: undefined, models: {} });
  await disabled.event('session_start');
  assert.deepEqual(disabled.modeChanges, [{ mode: 'none', data: undefined }]);
  assert.equal(disabled.state, undefined);

  const enabled = fixture({ api: 'current' });
  enabled.setContext({ mode: 'plan_paused', modeData: undefined, models: {} });
  await enabled.event('session_start');
  assert.deepEqual(enabled.modeChanges, []);
  assert.equal(enabled.state, undefined);
  assert.deepEqual(enabled.tools, ['read', 'mcp__lookup']);
});

test('approval keeps read available for the durable plan, but leaving or discarding a plan does not add it', async () => {
  for (const approval of ['Approve and run', 'Approve and compact context']) {
    for (const api of ['legacy', 'current']) {
      const f = fixture({ api, initialTools: ['bash', 'mcp__lookup'] });
      await f.toggle(true);
      await f.propose(approval, 'default: Execution');
      await f.event('agent_end');
      assert.deepEqual(f.restores.at(-1).enabled, ['bash', 'read']);
      assert.deepEqual(f.tools, ['bash', 'read', 'mcp__lookup']);
    }
  }
  for (const exit of ['toggle', 'Discard']) {
    const f = fixture({ initialTools: ['bash', 'mcp__lookup'] });
    await f.toggle(true);
    if (exit === 'toggle') await f.toggle(false);
    else await f.propose(exit);
    assert.deepEqual(f.restores.at(-1).enabled, ['bash']);
  }
});

test('fresh-context approval also keeps read available', async (t) => {
  const f = await freshFixture(t, { api: 'current', initialTools: ['bash', 'mcp__lookup'] });
  await f.toggle(true);
  f.session.isStreaming = true;
  await f.propose('Approve with fresh context', 'default: Execution');
  await f.finished;
  await settle();
  assert.equal(f.dispatched.length, 1);
  assert.deepEqual(f.restores.at(-1).enabled, ['bash', 'read']);
});

// Catalog-shaped aggregator rows: the registry lists the unpinned model; a pin or route is derived.
const catalogRow = (provider, baseUrl, id, name) => ({
  provider, id, name, api: 'openai-completions', baseUrl, reasoning: true, contextWindow: 200000,
  compat: { supportsStrictMode: true, openRouterRouting: undefined, vercelGatewayRouting: undefined },
  compatConfig: undefined,
});
const orSonnet = catalogRow('openrouter', 'https://openrouter.ai/api/v1', 'anthropic/claude-sonnet-4.5', 'Anthropic: Claude Sonnet 4.5');
const orGemini = catalogRow('openrouter', 'https://openrouter.ai/api/v1', 'google/gemini-2.5-pro', 'google/gemini-2.5-pro');
const vgSonnet = catalogRow('vercel-ai-gateway', 'https://ai-gateway.vercel.sh/v1', 'anthropic/claude-sonnet-4.5', 'Claude Sonnet 4.5');
const vertex = { provider: 'google-vertex', id: 'claude-opus-4-8', name: 'Claude Opus 4.8', baseUrl: 'https://vertex.example', compat: {} };
const catalog = [orSonnet, orGemini, vgSonnet, vertex, base, planner];
const PINNED = 'openrouter/anthropic/claude-sonnet-4.5@anthropic';

test('a recorded upstream pin is rebuilt from its available base, never mutating the catalog row', () => {
  const routed = resolvePlanModelIdentity(PINNED, catalog);
  assert.notEqual(routed, orSonnet);
  assert.equal(planModelIdentity(routed), PINNED);
  assert.deepEqual(routed.compat.openRouterRouting, { only: ['anthropic'] });
  assert.deepEqual(routed.compatConfig, { openRouterRouting: { only: ['anthropic'] } });
  assert.equal(routed.compat.supportsStrictMode, true);
  assert.deepEqual({ ...routed, compat: undefined, compatConfig: undefined }, { ...orSonnet, compat: undefined, compatConfig: undefined });
  assert.equal(orSonnet.compat.openRouterRouting, undefined);
  assert.equal(orSonnet.compatConfig, undefined);

  const gateway = resolvePlanModelIdentity('vercel-ai-gateway/anthropic/claude-sonnet-4.5@anthropic', catalog);
  assert.deepEqual(gateway.compat.vercelGatewayRouting, { only: ['anthropic'] });
  assert.equal(gateway.compat.openRouterRouting, undefined);
  assert.equal(planModelIdentity(gateway), 'vercel-ai-gateway/anthropic/claude-sonnet-4.5@anthropic');

  const tiered = resolvePlanModelIdentity('openrouter/google/gemini-2.5-pro@google-ai-studio/priority', catalog);
  assert.deepEqual(tiered.compat.openRouterRouting, { only: ['google-ai-studio/priority'] });
});

test('a recorded OpenRouter route variant is cloned from its base, alone or with a pin', () => {
  const nitro = resolvePlanModelIdentity('openrouter/anthropic/claude-sonnet-4.5:nitro', catalog);
  assert.equal(nitro.id, 'anthropic/claude-sonnet-4.5:nitro');
  assert.equal(nitro.name, 'Anthropic: Claude Sonnet 4.5');
  assert.equal(nitro.compat, orSonnet.compat);
  // A row named by its own id follows the clone's id, as omp's clone does.
  assert.equal(resolvePlanModelIdentity('openrouter/google/gemini-2.5-pro:floor', catalog).name, 'google/gemini-2.5-pro:floor');

  const both = resolvePlanModelIdentity('openrouter/anthropic/claude-sonnet-4.5:nitro@anthropic', catalog);
  assert.equal(both.id, 'anthropic/claude-sonnet-4.5:nitro');
  assert.equal(planModelIdentity(both), 'openrouter/anthropic/claude-sonnet-4.5:nitro@anthropic');
  assert.deepEqual(both.compat.openRouterRouting, { only: ['anthropic'] });
  assert.equal(orSonnet.compat.openRouterRouting, undefined);
});

test('exact identity resolution refuses what is not exactly representable or not available', () => {
  const refused = [
    // `:level` and its abbreviations are reasoning selectors, never routes.
    'openrouter/anthropic/claude-sonnet-4.5:high', 'openrouter/anthropic/claude-sonnet-4.5:max',
    'openrouter/anthropic/claude-sonnet-4.5:auto', 'openrouter/anthropic/claude-sonnet-4.5:med',
    'openrouter/anthropic/claude-sonnet-4.5:xhi',
    // Not canonical: omp writes the route before the pin.
    'openrouter/anthropic/claude-sonnet-4.5@anthropic:nitro',
    // Routes exist only on OpenRouter; pins only on aggregators.
    'local/execution:nitro', 'local/execution@anthropic', 'google-vertex/claude-opus-4-8@default', 'google-vertex/claude-opus-4-8:nitro',
    // The base is not available.
    'openrouter/missing/model@anthropic', 'openrouter/missing/model:nitro', 'vercel-ai-gateway/missing/model@anthropic',
    // Not a slug.
    'openrouter/anthropic/claude-sonnet-4.5@not a slug',
  ];
  for (const identity of refused) assert.equal(resolvePlanModelIdentity(identity, catalog), undefined, identity);
  // An id that really contains `@` is matched as a whole before any split is considered.
  const literal = { provider: 'google-vertex', id: 'claude-opus-4-8@default', baseUrl: 'https://vertex.example', compat: {} };
  assert.equal(resolvePlanModelIdentity('google-vertex/claude-opus-4-8@default', [vertex, literal]), literal);
  assert.equal(resolvePlanModelIdentity('openrouter/anthropic/claude-sonnet-4.5:free', catalog)?.id, 'anthropic/claude-sonnet-4.5:free');
});

test('a pin already in the session scope is used as that object, and one scoped to another upstream is re-pinned', () => {
  const scopedAnthropic = resolvePlanModelIdentity(PINNED, catalog);
  const scopedAzure = resolvePlanModelIdentity('openrouter/anthropic/claude-sonnet-4.5@azure', catalog);
  assert.equal(resolvePlanModelIdentity(PINNED, [scopedAnthropic, ...catalog]), scopedAnthropic);
  const repinned = resolvePlanModelIdentity(PINNED, [scopedAzure]);
  assert.notEqual(repinned, scopedAzure);
  assert.deepEqual(repinned.compat.openRouterRouting, { only: ['anthropic'] });
  assert.deepEqual(scopedAzure.compat.openRouterRouting, { only: ['azure'] });
});

// What native omp 19 writes when its plan mode starts on a pinned OpenRouter model.
const nativePinned = (thinking) => ({
  planFilePath: 'local://PLAN.md', prePlanModelIdentity: PINNED, ...(thinking ? { prePlanThinkingLevel: thinking } : {}),
});

test('a respawned native pinned plan restores the rebuilt pin and its reasoning on exit and discard', async () => {
  for (const exit of ['toggle', 'Discard']) {
    for (const thinking of ['high', 'auto']) {
      const f = await respawn(nativePinned(thinking), { registry: catalog });
      if (exit === 'toggle') await f.toggle(false);
      else await f.propose(exit);
      assert.equal(f.state, undefined);
      assert.equal(planModelIdentity(f.session.model), PINNED);
      assert.deepEqual(f.session.model.compat.openRouterRouting, { only: ['anthropic'] });
      assert.equal(f.thinking, thinking);
    }
  }
});

test('approving a respawned pinned plan restores the rebuilt pin first, and an executor on another model wins after it', async () => {
  for (const approval of ['Approve and run', 'Approve and compact context']) {
    const f = await respawn(nativePinned('auto'), { registry: catalog });
    f.session.getRoleModelCycle = (roles) => ({
      models: roles.map((role) => ({ role, model: resolvePlanModelIdentity(PINNED, catalog), thinkingLevel: undefined, explicitThinkingLevel: false })),
      currentIndex: 0,
    });
    f.setRoleOrder(['default', 'smol']);
    await f.propose(approval, (choices) => choices[0]);
    await f.event('agent_end');
    // The executor is the recorded model with no reasoning override: restored once, nothing re-applied.
    assert.equal(planModelIdentity(f.session.model), PINNED);
    assert.equal(f.thinking, 'auto');
    assert.equal(f.messages.length, 1);
    assert.deepEqual(f.modelHistory.filter((entry) => entry.role), []);

    const g = await respawn(nativePinned('auto'), { registry: catalog });
    await g.propose(approval, 'smol: Fast (low)');
    await g.event('agent_end');
    assert.equal(g.session.model.id, 'fast');
    assert.equal(g.thinking, 'low');
  }
});

test('a respawned native route-variant plan restores the cloned variant', async () => {
  const f = await respawn({ planFilePath: 'local://PLAN.md', prePlanModelIdentity: 'openrouter/anthropic/claude-sonnet-4.5:nitro', prePlanThinkingLevel: 'low' }, { registry: catalog });
  await f.toggle(false);
  assert.equal(f.session.model.id, 'anthropic/claude-sonnet-4.5:nitro');
  assert.equal(f.thinking, 'low');
});

test('a respawned plan prefers the session scope\'s model object over rebuilding from the registry', async () => {
  const scopedPin = resolvePlanModelIdentity(PINNED, catalog);
  const f = await respawn(nativePinned('high'), { registry: catalog, scoped: [{ model: scopedPin }] });
  await f.toggle(false);
  assert.equal(f.session.model, scopedPin);
  // Only a scoped model that is exactly the recorded one counts.
  const other = resolvePlanModelIdentity('openrouter/anthropic/claude-sonnet-4.5@azure', catalog);
  const g = await respawn(nativePinned('high'), { registry: catalog, scoped: [{ model: other }] });
  await g.toggle(false);
  assert.notEqual(g.session.model, other);
  assert.equal(planModelIdentity(g.session.model), PINNED);
});

test('a rebuilt pin is journaled back unchanged by later plan updates', async () => {
  const f = await respawn(nativePinned('auto'), { registry: catalog });
  f.session.preparePlanForReview = async (title) => ({ details: { title, planFilePath: 'local://revised.md' } });
  await f.propose('Keep planning');
  assert.deepEqual(f.modeChanges.at(-1), { mode: 'plan', data: { ...nativePinned('auto'), planFilePath: 'local://revised.md' } });
});
