import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

// The launcher normally replaces this expression before loading the extension.
globalThis.__OMP_PULSE_STATE_DIR_JSON__ = '';
const { default: install } = await import('../omp-pulse-control.ts');
delete globalThis.__OMP_PULSE_STATE_DIR_JSON__;
const { validConversationSlash } = await import('../pulse-control-commands.ts');

test('the desktop extension never imports removed @oh-my-pi/pi-tui subpaths that omp 19+ rejects at load time', async () => {
  // Node strips `import type` at runtime, whereas omp's extension loader statically
  // rejects any import from removed subpaths such as `@oh-my-pi/pi-tui/tools/todo`.
  const modules = (await readdir(new URL('../', import.meta.url))).filter((name) => /^pulse-.*\.ts$/.test(name));
  for (const name of ['omp-pulse-control.ts', ...modules]) {
    assert.doesNotMatch(
      await readFile(new URL(`../${name}`, import.meta.url), 'utf8'),
      /from\s+["']@oh-my-pi\/pi-tui\/[^"']+["']/,
      `extensions/${name} must not import removed @oh-my-pi/pi-tui/* subpaths`,
    );
  }
});

test('the desktop bridge accepts safe slash commands and rejects internal or session-hijacking ones', () => {
  for (const command of [
    '/advisor on',
    '/advisor off',
    '/advisor status',
    '/prewalk',
    '/prewalk off',
    '/prewalk openrouter/org/model',
    '/mcp list',
    '/mcp enable github',
    '/context',
    '/stats',
    '/jobs',
    '/fast status',
  ]) {
    assert.equal(validConversationSlash(command), true, command);
  }
  for (const command of [
    null,
    '',
    'not-a-slash',
    '/pulse-plan',
    '/pulse-bash ls',
    '/switch',
    '/fresh',
    '/cd /tmp',
    '/move /tmp',
    '/exit',
    '/quit',
    '/new',
    '/resume',
    '/session delete',
    '/session new',
    '/session switch',
    '/advisor on\n/prewalk off',
  ]) {
    assert.equal(validConversationSlash(command), false, command);
  }
});

async function fixture(t, configure = () => { }, loadSpeed, loaders) {
  const root = await mkdtemp(join(tmpdir(), 'pulse-owner-lifecycle-'));
  const previousSocket = globalThis.WebSocket;
  const previousSetTimeout = globalThis.setTimeout;
  const previousStateDir = process.env.OMP_PULSE_STATE_DIR;
  const previousChild = process.env.OMP_PULSE_CHILD;
  process.env.OMP_PULSE_STATE_DIR = root;
  delete process.env.OMP_PULSE_CHILD;
  // The daemon's side of the link: where it says it listens, and a socket
  // that records what the owner sends and lets a test play the daemon.
  await writeFile(join(root, 'link.json'), JSON.stringify({ version: 1, port: 12345, token: 'fixture-token', pid: 1 }));
  const sockets = [];
  class FakeSocket {
    constructor(url, options) {
      this.url = url;
      this.headers = options?.headers ?? {};
      this.bufferedAmount = 0;
      this.hello = undefined;
      /** Bindings this socket has carried; a later hello starts the next. */
      this.binding = 0;
      this.frames = [];
      this.waiters = [];
      this.replies = new Map();
      this.ended = false;
      this.closedByOwner = false;
      this.claimed = false;
      this.onopen = this.onmessage = this.onclose = this.onerror = null;
      sockets.push(this);
      queueMicrotask(() => { if (!this.ended) this.onopen?.(); });
    }
    send(text) {
      const frame = JSON.parse(text);
      if (frame.type === 'hello') {
        if (this.hello) {
          // The owner moved to another conversation on the same socket: what
          // the daemon was following for the previous one has ended.
          this.binding++;
          this.claimed = false;
          this.frames.length = 0;
          for (const waiter of this.waiters.splice(0)) waiter(undefined);
        }
        this.hello = frame;
      }
      else if (frame.type === 'rpc_result') {
        this.replies.get(frame.id)?.(frame);
        this.replies.delete(frame.id);
      } else if (this.waiters.length) this.waiters.shift()(frame);
      else this.frames.push(frame);
    }
    close(code, reason) {
      this.closeInfo = { code, reason };
      this.closedByOwner = true;
      this.end();
    }
    end() {
      this.ended = true;
      for (const waiter of this.waiters.splice(0)) waiter(undefined);
    }
    /** The daemon went away (or dropped this reader). */
    drop() {
      if (this.ended) return;
      this.end();
      this.onclose?.();
    }
    /**
     * The next agent event the owner sent for `binding`; undefined once the
     * link is gone or speaks for another conversation.
     */
    next(binding) {
      if (binding !== this.binding) return Promise.resolve(undefined);
      if (this.frames.length) return Promise.resolve(this.frames.shift());
      if (this.ended) return Promise.resolve(undefined);
      return new Promise((resolve) => this.waiters.push(resolve));
    }
  }
  globalThis.WebSocket = FakeSocket;
  // Redial waits are real time in the extension; a test has no reason to sit
  // through them. The order of dials is unchanged.
  const dialDelays = [];
  globalThis.setTimeout = (callback, ms, ...args) => {
    if (ms >= 250) dialDelays.push(ms);
    return previousSetTimeout(callback, ms >= 250 ? 0 : ms, ...args);
  };
  const linked = async () => {
    const deadline = Date.now() + 1000;
    for (let turn = 0; turn < 2000 || Date.now() < deadline; turn++) {
      const socket = sockets.at(-1);
      if (socket && !socket.ended && socket.hello) return socket;
      if (turn < 200) {
        await new Promise((resolve) => setImmediate(resolve));
      } else {
        await new Promise((resolve) => previousSetTimeout(resolve, 1));
      }
    }
    throw new Error('the owner never linked');
  };
  let requestId = 0;
  const handlers = new Map();
  const sent = [];
  const entries = [];
  let configuredThinking = 'medium';
  let effectiveThinking = 'medium';
  let idle = true;
  let path = join(root, 'owner.jsonl');
  let aborts = 0;
  let shutdowns = 0;
  let compactions = 0;
  const settings = new Map();
  let tools = ['task', 'eval'];
  let submission;
  const terminalCalls = [];
  const queues = { steering: [], followUp: [] };
  const ownerCalls = [];
  const queueSubscribers = new Set();
  let pendingReview;
  const reviewChoices = [];
  const commandSubscribers = new Set();
  let abortOwner;
  const emitQueue = () => {
    const event = { type: 'queue_update', steering: queues.steering.map(({ text }) => text), followUp: queues.followUp.map(({ text }) => text) };
    for (const listener of queueSubscribers) listener(event);
  };
  const rawMessages = new WeakMap(), originals = new WeakMap();
  const raw = entry => {
    if (!rawMessages.has(entry)) {
      const message = { role: 'user', content: [{ type: 'text', text: entry.text }, ...(entry.images ?? [])] };
      rawMessages.set(entry, message); originals.set(message, entry);
    }
    return rawMessages.get(entry);
  };
  let editorText = '';
  // The terminal's own dialogs: each call waits until a test answers it, or
  // until its abort signal dismisses it (omp resolves a dismissed dialog as
  // cancelled).
  const terminalDialogs = [];
  const terminalDialog = (method, optionsIndex) => (...args) => {
    const { promise, resolve } = Promise.withResolvers();
    const signal = args[optionsIndex]?.signal;
    const shown = { method, args: args.slice(0, optionsIndex), signal, dismissed: false, answer: resolve };
    signal?.addEventListener('abort', () => {
      shown.dismissed = true;
      resolve(undefined);
    }, { once: true });
    terminalDialogs.push(shown);
    return promise;
  };
  const ui = {
    notify(...args) { terminalCalls.push(['notify', ...args]); },
    setStatus(...args) {
      if (args[0] === 'throws') throw new Error('terminal rejected status');
      terminalCalls.push(['setStatus', ...args]);
    },
    setWidget(...args) { terminalCalls.push(['setWidget', ...args]); },
    setEditorText(text) { editorText = text; terminalCalls.push(['setEditorText', text]); },
    pasteToEditor(text) { editorText += text; terminalCalls.push(['pasteToEditor', text]); },
    getEditorText() { return editorText; },
    select: terminalDialog('select', 2),
    confirm: terminalDialog('confirm', 2),
    input: terminalDialog('input', 2),
    editor: terminalDialog('editor', 2),
    askDialog: terminalDialog('askDialog', 1),
    formDialog: terminalDialog('formDialog', 1),
    declinableFormDialog: terminalDialog('declinableFormDialog', 1),
    approve: terminalDialog('approve', 1),
  };
  const originalUI = { ...ui };
  const owner = {
    configuredThinkingLevel: () => configuredThinking,
    setThinkingLevel(level) {
      configuredThinking = level;
      effectiveThinking = level === 'auto' ? 'medium' : level;
    },
    getAvailableEffortSelectors: () => context.model.reasoning
      ? ['off', 'auto', ...(context.model.thinking?.efforts ?? [])] : [],
    settings: { rawValue: ({ segments }) => settings.get(segments.join('.')) },
    getEnabledToolNames: () => tools,
    scopedModels: [],
    modelRegistry: { getAvailable: () => [{ provider: 'fixture', id: 'fixture', name: 'Fixture' }] },
    resolveModelMention: (selector) => selector === 'fixture/fixture' ? { selector, name: 'Fixture' } : undefined,
    clearQueue(options) {
      ownerCalls.push(['clearQueue', options]);
      const withdrawn = { steering: queues.steering.splice(0), followUp: queues.followUp.splice(0) };
      emitQueue();
      return withdrawn;
    },
    agent: {
      peekSteeringQueue: () => queues.steering.map(raw),
      peekFollowUpQueue: () => queues.followUp.map(raw),
      peekLiveSteeredMessages: () => [],
      replaceQueue(queue, messages) {
        ownerCalls.push(['replaceQueue', queue]);
        queues[queue] = messages.map(message => originals.get(message));
        emitQueue();
      },
    },
    async abort(options) {
      ownerCalls.push(['abort', options]);
      await abortOwner?.();
    },
    getQueuedMessages: () => ({
      steering: queues.steering.map(({ text }) => text),
      followUp: queues.followUp.map(({ text }) => text),
    }),
    subscribe(listener) {
      queueSubscribers.add(listener);
      return () => queueSubscribers.delete(listener);
    },
    async prompt(text, options) {
      if (submission) return submission(text, options);
      sent.push({ text, images: options.images, streamingBehavior: options.streamingBehavior });
      options.onPromptAdmitted();
      return true;
    },
  };
  const context = {
    agent: { kind: 'main', id: 'main' },
    mode: 'tui',
    hasUI: true,
    ui,
    sessionManager: {
      getSessionId: () => 'fixture-session',
      getSessionFile: () => path,
      getLeafEntry: () => entries.at(-1),
      getBranch: () => entries,
    },
    isIdle: () => idle,
    hasPendingMessages: () => false,
    model: { provider: 'fixture', id: 'fixture', reasoning: true, thinking: { efforts: ['low', 'medium', 'high'] } },
    abort() { aborts++; },
    shutdown() { shutdowns++; },
    compact() { compactions++; },
  };
  const readPendingReview = () => pendingReview && structuredClone(pendingReview);
  context.getPendingPlanReview = readPendingReview;
  context.resolvePlanReview = (reviewId, choice, input) => {
    if (pendingReview?.reviewId !== reviewId || !pendingReview.options.some(option => option.id === choice && !option.disabled)
      || (choice === 'refine' && !input?.feedback?.trim())) return false;
    reviewChoices.push({ reviewId, choice, input });
    if (choice !== 'save') {
      const { sessionId } = pendingReview;
      pendingReview = undefined;
      void emit('plan_review_resolved', { reviewId, sessionId, choice, by: 'extension' });
    }
    return true;
  };
  const api = {
    on(name, handler) { handlers.set(name, handler); },
    getThinkingLevel: () => effectiveThinking,
    setThinkingLevel: (level) => owner.setThinkingLevel(level),
    appendEntry(customType, data) { entries.push({ type: 'custom', id: `entry-${entries.length}`, timestamp: '2026-10-25T10:00:01Z', customType, data: structuredClone(data) }); },
    pi: { VERSION: '19.4.1', AgentRegistry: { global: () => ({ get: (id) => id === 'main' ? { session: owner } : undefined }) } },
    sendUserMessage() { throw new Error('bypasses normal prompt processing'); },
  };
  configure({ api, context, owner, commandSubscribers });
  install(api, undefined, loadSpeed, loaders);
  const emit = (type, event = {}) => handlers.get(type)?.({ type, ...event }, context);
  t.after(async () => {
    await emit('session_shutdown');
    globalThis.WebSocket = previousSocket;
    globalThis.setTimeout = previousSetTimeout;
    if (previousStateDir === undefined) delete process.env.OMP_PULSE_STATE_DIR;
    else process.env.OMP_PULSE_STATE_DIR = previousStateDir;
    if (previousChild === undefined) delete process.env.OMP_PULSE_CHILD;
    else process.env.OMP_PULSE_CHILD = previousChild;
    await rm(root, { recursive: true, force: true });
  });
  await emit('session_start');
  /** Ask the owner to run a control method, as the daemon does for a phone. */
  async function request(method, params = {}, sessionPath = path) {
    const socket = await linked();
    const id = ++requestId;
    const reply = new Promise((resolve) => socket.replies.set(id, resolve));
    socket.onmessage({ data: JSON.stringify({ type: 'rpc', id, sessionPath, method, params }) });
    const frame = await reply;
    return { status: frame.status, json: async () => frame.body };
  }
  /**
   * A daemon starts reading this owner: the hello it was sent, then every
   * event from here on. A link some earlier reader already had is dropped
   * first, so the owner redials and says hello again.
   */
  async function connect(keepFrames = false) {
    let socket = await linked().catch(() => undefined);
    if (socket?.claimed) {
      socket.drop();
      socket = await linked();
    }
    if (!socket) throw new Error('the owner is not linked');
    socket.claimed = true;
    if (!keepFrames) socket.frames.length = 0;
    const binding = socket.binding;
    return { socket, hello: socket.hello, next: () => socket.next(binding), reader: { cancel: async () => socket.drop() } };
  }
  return {
    emit, request, connect, sent, entries,
    async recoveries(sessionPath = path) {
      const directory = join(root, 'queue-recovery', createHash('sha256').update(sessionPath).digest('hex'));
      const names = await readdir(directory).catch((error) => error.code === 'ENOENT' ? [] : Promise.reject(error));
      return Promise.all(names.filter((name) => name.endsWith('.json')).map(async (name) => JSON.parse(await readFile(join(directory, name), 'utf8'))));
    },
    host: api.pi,
    api, context, commandSubscribers, reviewChoices,
    setPendingReview(value) { pendingReview = value; },
    async openReview(review) {
      pendingReview = review;
      await emit('plan_review_requested', review);
    },
    owner, settings, queues, ownerCalls, queueSubscribers, emitQueue,
    setAbortOwner(value) { abortOwner = value; },
    get path() { return path; },
    ui, originalUI, terminalCalls, terminalDialogs,
    setUI(value) { context.ui = value; },
    setModel(value) { context.model = value; },
    setTools(value) { tools = value; },
    setSubmission(value) { submission = value; },
    setIdle(value) { idle = value; },
    async switchSession() { path = join(root, 'other.jsonl'); await emit('session_switch'); },
    get aborts() { return aborts; },
    get shutdowns() { return shutdowns; },
    get compactions() { return compactions; },
    /** The owner itself closed its link and has not dialled again. */
    get stopped() { return sockets.at(-1)?.closedByOwner === true; },
    sockets, dialDelays,
    // A swap need not change the pid or even the port. The next daemon
    // always publishes a fresh endpoint credential.
    async replaceDaemon(round) {
      await writeFile(join(root, 'link.json'), JSON.stringify({ version: 1, port: 12345, token: `replacement-${round}`, pid: 1 }));
    },
    async removeEndpoint() { await rm(join(root, 'link.json'), { force: true }); },
  };
}

test('desktop Auto acknowledges the configured selector separately from its effective effort', async (t) => {
  const f = await fixture(t);
  const response = await f.request('set_thinking_level', { level: 'auto' });
  assert.equal(response.status, 200);
  const { data } = await response.json();
  assert.equal(data.configuredThinkingLevel, 'auto');
  assert.equal(data.thinkingLevel, 'medium');
  const reopened = (await (await f.request('get_state')).json()).data;
  assert.equal(reopened.configuredThinkingLevel, 'auto');
  assert.equal(reopened.thinkingLevel, 'medium');
  const fixed = await (await f.request('set_thinking_level', { level: 'medium' })).json();
  assert.equal(fixed.data.configuredThinkingLevel, 'medium', 'pinning the same effort exits Auto');
});

test('an unverified reasoning model can select Auto when the desktop owner offers it', async (t) => {
  const f = await fixture(t);
  f.setModel({ provider: 'fixture', id: 'fixture', reasoning: true, thinking: { unverified: true } });
  const response = await f.request('set_thinking_level', { level: 'auto' });
  assert.equal(response.status, 200);
  const { data } = await response.json();
  assert.deepEqual(data.thinkingLevels, ['off', 'auto']);
  assert.equal(data.configuredThinkingLevel, 'auto');

  f.owner.getAvailableEffortSelectors = () => ['off', 'low'];
  const refused = await f.request('set_thinking_level', { level: 'auto' });
  assert.equal(refused.status, 400, 'the model flag cannot override the runtime selector list');
  assert.equal((await refused.json()).code, 'unsupported_level');
  delete f.owner.getAvailableEffortSelectors;
  assert.equal((await (await f.request('get_state')).json()).data.thinkingLevels, undefined);
});

test('desktop fallback explanations are journalled by the owner and forwarded intact', async (t) => {
  const f = await fixture(t);
  const stream = await f.connect();
  const event = { from: 'openai/primary', to: 'anthropic/recovery', role: 'default', reason: 'Request failed: provider is overloaded' };
  await f.emit('retry_fallback_applied', event);
  const forwarded = await stream.next();
  assert.deepEqual(forwarded, { type: 'retry_fallback_applied', ...event, entryId: 'entry-0', at: 1_792_922_401_000 });
  assert.deepEqual(f.entries, [{ type: 'custom', id: 'entry-0', timestamp: '2026-10-25T10:00:01Z', customType: 'omp-pulse-model-fallback', data: { type: 'retry_fallback_applied', ...event } }]);
  const reopened = (await (await f.request('get_state')).json()).data.modelFallback;
  assert.deepEqual(reopened, forwarded, 'reopening uses the exact durable identity and explanation');
  await stream.reader.cancel();
});

test('the desktop hook leaves daemon-child fallback journalling to the child owner', async (t) => {
  const f = await fixture(t);
  process.env.OMP_PULSE_CHILD = '1';
  await f.emit('retry_fallback_applied', { from: 'p/a', to: 'p/b', role: 'default', reason: 'capacity' });
  assert.equal(f.entries.length, 0);
});

test('desktop thinking frames reach the phone without a model request', async (t) => {
  const f = await fixture(t);
  const stream = await f.connect();
  const event = { type: 'thinking_level_changed', configured: 'auto', thinkingLevel: 'high', resolved: 'high' };
  for (const listener of f.queueSubscribers) listener(event);
  assert.deepEqual(await stream.next(), event);
  await stream.reader.cancel();
});

test('a native desktop notice reaches the phone with the RPC notice fields', async (t) => {
  const f = await fixture(t);
  const stream = await f.connect();
  const notice = { type: 'notice', level: 'info', message: 'Auto-parallel: 2 subtasks: Review | Test', source: 'task' };
  for (const listener of f.queueSubscribers) listener(notice);
  assert.deepEqual(await stream.next(), notice);
  assert.equal((await (await f.request('get_state')).json()).data.isStreaming, false);
});

test('desktop state prefers the live owner todo phases, including a cleared list', async (t) => {
  const f = await fixture(t);
  const state = async () => (await (await f.request('get_state')).json()).data;
  assert.equal((await state()).todoPhases, undefined, 'an old owner is not evidence of no todos');
  const tasks = [{ content: 'Check the preview', status: 'in_progress' }];
  let phases = [{ name: 'Review', tasks }];
  f.owner.getTodoPhases = () => phases;
  assert.deepEqual((await state()).todoPhases, phases);
  phases = [];
  assert.deepEqual((await state()).todoPhases, [], 'an empty owner list can replace older transcript todos');
});

test('desktop hello seeds the new owner todo board after reconnect or conversation switch', async (t) => {
  const original = [{ name: 'Review', tasks: [{ content: 'Check the preview', status: 'in_progress' }] }];
  let phases = original;
  const f = await fixture(t, ({ owner }) => {
    owner.getTodoPhases = () => phases;
  });
  const initial = await f.connect(true);
  assert.deepEqual(await initial.next(), { type: 'todo_update', todoPhases: original });
  phases = [];
  const reconnect = await f.connect(true);
  assert.deepEqual(await reconnect.next(), { type: 'todo_update', todoPhases: [] });
  phases = [{ name: 'Release', tasks: [{ content: 'Check the notes', status: 'pending' }] }];
  await f.switchSession();
  const next = await f.connect(true);
  assert.equal(next.hello.sessionPath, f.path);
  assert.deepEqual(await next.next(), { type: 'todo_update', todoPhases: phases });
});

test('desktop todo edits can neither overwrite a later laptop edit nor race generation or compaction', async (t) => {
  const original = [{ name: 'Review', tasks: [{ content: 'Check preview', status: 'in_progress', notes: ['note'] }] }];
  const update = [{ name: 'Review', tasks: [{ content: 'Check preview', status: 'completed', notes: ['note'] }] }];
  let phases = original;
  const commits = [];
  const f = await fixture(t, ({ owner }) => {
    owner.getTodoPhases = () => phases;
    owner.commitTodoPhases = (next) => {
      phases = next;
      commits.push(next);
    };
  });
  const stream = await f.connect();
  assert.ok(stream.hello.capabilities.includes('set_todos'));
  assert.equal((await (await f.request('get_state')).json()).data.todoEditingSupported, true);
  f.setIdle(false);
  const busy = await f.request('set_todos', { phases: update, expectedPhases: original });
  assert.equal(busy.status, 409);
  assert.equal((await busy.json()).code, 'session_busy');
  f.setIdle(true);
  f.owner.isCompacting = true;
  assert.equal((await (await f.request('get_state')).json()).data.isCompacting, true);
  const compacting = await f.request('set_todos', { phases: update, expectedPhases: original });
  assert.equal(compacting.status, 409);
  assert.equal((await compacting.json()).code, 'session_busy');
  f.owner.isCompacting = false;
  const stale = await f.request('set_todos', { phases: update, expectedPhases: [] });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, 'todos_changed');
  assert.equal(commits.length, 0);
  const edit = await f.request('set_todos', { phases: update, expectedPhases: original });
  assert.equal(edit.status, 200);
  assert.deepEqual((await edit.json()).data, { todoPhases: update });
  assert.deepEqual(await stream.next(), { type: 'todo_update', todoPhases: update });
  assert.deepEqual(commits, [update]);
});

test('desktop todo tool results publish the current owner board instead of historical result details', async (t) => {
  const f = await fixture(t);
  const stream = await f.connect();
  const todoPhases = [{ name: 'Review', tasks: [{ content: 'Check preview', status: 'abandoned' }] }];
  f.owner.getTodoPhases = () => todoPhases;
  for (const listener of f.queueSubscribers) {
    listener({ type: 'tool_execution_end', toolName: 'todo', isError: true });
    listener({ type: 'tool_execution_end', toolName: 'todo', isError: false, result: { details: { phases: [] } } });
  }
  assert.deepEqual(await stream.next(), { type: 'todo_update', todoPhases });
});

test('owner continuation end stays running through maintenance and reconnect until the final end', async (t) => {
  const f = await fixture(t);
  const stream = await f.connect();
  assert.equal(stream.hello.isStreaming, false);
  f.setIdle(false);
  await f.emit('agent_start');
  assert.equal((await stream.next()).type, 'agent_start');
  // Installed OMP projects AgentSession.isTerminal=false as willContinue=true
  // for extension hooks, after the underlying model call has become idle.
  f.setIdle(true);
  await f.emit('agent_end', { messages: [], willContinue: true });
  assert.deepEqual(await stream.next(), {
    type: 'agent_end', messages: [], willContinue: true, isTerminal: false,
  });
  for (const type of ['auto_compaction_start', 'auto_compaction_end', 'auto_retry_start', 'auto_retry_end']) {
    await f.emit(type);
    assert.equal((await stream.next()).type, type);
  }
  assert.equal((await (await f.request('get_state')).json()).data.isStreaming, true);
  const refused = await f.request('compact');
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).code, 'session_busy');
  assert.equal(f.compactions, 0);
  assert.equal((await (await f.request('close_if_idle')).json()).code, 'turn_running');
  assert.equal(f.shutdowns, 0);
  await f.request('prompt', { text: 'Continue with this too' });
  assert.deepEqual(f.sent, [{ text: 'Continue with this too', images: undefined, streamingBehavior: 'steer' }]);
  await stream.reader.cancel();
  const resumed = await f.connect();
  assert.equal(resumed.hello.isStreaming, true, 'a paused owner must not reconnect as idle');
  // No fresh agent_start is required between maintenance and the real end.
  await f.emit('agent_end', { messages: [], willContinue: false });
  assert.equal((await resumed.next()).isTerminal, true);
  assert.equal((await (await f.request('get_state')).json()).data.isStreaming, false);
  await resumed.reader.cancel();
  const idle = await f.connect();
  assert.equal(idle.hello.isStreaming, false);
  await idle.reader.cancel();
});

test('an omp loop waiting on background work stops streaming, survives hello, and clears on wake or end', async (t) => {
  const f = await fixture(t);
  const stream = await f.connect();
  const state = async () => (await (await f.request('get_state')).json()).data;
  await f.emit('agent_start');
  assert.equal((await stream.next()).type, 'agent_start');
  // The extension runner maps the raw AgentSession agent_pause to this per-loop event.
  const waiting = { messages: [], willContinue: true, awaitingAsyncWork: true };
  await f.emit('agent_end', waiting);
  assert.deepEqual(await stream.next(), {
    type: 'agent_end', ...waiting, isTerminal: false, yielded: true,
  });
  assert.equal((await state()).isStreaming, false);
  assert.equal((await state()).hasPendingAsyncWork, true);
  assert.equal((await (await f.request('close_if_idle')).json()).code, 'turn_running');

  const reconnected = await f.connect();
  assert.equal(reconnected.hello.isStreaming, false);
  assert.equal(reconnected.hello.awaitingAsyncWork, true);
  await f.emit('agent_start');
  assert.equal((await reconnected.next()).type, 'agent_start');
  assert.equal((await state()).isStreaming, true);
  assert.equal((await state()).hasPendingAsyncWork, false);

  await f.emit('agent_end', waiting);
  await reconnected.next();
  await f.emit('agent_end', { messages: [] });
  assert.equal((await reconnected.next()).isTerminal, true);
  assert.equal((await state()).isStreaming, false);
  assert.equal((await state()).hasPendingAsyncWork, false);
  assert.notEqual((await f.connect()).hello.awaitingAsyncWork, true);
});

test('an older desktop reports a quiet async wait on binding and after a continuation', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let pending = true;
  const f = await fixture(t, ({ owner }) => Object.assign(owner, {
    isStreaming: false, hasPendingAsyncWork: () => pending,
  }));
  const stream = await f.connect();
  assert.equal(stream.hello.awaitingAsyncWork, true);
  assert.equal(stream.hello.isStreaming, false);
  for (const busy of ['isStreaming', 'isRetrying', 'isCompacting']) {
    f.owner[busy] = true;
    await f.emit('agent_start');
    await stream.next();
    await f.emit('agent_end', { messages: [], willContinue: true });
    assert.equal((await stream.next()).awaitingAsyncWork, undefined);
    t.mock.timers.tick(20_000);
    f.owner[busy] = false;
    t.mock.timers.tick(5_000);
    assert.deepEqual(stream.socket.frames, [], busy);
    t.mock.timers.tick(10_000);
    assert.deepEqual(stream.socket.frames.splice(0), [
      { type: 'agent_end', messages: [], isTerminal: false, awaitingAsyncWork: true, yielded: true },
    ]);
  }
  pending = false;
  await f.emit('agent_start');
  await f.emit('agent_end', { messages: [], willContinue: true });
  t.mock.timers.tick(20_000);
  assert.equal((await (await f.request('get_state')).json()).data.hasPendingAsyncWork, false);
});

test('a run that omp meant to go on with, and that only waits now, is reported', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = await fixture(t);
  const stream = await f.connect();
  const waiting = { type: 'agent_end', messages: [], isTerminal: false, awaitingAsyncWork: true, yielded: true };
  const run = (state) => Object.assign(f.owner, { isRunActive: true, isStreaming: false, isRetrying: false, wakeSources: { jobs: [{}] } }, state);
  const pause = async () => {
    await f.emit('agent_start');
    await stream.next();
    await f.emit('agent_end', { messages: [], willContinue: true });
    assert.equal((await stream.next()).awaitingAsyncWork, undefined);
  };

  // A retry is on its way, then dropped. The dev server is still running.
  run({ isRetrying: true });
  await pause();
  t.mock.timers.tick(60_000);
  run({});
  t.mock.timers.tick(5_000);
  assert.deepEqual(stream.socket.frames, [], 'the retry may be about to start');
  t.mock.timers.tick(5_000);
  assert.deepEqual(await stream.next(), waiting);
  t.mock.timers.tick(60_000);
  assert.deepEqual(stream.socket.frames, [], 'said once');
  assert.equal((await f.connect()).hello.awaitingAsyncWork, true);
});

test('a run that goes on, ends or has nothing to wait for is not reported as waiting', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = await fixture(t);
  const stream = await f.connect();
  const quiet = { isRunActive: true, hasPendingAsyncWork: () => true, isStreaming: false, wakeSources: { jobs: [{}] } };
  for (const [state, next] of [
    [{ isStreaming: true }, undefined], [{ isCompacting: true }, undefined], [{ wakeSources: undefined }, undefined],
    [{ isRunActive: false }, undefined], [{}, 'agent_start'], [{}, 'agent_end'],
  ]) {
    Object.assign(f.owner, quiet, { isCompacting: false }, state);
    await f.emit('agent_end', { messages: [], willContinue: true });
    await stream.next();
    t.mock.timers.tick(5_000);
    if (next) {
      await f.emit(next, { messages: [] });
      await stream.next();
    }
    t.mock.timers.tick(60_000);
    assert.deepEqual(stream.socket.frames, [], JSON.stringify([state, next]));
  }
});

test('a run that stops while the daemon is away reaches it with the next hello, once', async (t) => {
  const f = await fixture(t);
  const said = (text, stopReason = 'stop') => ({ type: 'message_end', message: { role: 'assistant', stopReason, content: [{ type: 'text', text }] } });
  const end = { type: 'agent_end', messages: [], isTerminal: true };
  /** The daemon is gone while `during` happens; what its next hello brings. */
  const away = async (stream, during) => {
    stream.socket.drop();
    await during();
    return f.connect();
  };
  let stream = await f.connect();
  assert.equal(stream.hello.missed, undefined);

  await f.emit('agent_start');
  stream = await away(stream, async () => {
    await f.emit('message_end', said('Tests pass.'));
    await f.emit('message_end', { message: { role: 'user', content: 'Thanks' } });
    await f.emit('agent_end', { messages: [said('Tests pass.').message] });
  });
  assert.equal(stream.hello.isStreaming, false);
  assert.deepEqual(stream.hello.missed, [said('Tests pass.'), end]);
  stream = await f.connect();
  assert.equal(stream.hello.missed, undefined, 'told once');

  // The daemon heard the words, and not that they were the last. Another daemon
  // may be the one that hears the end.
  await f.emit('agent_start');
  await f.emit('message_end', said('', 'aborted'));
  stream = await away(stream, () => f.emit('agent_end', { messages: [] }));
  assert.deepEqual(stream.hello.missed, [said('', 'aborted'), end]);

  // The agent waits for background work.
  await f.emit('agent_start');
  stream = await away(stream, () => f.emit('agent_end', { messages: [], willContinue: true, awaitingAsyncWork: true }));
  assert.equal(stream.hello.awaitingAsyncWork, true);
  assert.deepEqual(stream.hello.missed.map(({ type, isTerminal, awaitingAsyncWork }) => ({ type, isTerminal, awaitingAsyncWork })),
    [{ type: 'agent_end', isTerminal: false, awaitingAsyncWork: true }]);

  // The run goes on: only what it said meanwhile is missing.
  await f.emit('agent_start');
  stream = await away(stream, async () => {
    await f.emit('message_end', said('Running the tests.'));
    await f.emit('agent_end', { messages: [], willContinue: true });
  });
  assert.equal(stream.hello.isStreaming, true);
  assert.deepEqual(stream.hello.missed, [said('Running the tests.')]);
  await f.emit('agent_end', { messages: [] });
  assert.equal((await stream.next()).isTerminal, true);
  assert.equal((await f.connect()).hello.missed, undefined);
});

test('a missed end that is no longer news, or too large, is not carried along', async (t) => {
  const f = await fixture(t);
  const now = Date.now;
  t.after(() => { Date.now = now; });
  const away = async (during) => {
    const { socket } = await f.connect();
    await f.emit('agent_start');
    socket.drop();
    await during();
    return (await f.connect()).hello.missed;
  };
  const finish = () => f.emit('agent_end', { messages: [] });

  assert.equal(await away(async () => {
    await finish();
    await f.emit('agent_start');
  }), undefined, 'another run has started');
  assert.equal(await away(async () => {
    await finish();
    await f.switchSession();
  }), undefined, 'the terminal has moved to another chat');
  assert.deepEqual((await away(async () => {
    await f.emit('message_end', { message: { role: 'assistant', stopReason: 'stop', content: 'x'.repeat(300_000) } });
    await finish();
  })).map(({ type }) => type), ['agent_end']);
  assert.equal(await away(async () => {
    await finish();
    Date.now = () => now() + 11 * 60_000;
  }), undefined, 'the user started the daemon much later');
});

test('aborts and terminal errors clear only on the owner end, not on the control request', async (t) => {
  const f = await fixture(t);
  const stream = await f.connect();
  for (const stopReason of ['aborted', 'error', 'stop']) {
    f.setIdle(false);
    await f.emit('agent_start');
    await stream.next();
    f.setIdle(true);
    await f.emit('agent_end', { messages: [], isTerminal: false });
    assert.equal((await stream.next()).isTerminal, false, 'preserve an explicit nonterminal owner end too');
    const response = await f.request('abort');
    assert.equal((await response.json()).data.isStreaming, true);
    await f.emit('agent_end', { messages: [{ role: 'assistant', stopReason }] });
    assert.equal((await stream.next()).isTerminal, true);
    assert.equal((await (await f.request('get_state')).json()).data.isStreaming, false);
  }
  assert.equal(f.aborts, 3);
  await stream.reader.cancel();
});

test('desktop Continue is only offered for a resumable conversation and acknowledges native admission', async (t) => {
  const f = await fixture(t);
  const state = async () => (await (await f.request('get_state')).json()).data;
  assert.equal((await state()).runControls.resume, false);
  const continuation = Promise.withResolvers();
  f.owner.resume = ({ onAdmitted }) => {
    onAdmitted();
    return continuation.promise;
  };
  f.owner.messages = [{ role: 'assistant', content: 'Initial greeting' }];
  assert.equal((await state()).runControls.resume, false);
  f.owner.messages = [{ role: 'compactionSummary', summary: 'Older conversation' }];
  assert.equal((await state()).runControls.resume, true);
  const response = await f.request('resume');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ok, true);
  continuation.resolve();
});

test('desktop Interrupt and send defers the decision to the owner queue and never withdraws it', async (t) => {
  const f = await fixture(t);
  assert.equal((await (await f.request('get_state')).json()).data.runControls.deliverQueue, false);
  f.owner.isStreaming = true;
  f.owner.hasInterruptibleInput = false;
  assert.equal((await (await f.request('get_state')).json()).data.runControls.deliverQueue, true);
  const deliver = async () => (await (await f.request('abort_and_deliver_queue')).json()).data.aborted;
  assert.equal(await deliver(), false, 'empty Enter must not stop the current run');
  assert.deepEqual(f.ownerCalls, []);
  f.owner.hasInterruptibleInput = true;
  f.queues.steering.push({ text: 'Next question' });
  assert.equal(await deliver(), true);
  assert.deepEqual(f.ownerCalls, [['abort', { reason: 'Interrupted by user', deliverQueuedMessages: true, detachTools: true }]]);
  assert.equal(f.queues.steering[0].text, 'Next question', 'the owner takes the original queue into its continuation');
});

test('a desktop role model selection applies through the owner and reports its newly loaded efforts', async (t) => {
  const f = await fixture(t);
  const model = { provider: 'fixture', id: 'discovery', reasoning: true, thinking: { unverified: true } };
  f.context.modelRegistry = { find: (provider, id) => provider === model.provider && id === model.id ? model : undefined };
  f.owner.setModel = async (selected, role) => {
    f.ownerCalls.push(['setModel', selected.id, role]);
    f.setModel(selected);
    return { switched: true };
  };
  const response = await f.request('set_model', { provider: model.provider, modelId: model.id, role: 'slow', thinkingLevel: 'auto' });
  assert.equal(response.status, 200);
  const { data } = await response.json();
  assert.deepEqual(f.ownerCalls, [['setModel', model.id, 'slow']]);
  assert.equal(data.model.id, model.id);
  assert.equal(data.configuredThinkingLevel, 'auto');
  assert.deepEqual(data.thinkingLevels, ['off', 'auto']);
});

test('Stop and state reads reach a desktop turn or compaction the phone itself started', async (t) => {
  const f = await fixture(t, undefined, undefined, {
    loadAcpBuiltins: async () => ({ executeAcpBuiltinSlashCommand: async () => ({ prompt: 'Commit the changes' }) }),
  });
  // The turn is accepted at once and never finishes on its own.
  f.setSubmission((_text, options) => { options.onPromptAdmitted(); return new Promise(() => {}); });
  const commit = await (await f.request('session_command', { text: '/commit' })).json();
  assert.deepEqual(commit.data, { output: '', agentInvoked: true });
  assert.equal((await f.request('abort')).status, 200);
  assert.equal(f.aborts, 1);

  const compaction = Promise.withResolvers();
  f.context.getContextUsage = () => undefined;
  f.context.compact = () => compaction.promise;
  const compacted = f.request('compact');
  assert.equal((await f.request('get_state')).status, 200);
  assert.equal((await f.request('abort')).status, 200);
  assert.equal(f.aborts, 2);
  compaction.resolve();
  assert.equal((await compacted).status, 200);
});

test('clearing context and rewinding wait on the owner events they raise without blocking them', async (t) => {
  const f = await fixture(t);
  f.owner.resetSessionContext = async () => { await f.emit('session_clear'); return true; };
  assert.equal((await (await f.request('clear_context')).json()).data.cleared, true);

  f.context.sessionManager.getEntry = (id) => ({ id });
  f.context.sessionManager.appendCustomEntry = (type, data) => f.entries.push({ type, data });
  f.owner.navigateTree = async () => {
    // omp asks this extension before it moves, and tells it after.
    if ((await f.emit('session_before_tree'))?.cancel) return { cancelled: true };
    await f.emit('session_tree');
    return { cancelled: false, editorText: 'Fix the tests' };
  };
  assert.deepEqual((await (await f.request('tree_goto', { entryId: 'entry-1' })).json()).data,
    { cancelled: false, editorText: 'Fix the tests' });
});

test('a long-running desktop omp offers and accepts a model released after it started', async (t) => {
  const old = { provider: 'fixture', id: 'old', name: 'Old' };
  const released = { provider: 'fixture', id: 'released', name: 'Released', reasoning: true, thinking: { efforts: ['low'] } };
  const later = { ...released, id: 'later', name: 'Later' };
  let loaded = [old];
  const calls = [];
  const registry = {
    find: (provider, id) => loaded.find(model => model.provider === provider && model.id === id),
    async refresh(strategy, options) { calls.push([strategy, options.keepSuppressedSelectors]); loaded = [old, released]; },
    async refreshProvider(provider) { calls.push([provider]); loaded = [old, released, later]; },
  };
  const f = await fixture(t, ({ owner, context }) => { owner.modelRegistry = registry; context.modelRegistry = registry; }, undefined, {
    loadPicker: async () => ({ RpcModelPicker: class { query() { return { rows: loaded, recent: 0, total: loaded.length }; } } }),
  });
  const ids = async () => (await (await f.request('get_model_picker', { query: '' })).json()).data.rows.map(({ id }) => id);
  assert.deepEqual(await ids(), ['old', 'released'], 'the first answer already includes it');
  await ids();
  assert.deepEqual(calls, [['online-if-uncached', true]], 'searching does not refresh on every keystroke');

  f.owner.setModel = async (model) => { f.setModel(model); return { switched: true }; };
  const choose = (modelId) => f.request('set_model', { provider: 'fixture', modelId, role: 'slow' });
  assert.equal((await (await choose('later')).json()).data.model.id, 'later', 'a model this omp had not heard of is fetched, then set');
  assert.deepEqual(calls.at(-1), ['fixture']);
  const missing = await choose('never');
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, 'model_not_found');
});

test('a model refresh that hangs or fails still answers with the models already loaded', async (t) => {
  for (const refresh of [() => new Promise(() => {}), async () => { throw new Error('offline'); }]) {
    const registry = { refresh };
    const f = await fixture(t, ({ owner }) => { owner.modelRegistry = registry; }, undefined, {
      loadPicker: async () => ({ RpcModelPicker: class { query() { return { rows: [{ provider: 'p', id: 'm', name: 'M' }], recent: 0, total: 1 }; } } }),
    });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const answer = f.request('get_model_picker', { query: '' });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await new Promise(setImmediate);
    t.mock.timers.tick(4_000);
    assert.equal((await (await answer).json()).data.rows.length, 1);
    t.mock.timers.reset();
  }
});

test('desktop Stop withdraws both queues with original photos before awaiting owner abort', async (t) => {
  const f = await fixture(t);
  await f.emit('agent_start');
  const image = { type: 'image', data: 'original-photo'.repeat(50_000), mimeType: 'image/png' };
  const steering = { text: '  keep whitespace\n', images: [image] };
  const followUp = { text: '', images: [{ type: 'image', data: 'image-only', mimeType: 'image/jpeg' }] };
  f.queues.steering.push(steering);
  f.queues.followUp.push(followUp, { text: 'last queued message' });
  let release;
  let entered;
  const abortEntered = new Promise((resolve) => { entered = resolve; });
  f.setAbortOwner(() => { entered(); return new Promise((resolve) => { release = resolve; }); });
  const stopping = f.request('abort_and_restore_queue');
  await abortEntered;
  assert.deepEqual(f.queues, { steering: [], followUp: [] }, 'queue withdrawal precedes abort so it cannot auto-send after Stop');
  const journal = await f.recoveries();
  assert.equal(journal.length, 1, 'withdrawal is durable before abort or HTTP delivery finishes');
  assert.deepEqual(journal[0].data.steering, [steering]);
  assert.deepEqual(journal[0].data.followUp, [followUp, { text: 'last queued message' }]);
  release();
  const response = await stopping;
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).data, {
    steering: [steering], followUp: [followUp, { text: 'last queued message' }], recoveryId: journal[0].id,
  });
  assert.deepEqual(f.ownerCalls, [
    ['clearQueue', { forInterrupt: true }],
    ['abort', { reason: 'Interrupted by user', detachTools: true }],
  ]);
  assert.equal(f.aborts, 0, 'restoring Stop uses authoritative AgentSession abort, not the fire-and-forget context callback');
  assert.equal((await (await f.request('get_state')).json()).data.isStreaming, true, 'owner end alone settles activity');
});

test('desktop Stop only detaches background-capable tools when user input was recovered', async (t) => {
  const f = await fixture(t);
  const killed = [];
  f.owner.abort = async ({ detachTools }) => { if (!detachTools) killed.push('background-capable bash'); };
  f.queues.followUp.push({ text: 'Change direction' });
  const restored = await (await f.request('abort_and_restore_queue')).json();
  assert.deepEqual(restored.data.followUp, [{ text: 'Change direction' }]);
  assert.deepEqual(killed, []);
  await f.request('abort_and_restore_queue');
  assert.deepEqual(killed, ['background-capable bash']);
});

test('desktop queued edit selects exact duplicate identity and its own photos, including image-only input', async (t) => {
  const f = await fixture(t);
  await f.emit('agent_start');
  const first = { text: ' duplicate \n', images: [{ type: 'image', data: 'original-first', mimeType: 'image/png' }] };
  const second = { text: first.text, images: [{ type: 'image', data: 'original-second', mimeType: 'image/jpeg' }] };
  f.queues.steering.push(first, second);
  f.queues.followUp.push({ text: '', images: [{ type: 'image', data: 'only-photo', mimeType: 'image/webp' }] });
  const snapshot = (await (await f.request('get_state')).json()).data.queuedMessages;
  const take = async (itemId, queue) => {
    const data = (await (await f.request('remove_queued_message', { itemId, queue })).json()).data;
    if (data.removed) {
      // The journal is keyed by the owner-issued item, never by the text.
      const saved = (await f.recoveries()).find((entry) => entry.id === data.recoveryId);
      assert.equal(saved.itemId, itemId);
      assert.deepEqual(saved.data, data);
      delete data.recoveryId;
    }
    return data;
  };
  assert.deepEqual(await take(snapshot.steeringIds[1], 'steering'), { removed: true, text: second.text, images: second.images });
  assert.deepEqual(f.queues.steering, [first]);
  assert.deepEqual(await take(snapshot.followUpIds[0], 'followUp'), { removed: true, text: '[Image]', images: [{ type: 'image', data: 'only-photo', mimeType: 'image/webp' }] });
  assert.deepEqual(await take(snapshot.steeringIds[0], 'followUp'), { removed: false }, 'never remove a different queue match');
  assert.deepEqual(await take(snapshot.steeringIds[1], 'steering'), { removed: false }, 'retired selectors never match a duplicate');
  assert.equal(f.aborts, 0);
});

test('unsupported desktop recovery refuses before mutation while plain notification Stop is unchanged', async (t) => {
  const f = await fixture(t);
  f.queues.steering.push({ text: '', images: [{ type: 'image', data: 'must-remain', mimeType: 'image/png' }] });
  delete f.owner.agent;
  let response = await f.request('remove_queued_message', { itemId: 'missing', queue: 'steering' });
  assert.equal(response.status, 502);
  assert.equal((await response.json()).code, 'unsupported_owner_api');
  delete f.owner.abort;
  response = await f.request('abort_and_restore_queue');
  assert.equal(response.status, 502);
  assert.equal((await response.json()).code, 'unsupported_owner_api');
  assert.deepEqual(f.ownerCalls, [], 'feature detection must finish before clearQueue');
  assert.equal(f.queues.steering[0].images[0].data, 'must-remain');
  assert.equal((await f.request('abort')).status, 200);
  assert.equal(f.aborts, 1);
  assert.equal(f.queues.steering.length, 1, 'plain Stop must not withdraw the queue');
});

test('desktop recovery rejects a stale session binding and preserves actual owner loss flags', async (t) => {
  const f = await fixture(t);
  const oldPath = f.path;
  await f.switchSession();
  const refused = await f.request('abort_and_restore_queue', {}, oldPath);
  assert.equal(refused.status, 409);
  assert.deepEqual(f.ownerCalls, []);
  const nativeClear = f.owner.clearQueue;
  f.owner.clearQueue = (options) => ({ ...nativeClear(options), imagesDropped: true, truncated: true });
  f.queues.followUp.push({ text: 'native text prefix' });
  const restored = await (await f.request('abort_and_restore_queue')).json();
  const [saved] = await f.recoveries();
  assert.equal(saved.id, restored.data.recoveryId);
  delete restored.data.recoveryId;
  assert.deepEqual(restored.data, { steering: [], followUp: [{ text: 'native text prefix' }], imagesDropped: true, truncated: true });
});

test('lost withdrawal response keeps recoverable photos across bridge reconnect and navigation', async (t) => {
  const f = await fixture(t);
  await f.emit('agent_start');
  const originalPath = f.path;
  const images = [{ type: 'image', data: 'desktop-only-photo', mimeType: 'image/png' }];
  f.queues.followUp.push({ text: 'recover this [Photo 1]', images });
  const snapshot = (await (await f.request('get_state')).json()).data.queuedMessages;
  await f.request('remove_queued_message', { itemId: snapshot.followUpIds[0], queue: 'followUp' });
  const saved = await f.recoveries();
  assert.equal(saved.length, 1);
  const stream = await f.connect();
  await stream.reader.cancel();
  assert.deepEqual(await f.recoveries(), saved, 'opening a stream is not acknowledgement');
  await f.switchSession();
  assert.deepEqual(await f.recoveries(), [], 'recovery is scoped to original session');
  assert.deepEqual((await f.recoveries(originalPath))[0].data.images, images);
  assert.deepEqual(f.sent, [], 'recovery never automatically submits input');
});

test('a discarded message leaves no draft to replay when the phone loses the reply', async (t) => {
  const f = await fixture(t);
  await f.emit('agent_start');
  const photo = { type: 'image', data: 'first-photo', mimeType: 'image/png' };
  f.queues.followUp.push({ text: 'same words', images: [photo] }, { text: 'same words' });
  const { followUpIds: [first, second] } = (await (await f.request('get_state')).json()).data.queuedMessages;
  const take = async (itemId, discard) => (await (await f.request('remove_queued_message', { itemId, queue: 'followUp', discard })).json()).data;
  const removed = await take(first, true);
  assert.equal(removed.removed, true);
  assert.deepEqual(await f.recoveries(), []);
  assert.deepEqual(removed, { removed: true });
  assert.equal((await take(first, true)).removed, false);
  assert.equal((await take(second, false)).removed, true);
  assert.deepEqual((await f.recoveries()).map(entry => entry.itemId), [second]);
});

test('one owner-issued item is one journal record however often its withdrawal is replayed', async (t) => {
  const f = await fixture(t);
  await f.emit('agent_start');
  f.queues.followUp.push({ text: 'same preview' }, { text: 'same preview' });
  const snapshot = (await (await f.request('get_state')).json()).data.queuedMessages;
  const [a, b] = snapshot.followUpIds;
  const first = (await (await f.request('remove_queued_message', { itemId: a, queue: 'followUp' })).json()).data;
  const again = (await (await f.request('remove_queued_message', { itemId: a, queue: 'followUp' })).json()).data;
  assert.deepEqual(again, { removed: false }, 'a retired item never withdraws its twin');
  assert.equal((await f.recoveries()).length, 1);
  const second = (await (await f.request('remove_queued_message', { itemId: b, queue: 'followUp' })).json()).data;
  assert.notEqual(first.recoveryId, second.recoveryId);
  assert.equal((await f.recoveries()).length, 2);
});

test('desktop queues seed owner state and subscribe only to the current session queue events', async (t) => {
  const f = await fixture(t);
  f.queues.steering.push({ text: '' });
  const snapshot = (await (await f.request('get_state')).json()).data.queuedMessages;
  assert.deepEqual(snapshot.steering, ['']); assert.deepEqual(snapshot.followUp, []);
  assert.equal(typeof snapshot.steeringIds[0], 'string');
  const stream = await f.connect();
  const [stale] = f.queueSubscribers;
  f.queues.followUp.push({ text: 'next' });
  f.emitQueue();
  let event = await stream.next();
  assert.deepEqual(event.steering, ['']); assert.deepEqual(event.followUp, ['next']);
  assert.equal(event.steeringIds[0], snapshot.steeringIds[0]);
  await f.switchSession();
  assert.equal(f.queueSubscribers.size, 1, 'navigation replaces, rather than duplicates, native subscriptions');
  await stream.reader.cancel();
  const next = await f.connect();
  stale({ type: 'queue_update', steering: ['wrong conversation'], followUp: [] });
  f.emitQueue();
  event = await next.next();
  assert.deepEqual(event.steering, ['']); assert.deepEqual(event.followUp, ['next']);
  assert.equal(event.steeringIds[0], snapshot.steeringIds[0]);
  await next.reader.cancel();
  await f.emit('session_shutdown');
  assert.equal(f.queueSubscribers.size, 0);
});

test('a desktop follow-up loses editing authority when dequeued, even before its chip text changes', { timeout: 1500 }, async (t) => {
  const message = { role: 'user', content: 'Next prompt' };
  let held = [message], delivering = [], changed;
  const f = await fixture(t, ({ owner }) => {
    owner.agent.peekFollowUpQueue = () => held;
    owner.agent.peekDeliveringMessages = queue => queue === 'followUp' ? delivering : [];
    owner.agent.onQueueChange = (listener) => { changed = listener; return () => { changed = undefined; }; };
  });
  const stream = await f.connect();
  const snapshot = (await (await f.request('get_state')).json()).data.queuedMessages;
  held = [];
  delivering = [message];
  changed();
  const taken = await stream.next();
  assert.equal(taken.type, 'queue_update');
  assert.deepEqual(taken.followUp, snapshot.followUp);
  assert.match(taken.followUpIds[0], /^taken-/);
  assert.notEqual(taken.followUpIds[0], snapshot.followUpIds[0]);
});

test('owner navigation and shutdown close streams without inventing terminal completion', async (t) => {
  const f = await fixture(t);
  const stream = await f.connect();
  await f.emit('agent_start');
  await stream.next();
  await f.emit('agent_end', { messages: [], willContinue: true });
  await stream.next();
  await f.switchSession();
  assert.equal(await stream.next(), undefined);
  const nextSession = await f.connect();
  assert.equal(nextSession.hello.isStreaming, false, 'the old turn cannot leak into a new binding');
  await f.emit('agent_start');
  await nextSession.next();
  await f.emit('session_shutdown');
  assert.equal(await nextSession.next(), undefined, 'transport loss is not a terminal agent_end');
  assert.equal(f.stopped, true);
  await f.emit('session_start');
  const restarted = await f.connect();
  assert.equal(restarted.hello.isStreaming, false);
  await restarted.reader.cancel();
});

test('a daemon that stops reading is dropped, not buffered, while a continuing turn stays running', async (t) => {
  const f = await fixture(t);
  const stream = await f.connect();
  await f.emit('agent_start');
  await stream.next();
  await f.emit('agent_end', { messages: [], willContinue: true });
  await stream.next();
  // One queue-recovery reply may sit in the socket buffer; a byte more means
  // the daemon is not draining it.
  stream.socket.bufferedAmount = 64 * 1024 * 1024 + 1;
  await f.emit('auto_retry_start', { attempt: 1 });
  assert.equal(await stream.next(), undefined, 'the event is dropped with the link, not queued behind it');
  assert.equal(stream.socket.closedByOwner, true);
  const resumed = await f.connect();
  assert.notEqual(resumed.socket, stream.socket);
  assert.equal(resumed.hello.isStreaming, true);
  await resumed.reader.cancel();
});

test('the owner dials the published endpoint and its hello names itself and its conversation', async (t) => {
  const f = await fixture(t);
  const { socket, hello } = await f.connect();
  assert.equal(socket.url, 'ws://127.0.0.1:12345/link');
  assert.equal(socket.headers.authorization, 'Bearer fixture-token');
  assert.equal(hello.protocol, 3);
  assert.equal(hello.pid, process.pid);
  assert.equal(hello.sessionPath, f.path);
  assert.equal(hello.agentId, 'main');
  for (const capability of ['prompt', 'abort', 'abort_and_restore_queue', 'remove_queued_message', 'discard_queued_message', 'rename', 'close_if_idle']) {
    assert.ok(hello.capabilities.includes(capability), capability);
  }
  // A request for another conversation is refused by the owner itself.
  const other = await f.request('get_state', {}, `${f.path}.other`);
  assert.equal(other.status, 409);
  assert.equal((await other.json()).code, 'session_mismatch');
  // Moving to another conversation rebinds the same socket with a new hello.
  await f.switchSession();
  const rebound = await f.connect();
  assert.equal(rebound.socket, socket);
  assert.equal(rebound.hello.sessionPath, f.path);
  assert.notEqual(rebound.hello.sessionPath, hello.sessionPath);
});

test('each daemon update gets a fresh dial even during the same reply', async (t) => {
  const f = await fixture(t);
  f.setIdle(false);
  await f.emit('agent_start');
  let link = await f.connect();
  for (let round = 1; round <= 8; round++) {
    await f.replaceDaemon(round);
    link.socket.drop();
    link = await f.connect();
    assert.equal(link.hello.isStreaming, true);
    assert.equal(link.hello.sessionPath, f.path);
  }
  // At five seconds the daemon has already announced the owner as gone.
  assert.deepEqual(f.dialDelays, [], 'an update is not another failure of the last daemon');
});

test('a short-lived socket to the same daemon still backs off', async (t) => {
  const f = await fixture(t);
  for (let attempt = 0; attempt <= 8; attempt++) await f.connect();
  assert.deepEqual(f.dialDelays, [250, 500, 1000, 2000, 5000, 15000, 15000]);
});

test('without a daemon the owner backs off, and stops dialling when omp shuts down', async (t) => {
  const f = await fixture(t);
  await f.emit('session_shutdown');
  await f.removeEndpoint();
  const before = f.sockets.length;
  f.dialDelays.length = 0;
  await f.emit('session_start');
  while (f.dialDelays.length < 4) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.dialDelays.slice(0, 4), [250, 500, 1000, 2000]);
  assert.equal(f.sockets.length, before, 'nothing is dialled without a published endpoint');
  await f.emit('session_shutdown');
  const settled = f.dialDelays.length;
  for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.dialDelays.length, settled);
});

test('a refused hello is explained once and slows the dials to the last cadence', async (t) => {
  const f = await fixture(t);
  const first = await f.connect();
  const refusal = JSON.stringify({ type: 'refused', reason: 'desktop link protocol 2 is not the daemon\'s 3' });
  first.socket.onmessage({ data: refusal });
  f.dialDelays.length = 0;
  first.socket.drop();
  const second = await f.connect();
  second.socket.onmessage({ data: refusal });
  second.socket.drop();
  await f.connect();
  assert.deepEqual(f.dialDelays, [15000, 15000]);
  const notices = f.terminalCalls.filter(([method, message]) => method === 'notify' && String(message).startsWith('omp-pulse: desktop link protocol'));
  assert.equal(notices.length, 1);
  assert.equal(notices[0][2], 'warning');
});

test('an idle omp with a dialog open is not closed from the phone', async (t) => {
  const f = await fixture(t);
  const stream = await f.connect();
  const picked = f.ui.select('Model', ['Fast', 'Deep']);
  await stream.next();
  const refused = await (await f.request('close_if_idle')).json();
  assert.equal(refused.code, 'turn_running');
  f.terminalDialogs[0].answer('Fast');
  assert.equal(await picked, 'Fast');
  assert.equal((await (await f.request('close_if_idle')).json()).ok, true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(f.shutdowns, 1);
});

const answer = (f, response) => f.request('answer_dialog', { response: { type: 'extension_ui_response', ...response } });

test('a terminal dialog reaches the phone, and the phone\'s answer dismisses it in the terminal', async (t) => {
  const f = await fixture(t);
  const stream = await f.connect();
  const picked = f.ui.select('Pick one', ['Alpha', { label: 'Beta', description: 'the second' }], {
    timeout: 30_000, selectionMarker: 'checkbox', checkedIndices: [0], markableCount: 1, initialIndex: 0,
  });
  const asked = await stream.next();
  assert.deepEqual(asked, {
    type: 'extension_ui_request', id: asked.id, method: 'select', title: 'Pick one',
    options: ['Alpha', 'Beta'], optionDetails: [{}, { description: 'the second' }], timeout: 30_000,
    selectionMarker: 'checkbox', checkedIndices: [0], markableCount: 1, initialIndex: 0,
  });
  assert.equal(f.terminalDialogs.length, 1, 'the terminal shows its own dialog');
  assert.deepEqual(f.terminalDialogs[0].args, ['Pick one', ['Alpha', { label: 'Beta', description: 'the second' }]]);

  const wrong = await answer(f, { id: asked.id, value: 'Gamma' });
  assert.equal(wrong.status, 400);
  assert.equal((await wrong.json()).code, 'invalid_answer');
  assert.equal(f.terminalDialogs[0].dismissed, false, 'an answer that does not fit leaves the question open');

  assert.equal((await answer(f, { id: asked.id, value: 'Beta' })).status, 200);
  assert.equal(await picked, 'Beta');
  assert.equal(f.terminalDialogs[0].dismissed, true);
  assert.deepEqual(await stream.next(), { type: 'extension_ui_request', id: `${asked.id}:end`, method: 'cancel', targetId: asked.id });
  const late = await answer(f, { id: asked.id, value: 'Alpha' });
  assert.equal(late.status, 409);
  assert.equal((await late.json()).code, 'dialog_gone');
});

test('a terminal answer withdraws the phone\'s copy without dismissing anything', async (t) => {
  const f = await fixture(t);
  const stream = await f.connect();
  const confirmed = f.ui.confirm('Overwrite?', 'The file exists.');
  const asked = await stream.next();
  assert.equal(asked.method, 'confirm');
  assert.equal(asked.message, 'The file exists.');
  f.terminalDialogs[0].answer(true);
  assert.equal(await confirmed, true);
  assert.equal(f.terminalDialogs[0].dismissed, false);
  assert.equal((await stream.next()).targetId, asked.id);
  assert.equal((await answer(f, { id: asked.id, confirmed: false })).status, 409);
});

function exampleReview(overrides = {}) {
  return {
    reviewId: 'review-one', sessionId: 'fixture-session', title: 'Migrate the queue',
    planFilePath: 'local://queue-plan.md', planContent: '## First step\nKeep queue identity.',
    options: [
      { id: 'execute', label: 'Approve and execute', disabled: false },
      { id: 'keep', label: 'Keep ~48k tokens', disabled: true },
      { id: 'refine', label: 'Refine plan', disabled: false },
      { id: 'save', label: 'Save', disabled: false },
    ],
    tiers: [{ role: 'default', provider: 'fixture', model: 'model' }],
    ...overrides,
  };
}

test('desktop plan review offers a preview and the enabled native choices, then applies the stable ID once', async (t) => {
  const f = await fixture(t);
  const stream = await f.connect();
  await f.openReview(exampleReview());
  const offered = await stream.next();
  assert.equal(offered.method, 'select');
  assert.equal(offered.title, 'Plan ready: Migrate the queue\n\n## First step\nKeep queue identity.');
  assert.deepEqual(offered.options, ['Approve and execute', 'Refine plan', 'Save']);
  assert.ok(offered.optionDetails.every(({ description }) => description.length > 0));
  assert.equal(f.terminalDialogs.length, 0, 'the existing terminal overlay is not opened a second time');
  assert.equal((await answer(f, { id: offered.id, value: 'Keep ~48k tokens' })).status, 400);
  assert.equal((await answer(f, { id: offered.id, value: 'Approve and execute' })).status, 200);
  assert.equal((await stream.next()).targetId, offered.id);
  assert.deepEqual(f.reviewChoices, [{ reviewId: 'review-one', choice: 'execute', input: undefined }]);
  assert.equal((await answer(f, { id: offered.id, value: 'Approve and execute' })).status, 409);
});

test('desktop plan refine needs non-blank feedback and terminal resolution wins even before its event', async (t) => {
  const f = await fixture(t);
  const stream = await f.connect();
  const review = exampleReview();
  await f.openReview(review);
  const offered = await stream.next();
  assert.equal((await answer(f, { id: offered.id, value: 'Refine plan' })).status, 200);
  assert.equal((await stream.next()).targetId, offered.id);
  const feedback = await stream.next();
  assert.equal(feedback.method, 'input');
  assert.match(feedback.title, /feedback/i);
  assert.equal((await answer(f, { id: feedback.id, value: '   ' })).status, 400);
  assert.deepEqual(f.reviewChoices, [], 'choosing Refine is not yet a decision');

  f.setPendingReview(undefined); // Terminal picked; its extension notification is queued.
  assert.equal((await answer(f, { id: feedback.id, value: 'Keep the queue' })).status, 409);
  assert.equal((await stream.next()).targetId, feedback.id);
  await f.emit('plan_review_resolved', { reviewId: review.reviewId, sessionId: review.sessionId, choice: 'execute', by: 'local' });
  assert.deepEqual(f.reviewChoices, [], 'a late phone answer must never change the terminal choice');

  await f.openReview(exampleReview({ reviewId: 'review-two' }));
  const next = await stream.next();
  assert.equal((await answer(f, { id: next.id, value: 'Refine plan' })).status, 200);
  await stream.next(); // select withdrawn
  const followUp = await stream.next();
  assert.equal((await answer(f, { id: followUp.id, value: ' Keep the queue ' })).status, 200);
  assert.equal((await stream.next()).targetId, followUp.id);
  assert.deepEqual(f.reviewChoices, [
    { reviewId: 'review-two', choice: 'refine', input: { feedback: ' Keep the queue ' } },
  ]);
});

test('desktop plan review reconnect takes the current native choices, then terminal close withdraws the new ID', async (t) => {
  const f = await fixture(t);
  const first = await f.connect();
  // A desktop extension can be linked after native review opened without seeing a request event.
  const review = exampleReview({ planContent: 'Plan beginning\n' + 'long '.repeat(10_000) + 'Entirely beyond the preview' });
  f.setPendingReview(review);
  const second = await f.connect();
  assert.deepEqual(first.hello.dialogRequests, []);
  const [offered] = second.hello.dialogRequests;
  assert.ok(offered.title.startsWith('Plan ready: Migrate the queue\n\nPlan beginning'));
  assert.ok(!offered.title.includes('Entirely beyond the preview'));
  assert.ok(!offered.options.includes('Keep ~48k tokens'));
  const [unchanged] = (await f.connect()).hello.dialogRequests;
  assert.notEqual(unchanged.id, offered.id);
  assert.equal(unchanged.dialogKey, offered.dialogKey, 'unchanged choices keep the logical dialog identity');
  review.options[1].disabled = false; // The terminal moved to a bigger-context tier.
  const third = await f.connect();
  const [updated] = third.hello.dialogRequests;
  assert.notEqual(updated.id, offered.id);
  assert.notEqual(updated.dialogKey, offered.dialogKey, 'changed choices retire the original dialog');
  assert.ok(updated.options.includes('Keep ~48k tokens'));
  assert.equal((await answer(f, { id: offered.id, value: 'Approve and execute' })).status, 409);
  f.setPendingReview(undefined);
  await f.emit('plan_review_resolved', { reviewId: review.reviewId, sessionId: review.sessionId, choice: 'execute', by: 'local' });
  assert.equal((await third.next()).targetId, updated.id);
  assert.equal((await answer(f, { id: updated.id, value: 'Approve and execute' })).status, 409);
  assert.deepEqual((await f.connect()).hello.dialogRequests, []);
});

test('desktop native Save keeps the plan in review and dismissal does not choose for the terminal', async (t) => {
  const f = await fixture(t);
  const stream = await f.connect();
  const review = exampleReview();
  await f.openReview(review);
  const first = await stream.next();
  await answer(f, { id: first.id, value: 'Save' });
  assert.equal((await stream.next()).targetId, first.id);
  const again = await stream.next();
  assert.notEqual(again.id, first.id);
  assert.equal(again.title, first.title);
  assert.equal((await answer(f, { id: again.id, cancelled: true })).status, 200);
  assert.equal((await stream.next()).targetId, again.id);
  assert.deepEqual(f.reviewChoices, [{ reviewId: review.reviewId, choice: 'save', input: undefined }]);
  assert.equal((await (await f.request('close_if_idle')).json()).code, 'turn_running');
  assert.equal((await f.connect()).hello.dialogRequests[0].title, first.title);
});

test('phone answers become exactly what each terminal method returns', async (t) => {
  const f = await fixture(t);
  const stream = await f.connect();
  const settle = async (pending, response) => {
    const asked = await stream.next();
    assert.equal((await answer(f, { id: asked.id, ...response })).status, 200);
    await stream.next();
    return { asked, value: await pending };
  };

  const questions = [
    { id: 'db', question: 'Which database?', options: [{ label: 'SQLite' }, { label: 'Postgres', description: 'server' }], recommended: 0 },
    { id: 'extras', question: 'Extras?', options: [{ label: 'Cache' }, { label: 'Queue' }], multi: true },
  ];
  const ask = await settle(f.ui.askDialog(questions), {
    answers: [{ id: 'db', selectedOptions: ['Postgres'] }, { id: 'extras', selectedOptions: ['Cache'], customInput: ' Search ' }],
  });
  assert.equal(ask.asked.method, 'ask');
  assert.deepEqual(ask.asked.questions, questions);
  assert.deepEqual(ask.value, {
    kind: 'submit',
    results: [
      { id: 'db', question: 'Which database?', options: ['SQLite', 'Postgres'], multi: false, selectedOptions: ['Postgres'], customInput: undefined },
      { id: 'extras', question: 'Extras?', options: ['Cache', 'Queue'], multi: true, selectedOptions: ['Cache'], customInput: 'Search' },
    ],
  });

  const prompt = {
    full: 'Allow tool: bash\nCommand: rm -r build', compact: 'Allow bash', session: 'Approve bash for this session',
    grants: [{ label: 'Approve for build/', alwaysLabel: 'Always approve for build/', scope: 'folder' }],
  };
  const once = await settle(f.ui.approve(prompt), { value: 'Approve Once' });
  assert.equal(once.asked.approval, true);
  assert.deepEqual(once.asked.options, ['Approve Once', 'Approve bash for this session', 'Approve for build/', 'Always approve for build/', 'Deny']);
  assert.equal(once.asked.title, prompt.full);
  assert.equal(once.value, 'once');
  assert.equal((await settle(f.ui.approve(prompt), { value: 'Approve bash for this session' })).value, 'session');
  assert.deepEqual((await settle(f.ui.approve(prompt), { value: 'Always approve for build/' })).value, { grant: 'folder', always: true });
  assert.equal((await settle(f.ui.approve({ full: 'Allow tool: bash' }), { value: 'Approve' })).value, 'once');
  assert.equal((await settle(f.ui.approve(prompt), { cancelled: true })).value, 'deny', 'dismissing an approval denies it');
  f.host.VERSION = '18.11.2'; // the last omp that took a plain yes or no
  assert.equal((await settle(f.ui.approve({ full: 'Allow tool: bash' }), { value: 'Approve' })).value, true);
  assert.equal((await settle(f.ui.approve({ full: 'Allow tool: bash' }), { value: 'Deny' })).value, false);
  f.host.VERSION = '19.4.1';

  assert.equal((await settle(f.ui.confirm('Sure?'), { cancelled: true })).value, false);
  assert.equal((await settle(f.ui.input('Name', 'e.g. main'), { value: 'release' })).value, 'release');
  const secret = await settle(f.ui.input('Secret', undefined, { secret: true }), { value: 'private value' });
  assert.equal(secret.asked.secret, true, 'the phone masks a secret just as the terminal does');
  assert.equal(secret.value, 'private value');
  assert.equal((await settle(f.ui.editor('Notes', 'draft'), { value: 'line one\nline two' })).value, 'line one\nline two');
  assert.equal((await settle(f.ui.editor('Notes'), { cancelled: true })).value, undefined);

  const html = '<form><label><input type="radio" name="db" value="pg" checked> Postgres</label></form>';
  const form = await settle(f.ui.formDialog(html), { data: { db: 'pg' } });
  assert.deepEqual(form.asked, { type: 'extension_ui_request', id: form.asked.id, method: 'form', html });
  assert.deepEqual(form.value, { data: { db: 'pg' } });
});

test("an MCP server's questions reach the phone, and dismissing them there never declines for the user", async (t) => {
  const f = await fixture(t);
  const html = '<form><input name="branch"></form>';
  const stream = await f.connect();
  const settle = async (pending, reply) => {
    const asked = await stream.next();
    assert.equal((await answer(f, { id: asked.id, ...reply })).status, 200);
    await stream.next(); // the notice that the dialog has settled
    return { asked, value: await pending };
  };

  const answered = await settle(f.ui.declinableFormDialog(html), { data: { branch: 'main' } });
  assert.deepEqual(answered.asked, { type: 'extension_ui_request', id: answered.asked.id, method: 'form', html });
  assert.deepEqual(answered.value, { data: { branch: 'main' } });
  // "decline" tells the server the user refused; closing a sheet does not.
  assert.equal((await settle(f.ui.declinableFormDialog(html), { cancelled: true })).value, 'cancel');
});

test('a single-choice ask refuses two answers, and an ask refuses answers for other questions', async (t) => {
  const f = await fixture(t);
  const stream = await f.connect();
  const pending = f.ui.askDialog([{ id: 'db', question: 'Which database?', options: [{ label: 'SQLite' }, { label: 'Postgres' }] }]);
  const asked = await stream.next();
  for (const answers of [
    [{ id: 'db', selectedOptions: ['SQLite', 'Postgres'] }],
    [{ id: 'db', selectedOptions: ['SQLite'], customInput: 'both' }],
    [{ id: 'db', selectedOptions: ['MySQL'] }],
    [{ id: 'other', selectedOptions: ['SQLite'] }],
    [],
  ]) {
    assert.equal((await answer(f, { id: asked.id, answers })).status, 400, JSON.stringify(answers));
  }
  assert.equal(f.terminalDialogs[0].dismissed, false);
  assert.equal((await answer(f, { id: asked.id, cancelled: true })).status, 200);
  assert.equal(await pending, undefined);
});

test('a dialog raised before a daemon is linked is offered in the next hello', async (t) => {
  const f = await fixture(t);
  const first = await f.connect();
  first.socket.drop();
  const pending = f.ui.select('Still waiting', ['Yes', 'No']);
  const resumed = await f.connect();
  assert.equal(resumed.hello.dialogRequests.length, 1);
  const [asked] = resumed.hello.dialogRequests;
  assert.equal(asked.title, 'Still waiting');
  assert.equal((await answer(f, { id: asked.id, value: 'No' })).status, 200);
  assert.equal(await pending, 'No');
  await f.switchSession();
  assert.deepEqual((await f.connect()).hello.dialogRequests, [], 'a settled dialog is not offered again');
});

test('a waiting native form keeps its logical identity across rekeys and still resolves with field data', async (t) => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const stream = await f.connect();
  const html = '<form><input type="hidden" name="ticket" value="42"><input name="replicas" type="number"></form>';
  const pending = f.ui.formDialog(html, { timeout: 60000 });
  const opened = await stream.next();
  t.mock.timers.tick(1500);
  const resumed = await f.connect();
  const [replayed] = resumed.hello.dialogRequests;
  assert.notEqual(replayed.id, opened.id);
  assert.equal(replayed.dialogKey, opened.id);
  assert.equal(replayed.method, 'form');
  assert.equal(replayed.html, html);
  assert.equal(replayed.timeout, 58500);
  assert.equal((await answer(f, { id: opened.id, data: { replicas: 3 } })).status, 409);
  const data = { ticket: '42', replicas: 3 };
  assert.equal((await answer(f, { id: replayed.id, data })).status, 200);
  assert.deepEqual(await pending, { data });
  assert.equal((await resumed.next()).targetId, replayed.id);
  await f.emit('session_shutdown');
  assert.deepEqual(resumed.socket.closeInfo, { code: 1000, reason: 'shutdown' });
});

test('a dialog that cannot be put to a phone runs in the terminal exactly as omp called it', async (t) => {
  const f = await fixture(t);
  const stream = await f.connect();
  const custom = [{ render: 'custom row without a label' }];
  const options = { timeout: 5 };
  const pending = f.ui.select('Unusual', custom, options);
  assert.equal(f.terminalDialogs[0].args[1], custom);
  assert.equal(f.terminalDialogs[0].signal, undefined, 'no dismissal signal is injected');
  f.terminalDialogs[0].answer('terminal only');
  assert.equal(await pending, 'terminal only');
  f.ui.notify('after', 'info');
  assert.equal((await stream.next()).message, 'after', 'nothing about the dialog was sent');
  await f.emit('session_shutdown');
  assert.equal(f.ui.select, f.originalUI.select, 'shutdown puts omp\'s own methods back');
});

test('all prompt delivery modes preserve images and reach admission without waiting for a model turn', async (t) => {
  const f = await fixture(t);
  for (const [running, deliverAs, delivery] of [[false, undefined, 'prompt'], [true, 'steer', 'steer'], [true, 'followUp', 'followUp']]) {
    if (running) await f.emit('agent_start');
    const accepted = [];
    f.setSubmission((text, options) => {
      accepted.push({ text, images: options.images, mode: options.streamingBehavior });
      options.onPromptAdmitted();
      return new Promise(() => { });
    });
    const response = await f.request('prompt', {
      text: 'ultrathink ^fixture/fixture /template',
      images: [{ data: 'YWJj', mime: 'image/jpeg' }], deliverAs,
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).data.delivery, delivery);
    assert.deepEqual(accepted, [{
      text: 'ultrathink ^fixture/fixture /template',
      images: [{ type: 'image', data: 'YWJj', mimeType: 'image/jpeg' }],
      mode: deliverAs ?? 'steer',
    }]);
  }
});

test('unsupported owner and immediate expansion or auth errors refuse rather than accept', async (t) => {
  const f = await fixture(t);
  const prompt = f.owner.prompt;
  delete f.owner.prompt;
  assert.equal((await (await f.request('prompt', { text: 'hello' })).json()).ok, false);
  f.owner.prompt = prompt;
  for (const afterAdmission of [false, true]) {
    f.setSubmission(async (_text, options) => {
      if (afterAdmission) options.onPromptAdmitted();
      throw new Error(afterAdmission ? 'No API key found' : 'template cannot be expanded');
    });
    const response = await f.request('prompt', { text: '/template' });
    assert.equal(response.status, 502);
    const body = await response.json();
    assert.equal(body.ok, false);
    assert.equal(body.code, 'prompt_rejected');
  }
  assert.equal(f.sent.length, 0);
});

test('a rejection after admission is a visible notice without invented lifecycle', async (t) => {
  const f = await fixture(t);
  const stream = await f.connect();
  let fail;
  f.setSubmission((_text, options) => {
    options.onPromptAdmitted();
    return new Promise((_resolve, reject) => { fail = reject; });
  });
  assert.equal((await f.request('prompt', { text: 'hello' })).status, 200);
  fail(new Error('credentials expired'));
  const event = await stream.next();
  assert.deepEqual(event, {
    type: 'notice', level: 'error', source: 'omp-pulse-control',
    message: 'Desktop prompt failed: credentials expired',
  });
  assert.equal((await (await f.request('get_state')).json()).data.isStreaming, false);
  await stream.reader.cancel();
});

test('effective metadata follows live switches, required tools and model scope', async (t) => {
  const f = await fixture(t);
  const config = async () => (await (await f.request('get_prompt_config')).json()).data;
  assert.deepEqual((await config()).magicKeywords.map(({ word }) => word), ['ultrathink', 'chillax', 'orchestrate', 'workflowz', 'jevify']);
  f.settings.set('magicKeywords.workflow', false);
  f.host.VERSION = '18.10.4';
  assert.deepEqual((await config()).magicKeywords.map(({ word }) => word), ['ultrathink', 'orchestrate', 'jevify']);
  f.host.VERSION = '18.17.0';
  assert.deepEqual((await config()).magicKeywords.map(({ word }) => word), ['ultrathink', 'chillax', 'orchestrate', 'jevify']);
  f.setTools([]);
  assert.deepEqual((await config()).magicKeywords, [
    { id: 'ultrathink', word: 'ultrathink', hue: [0, 330] },
    { id: 'chillax', word: 'chillax', hue: [180, 235] },
  ]);
  f.settings.set('magicKeywords.enabled', false);
  assert.deepEqual(await config(), { magicKeywords: [] });
  delete f.owner.settings;
  const unavailable = await f.request('get_prompt_config');
  assert.equal(unavailable.status, 502);
  assert.equal((await unavailable.json()).ok, false);
  assert.deepEqual((await (await f.request('get_model_mention_choices')).json()).data.choices, [
    { selector: 'fixture/fixture', name: 'Fixture', provider: 'fixture' },
  ]);
  f.owner.scopedModels = [{ model: { provider: 'elsewhere', id: 'scoped' } }];
  assert.deepEqual((await (await f.request('get_model_mention_choices')).json()).data.choices, []);
  assert.equal(f.sent.length, 0, 'metadata never invokes the model');
});

test('a plugin catalogue change reaches the phone, replaces removed entries and is available after reconnect', async (t) => {
  let commands = [{ name: 'standup', description: 'Collect updates', source: 'extension' }];
  const f = await fixture(t, ({ api, owner, commandSubscribers }) => {
    api.getCommands = () => commands;
    owner.subscribeCommandMetadataChanged = (listener) => {
      commandSubscribers.add(listener);
      return () => commandSubscribers.delete(listener);
    };
    owner.slashCommands = [{ name: 'release-notes', description: 'Summarise a release', argumentHint: 'version' }];
  });
  const stream = await f.connect(true);
  const refresh = () => { for (const listener of f.commandSubscribers) listener(); };
  const read = async () => (await (await f.request('get_available_commands')).json()).data.commands;
  assert.ok(stream.hello.capabilities.includes('commands'));
  const initial = await read();
  const dynamic = (list) => list.filter(({ source }) => source !== 'builtin');
  const builtins = initial.filter(({ source }) => source === 'builtin');
  assert.deepEqual(dynamic(initial).map(({ name }) => name), ['standup', 'release-notes']);
  assert.equal(dynamic(initial)[1].input.hint, 'version');
  assert.deepEqual(await stream.next(), { type: 'available_commands_update', commands: initial });
  commands = [{ name: 'review-checklist', description: 'Start review', source: 'extension' }];
  refresh();
  refresh(); // Reload also refreshes skills; unchanged catalogues must not push twice.
  const updated = await stream.next();
  assert.equal(updated.type, 'available_commands_update');
  assert.deepEqual(updated.commands, await read());
  assert.deepEqual(dynamic(updated.commands).map(({ name }) => name), ['review-checklist', 'release-notes']);
  f.ui.notify('after metadata refresh', 'info');
  assert.equal((await stream.next()).message, 'after metadata refresh');

  const [stale] = f.commandSubscribers;
  await f.switchSession();
  const rebound = await f.connect(true);
  assert.equal(f.commandSubscribers.size, 1);
  assert.deepEqual(await rebound.next(), updated, 'the current catalogue is announced on reconnect');
  commands = [];
  f.owner.slashCommands = [];
  stale();
  refresh();
  assert.deepEqual(await rebound.next(), { type: 'available_commands_update', commands: builtins });
  assert.deepEqual(await read(), builtins);
  await f.emit('session_shutdown');
  assert.equal(f.commandSubscribers.size, 0);
});

test('skill commands use owner-built attributed custom prompts with photos in every delivery mode', async (t) => {
  const f = await fixture(t);
  const skill = { name: 'review' };
  const invocation = { name: 'review', args: 'changes', prompt: '/skill:review changes' };
  const built = { message: 'Expanded review instructions', details: { skillName: 'review' } };
  const calls = [];
  f.owner.skillsSettings = { enableSkillCommands: true };
  f.owner.skills = [skill];
  f.host.SKILL_PROMPT_MESSAGE_TYPE = 'skill-prompt';
  f.host.parseSkillInvocation = (text) => {
    assert.equal(text, invocation.prompt);
    return invocation;
  };
  f.host.buildSkillPromptMessage = async (...args) => {
    assert.deepEqual(args, [skill, invocation, 'user']);
    return built;
  };
  f.owner.promptCustomMessage = (message, options) => {
    calls.push({ message, options });
    options.onPromptAdmitted();
    return new Promise(() => { });
  };
  for (const [running, deliverAs, delivery] of [[false, undefined, 'prompt'], [true, 'steer', 'steer'], [true, 'followUp', 'followUp']]) {
    if (running) await f.emit('agent_start');
    const response = await f.request('prompt', {
      text: invocation.prompt, deliverAs, images: [{ data: 'YWJj', mimeType: 'image/png' }],
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).data.delivery, delivery);
    const { message, options } = calls.at(-1);
    assert.deepEqual(message, {
      customType: 'skill-prompt',
      content: [{ type: 'text', text: built.message }, { type: 'image', data: 'YWJj', mimeType: 'image/png' }],
      display: true, details: built.details, attribution: 'user',
    });
    assert.equal(options.streamingBehavior, deliverAs ?? 'steer');
    assert.equal(options.queueChipText, invocation.prompt);
    assert.equal(options.throwOnDrop, true);
    assert.equal(options.images, undefined, 'photos belong to custom content, not a second delivery');
  }
  assert.equal(calls.length, 3);
  assert.equal(f.sent.length, 0, 'skill invocation never falls through to the plain prompt path');
});

test('desktop skill arguments are authorised by the owner, not the legacy builder', async (t) => {
  const f = await fixture(t);
  const invocation = { name: 'review', args: 'changes ^fixture/model', prompt: '/skill:review changes ^fixture/model' };
  f.owner.skillsSettings = { enableSkillCommands: true };
  f.owner.skills = [{ name: 'review' }];
  f.host.SKILL_PROMPT_MESSAGE_TYPE = 'skill-prompt';
  f.host.parseSkillInvocation = () => invocation;
  const mentionLog = [];
  f.host.buildSkillPromptMessage = () => assert.fail('legacy builder cannot authorise mentions');
  f.owner.buildUserSkillPrompt = async (_skill, parsed) => {
    mentionLog.push(parsed.args);
    return { message: 'Review changes using model agent.', details: { skillName: parsed.name } };
  };
  let submitted;
  f.owner.promptCustomMessage = (message, options) => {
    submitted = { message, text: options.queueChipText };
    options.onPromptAdmitted();
  };
  const response = await f.request('prompt', { text: invocation.prompt, images: [{ data: 'YWJj', mimeType: 'image/png' }] });
  assert.equal(response.status, 200);
  assert.deepEqual(mentionLog, [invocation.args]);
  assert.equal(submitted.text, invocation.prompt);
  assert.equal(submitted.message.attribution, 'user');
  assert.deepEqual(submitted.message.content, [
    { type: 'text', text: 'Review changes using model agent.' }, { type: 'image', data: 'YWJj', mimeType: 'image/png' },
  ]);
});

test('desktop skill delivery waits for the owner to finish rendering the prompt', async (t) => {
  const f = await fixture(t);
  const skill = { name: 'review' };
  const text = '/skill:review';
  f.owner.skillsSettings = { enableSkillCommands: true };
  f.owner.skills = [skill];
  f.host.SKILL_PROMPT_MESSAGE_TYPE = 'skill-prompt';
  f.host.parseSkillInvocation = () => ({ name: skill.name, args: '', prompt: text });
  f.host.loadSkillPrompt = async () => ({ skill, body: 'Check the diff.' });
  const delivered = [];
  f.owner.promptCustomMessage = (message) => { delivered.push(message); };

  // omp 19.8.14 prepares user input asynchronously, even without arguments.
  const details = { name: skill.name, prompt: text };
  f.owner.renderUserSkillPrompt = async (_, invocation, body) => ({ message: body, details });
  assert.equal((await f.request('prompt', { text })).status, 200);
  assert.equal(delivered[0].content, 'Check the diff.');
  assert.deepEqual(delivered[0].details, details);

  f.owner.renderUserSkillPrompt = async () => { throw new Error('render failed'); };
  assert.equal((await f.request('prompt', { text })).status, 502);

  const rendering = Promise.withResolvers();
  const finish = Promise.withResolvers();
  f.owner.renderUserSkillPrompt = () => { rendering.resolve(); return finish.promise; };
  const request = f.request('prompt', { text });
  await rendering.promise;
  const switched = f.switchSession();
  finish.resolve({ message: 'Old session', details });
  assert.equal((await request).status, 502);
  await switched;
  assert.equal(delivered.length, 1, 'failed and superseded renders send nothing');
  assert.equal(f.sent.length, 0);
});

test('a session change while reading a skill cannot authorise its model tags in the new session', async (t) => {
  const f = await fixture(t);
  f.owner.skillsSettings = { enableSkillCommands: true };
  f.owner.skills = [{ name: 'review' }];
  f.host.SKILL_PROMPT_MESSAGE_TYPE = 'skill-prompt';
  f.host.parseSkillInvocation = () => ({ name: 'review', args: '^fixture/model', prompt: '/skill:review ^fixture/model' });
  const reading = Promise.withResolvers();
  const loaded = Promise.withResolvers();
  f.host.loadSkillPrompt = (_skill, owner) => {
    assert.equal(owner, f.owner);
    reading.resolve();
    return loaded.promise;
  };
  const authorised = [];
  f.owner.renderUserSkillPrompt = (skill, invocation, body) => {
    authorised.push({ skill, args: invocation.args, body });
    return { message: body, details: { skillName: skill.name } };
  };
  const delivered = [];
  f.owner.promptCustomMessage = (message) => { delivered.push(message); };
  const input = { text: '/skill:review ^fixture/model' };
  const request = f.request('prompt', input);
  await reading.promise;
  const switched = f.switchSession();
  const skill = { name: 'review', path: 'upgraded' };
  loaded.resolve({ skill, body: 'Loaded from the new plugin' });
  assert.equal((await request).status, 502);
  await switched;
  assert.deepEqual(authorised, []);
  assert.deepEqual(delivered, []);

  assert.equal((await f.request('prompt', input)).status, 200);
  assert.deepEqual(authorised, [{ skill, args: '^fixture/model', body: 'Loaded from the new plugin' }]);
  assert.equal(delivered[0].content, 'Loaded from the new plugin');
});

test('image-only prompts and missing skill APIs never fall back to bypass delivery', async (t) => {
  const f = await fixture(t);
  const response = await f.request('prompt', { images: [{ data: 'YWJj', mimeType: 'image/webp' }] });
  assert.equal(response.status, 200);
  assert.deepEqual(f.sent, [{
    text: '', images: [{ type: 'image', data: 'YWJj', mimeType: 'image/webp' }], streamingBehavior: 'steer',
  }]);
  f.owner.skillsSettings = { enableSkillCommands: true };
  const refused = await f.request('prompt', { text: '/skill:review changes' });
  assert.equal(refused.status, 502);
  assert.match((await refused.json()).error, /cannot resolve skill invocations/);
  assert.equal(f.sent.length, 1, 'unsupported skill processing never starts a plain model prompt');
});

test('shared desktop UI forwards real feedback once and reconnects with authoritative current values', async (t) => {
  const f = await fixture(t);
  const first = await f.connect();
  assert.deepEqual(first.hello.feedbackRequests, []);
  await f.emit('session_start'); // Same shared UI must not wrap twice.
  f.ui.setStatus('git', 'old');
  assert.equal((await first.next()).statusText, 'old');
  f.ui.setStatus('git', 'main');
  assert.equal((await first.next()).statusText, 'main');
  const widgetLines = ['ready'];
  f.ui.setWidget('build', widgetLines, { placement: 'aboveEditor' });
  assert.deepEqual((await first.next()).widgetLines, ['ready']);
  widgetLines[0] = 'changed without a UI update';
  f.ui.notify('Review the warning', 'warning');
  const notice = await first.next();
  assert.equal(notice.notifyType, 'warning');
  f.ui.setEditorText('Review me');
  const draft = await first.next();
  f.ui.pasteToEditor(' too');
  const pasted = await first.next();
  assert.equal(pasted.text, 'Review me too');
  await f.emit('agent_end', { messages: [] });
  await first.next();
  assert.equal((await (await f.request('get_state')).json()).data.isStreaming, false);
  await first.reader.cancel();
  const resumed = await f.connect();
  const retained = resumed.hello.feedbackRequests;
  assert.deepEqual(retained.map((frame) => frame.method), ['setStatus', 'setWidget', 'notify', 'set_editor_text']);
  assert.equal(retained[0].statusText, 'main');
  assert.deepEqual(retained[1].widgetLines, ['ready']);
  assert.deepEqual(retained[2], notice);
  assert.deepEqual(retained[3], pasted);
  assert.notEqual(draft.id, pasted.id);
  f.ui.setStatus('git');
  assert.equal((await resumed.next()).statusText, undefined);
  // A terminal custom component replaces text without pretending to render it.
  f.ui.setWidget('build', () => ({}));
  assert.equal((await resumed.next()).widgetLines, undefined);
  await resumed.reader.cancel();
  const cleared = await f.connect();
  assert.deepEqual(cleared.hello.feedbackRequests, [notice, pasted]);
  await f.switchSession();
  assert.equal(await cleared.next(), undefined);
  const switched = await f.connect();
  assert.deepEqual(switched.hello.feedbackRequests, []);
  f.ui.notify('new session', 'info');
  assert.equal((await switched.next()).message, 'new session');
  assert.equal(f.terminalCalls.filter(([method]) => method === 'notify').length, 2);
  await f.emit('session_shutdown');
  assert.equal(f.ui.setStatus, f.originalUI.setStatus);
  assert.equal(await switched.next(), undefined);
});

test('desktop feedback bounds replay and hides internal transport without suppressing terminal calls', async (t) => {
  const f = await fixture(t);
  const stream = await f.connect();
  f.ui.setStatus('omp-pulse:reply', '{\"secret\":true}');
  f.ui.setWidget('omp-pulse-out:output', ['secret']);
  f.ui.notify('omp-pulse:encoded command reply', 'info');
  assert.throws(() => f.ui.setStatus('throws', 'not delivered'), /terminal rejected status/);
  f.ui.notify('visible', 'info');
  assert.equal((await stream.next()).message, 'visible');
  await stream.reader.cancel();
  for (let index = 0; index < 100; index++) f.ui.notify(`notice ${index}`, 'info');
  let resumed = await f.connect();
  assert.equal(resumed.hello.feedbackRequests.length, 32);
  assert.ok(resumed.hello.feedbackRequests.every((frame) => frame.message.startsWith('notice ')));
  await resumed.reader.cancel();
  for (let index = 0; index < 100; index++) f.ui.setStatus(`status-${index}`, 'x'.repeat(10_000));
  f.ui.setStatus('oversized', 'old');
  f.ui.setStatus('oversized', 'x'.repeat(64 * 1024));
  resumed = await f.connect();
  const frames = resumed.hello.feedbackRequests;
  assert.ok(frames.length <= 64);
  assert.ok(Buffer.byteLength(JSON.stringify(frames)) <= 256 * 1024);
  assert.ok(frames.every((frame) => frame.statusKey !== 'oversized'));
  assert.equal(f.terminalCalls[0][1], 'omp-pulse:reply', 'internal feedback still runs in the terminal');
  await resumed.reader.cancel();
});

test('desktop UI object replacement restores old methods and does not invent unsupported methods', async (t) => {
  const f = await fixture(t);
  const stream = await f.connect();
  f.ui.notify('old binding', 'info');
  await stream.next();
  const staleNotify = f.ui.notify;
  const terminal = [];
  const replacement = { notify(...args) { terminal.push(args); } };
  const original = replacement.notify;
  f.setUI(replacement);
  await f.emit('session_start');
  assert.deepEqual(await stream.next(), { type: 'extension_ui_snapshot', requests: [] });
  assert.equal(f.ui.notify, f.originalUI.notify);
  assert.equal('setStatus' in replacement, false);
  assert.equal('setWidget' in replacement, false);
  assert.equal('setEditorText' in replacement, false);
  staleNotify('old retained reference', 'info');
  replacement.notify('real method', 'warning');
  assert.equal((await stream.next()).message, 'real method');
  assert.deepEqual(terminal, [['real method', 'warning']]);
  await f.emit('session_shutdown');
  assert.equal(replacement.notify, original);
  assert.equal(await stream.next(), undefined);
});

test('desktop UI wrapper follows the shared runner object instead of a handler facade', async (t) => {
  const f = await fixture(t);
  const stream = await f.connect();
  const facade = { notify() { throw new Error('the terminal used the runner UI'); } };
  f.setUI(facade);
  f.owner.extensionRunner = { getUIContext: () => f.ui };
  await f.emit('session_start');
  f.ui.notify('Shared UI notification', 'warning');
  assert.equal((await stream.next()).message, 'Shared UI notification');
});

test('desktop state reads delivery modes from the active session without defaults', async t => {
  const f = await fixture(t);
  Object.assign(f.owner, { steeringMode: 'one-at-a-time', followUpMode: 'all', interruptMode: 'wait' });
  let state = (await (await f.request('get_state')).json()).data;
  assert.equal(state.steeringMode, 'one-at-a-time');
  assert.equal(state.followUpMode, 'all');
  assert.equal(state.interruptMode, 'wait');
  assert.equal(state.settingsReadOnly, true);
  Object.assign(f.owner, { steeringMode: undefined, followUpMode: 'invalid', interruptMode: undefined });
  state = (await (await f.request('get_state')).json()).data;
  assert.equal(state.steeringMode, null);
  assert.equal(state.followUpMode, null);
  assert.equal(state.interruptMode, null);
});

test('desktop context measurement lower bound belongs to the current state request', async t => {
  const f = await fixture(t);
  const before = Date.now();
  const state = (await (await f.request('get_state')).json()).data;
  const after = Date.now();
  assert.equal(Number.isFinite(state.contextMeasuredAfter), true);
  assert.equal(state.contextMeasuredAfter >= before, true);
  assert.equal(state.contextMeasuredAfter <= after, true);
});

test('desktop input hooks transform text and photos, or consume submissions locally', async (t) => {
  const f = await fixture(t);
  const image = { type: 'image', data: 'replacement', mimeType: 'image/jpeg' };
  const inputs = [];
  f.owner.extensionRunner = {
    hasHandlers: (event) => event === 'input',
    async emitInput(text, images, source) {
      inputs.push({ text, images, source });
      return { text: 'rewritten', images: [image] };
    },
  };
  await f.request('prompt', { text: 'original', images: [{ data: 'old', mimeType: 'image/png' }] });
  assert.equal(inputs[0].source, 'rpc');
  assert.equal(inputs[0].text, 'original');
  assert.deepEqual(f.sent, [{ text: 'rewritten', images: [image], streamingBehavior: 'steer' }]);
  f.owner.extensionRunner.emitInput = async () => ({ handled: true });
  assert.equal((await (await f.request('prompt', { text: 'local' })).json()).data.delivery, 'local');
  f.owner.extensionRunner.emitInput = async () => ({ text: '', images: [] });
  assert.equal((await (await f.request('prompt', { text: 'cleared' })).json()).data.delivery, 'local');
  assert.equal(f.sent.length, 1);
});

test('desktop async input cannot be delivered after native session navigation', { timeout: 10_000 }, async (t) => {
  const f = await fixture(t);
  f.owner.extensionRunner = {
    hasHandlers: () => true,
    async emitInput() {
      assert.equal(await f.emit('session_before_switch'), undefined);
      await f.switchSession();
      return { text: 'wrong destination' };
    },
  };
  assert.equal((await f.request('prompt', { text: 'original' })).status, 502);
  assert.deepEqual(f.sent, []);
});

test('locally handled input navigation completes without submitting into the new session', { timeout: 10_000 }, async (t) => {
  const f = await fixture(t);
  f.owner.extensionRunner = {
    hasHandlers: () => true,
    async emitInput() {
      assert.equal(await f.emit('session_before_switch'), undefined);
      await f.switchSession();
      return { handled: true };
    },
  };
  const result = await (await f.request('prompt', { text: 'navigate locally' })).json();
  assert.equal(result.data.delivery, 'local');
  assert.deepEqual(f.sent, []);
});

test('desktop speed tier preserves ultrafast and does not invent an unavailable tier', async (t) => {
  const f = await fixture(t);
  const tier = async () => (await (await f.request('get_state')).json()).data.fastModeTier;
  assert.equal(await tier(), undefined);
  f.owner.isFastModeEnabled = () => true;
  assert.equal(await tier(), undefined);
  f.owner.isUltrafastModeEnabled = () => true;
  assert.equal(await tier(), 'ultrafast');
  f.owner.isUltrafastModeEnabled = () => false;
  assert.equal(await tier(), 'fast');
  f.owner.isFastModeEnabled = () => false;
  assert.equal(await tier(), 'off');
});

test('desktop changes the current model speed and refuses a stale model choice', async (t) => {
  const f = await fixture(t, undefined, async () => ({
    serviceTierFamily: () => 'openai',
    supportedModelSpeeds: () => ['std', 'fast', 'slow', 'ultrafast'],
    realizesServiceTierSetting: (tier) => tier === 'scale',
  }));
  f.setModel({ provider: 'fixture', id: 'current', serviceTiers: ['scale', 'auto'] });
  const tiers = { google: 'flex' };
  const writes = [];
  Object.assign(f.owner, {
    serviceTierByFamily: tiers,
    isFastModeActive: () => tiers.openai === 'priority' || tiers.openai === 'ultrafast',
    setModelSpeed(speed) { writes.push(speed); tiers.openai = speed === 'fast' ? 'priority' : 'ultrafast'; return true; },
    setServiceTierFamily(family, tier) { tiers[family] = tier; },
  });
  const read = async () => (await (await f.request('get_state')).json()).data.modelSpeed;
  const choose = (params) => f.request('set_model_speed', { provider: 'fixture', modelId: 'current', ...params });
  assert.deepEqual((await read()).choices, ['std', 'fast', 'slow', 'ultrafast', 'scale']);
  assert.equal((await choose({ modelId: 'stale', speed: 'ultrafast' })).status, 400);
  assert.deepEqual(writes, []);
  assert.equal((await (await choose({ speed: 'ultrafast' })).json()).data.modelSpeed.active, 'ultrafast');
  assert.equal((await (await choose({ speed: 'scale' })).json()).data.modelSpeed.active, 'scale');
  assert.deepEqual(tiers, { google: 'flex', openai: 'scale' });
  delete f.owner.setServiceTierFamily;
  assert.deepEqual((await read()).choices, ['std', 'fast', 'slow', 'ultrafast']);
});

test('assistant message_update streams one snapshot then compact deltas, gates on watch, and resyncs on request', async (t) => {
  const f = await fixture(t);
  const stream = await f.connect();

  const update = (text, delta) => {
    const message = {
      role: 'assistant',
      content: [{ type: 'text', text }],
    };
    return {
      type: 'message_update',
      message,
      assistantMessageEvent: { type: 'text_delta', delta, partial: message },
    };
  };

  await f.emit('message_update', update('River', 'River'));
  const first = await stream.next();
  assert.equal(first.type, 'message_update');
  assert.equal(typeof first.linkSeq, 'number');
  assert.equal(first.message.content[0].text, 'River');

  await f.emit('message_update', update('River bends', ' bends'));
  const second = await stream.next();
  assert.equal(second.type, 'message_delta');
  assert.equal(second.linkSeq, first.linkSeq + 1);
  assert.equal(second.partial, true);
  assert.equal(second.event.message, undefined, 'full message omitted from delta');
  assert.equal(second.event.assistantMessageEvent.partial, undefined, 'duplicate partial omitted');
  assert.deepEqual(second.patch, {
    o: { content: { a: { 0: { o: { text: { '+': ' bends' } } } } } },
  });

  // Daemon asks for resync -> next update is a full snapshot again.
  stream.socket.onmessage({ data: JSON.stringify({ type: 'resync' }) });
  await f.emit('message_update', update('River bends wide', ' wide'));
  const resynced = await stream.next();
  assert.equal(resynced.type, 'message_update');
  assert.equal(resynced.message.content[0].text, 'River bends wide');

  // Daemon reports zero viewers -> tokens become deduplicated phase marks, turn end still flows.
  stream.socket.onmessage({ data: JSON.stringify({ type: 'watch', watching: false }) });
  await f.emit('message_update', update('River bends wide 1', ' 1'));
  await f.emit('message_update', update('River bends wide 1 2', ' 2'));
  const mark = await stream.next();
  assert.deepEqual(mark, { type: 'message_mark', assistantMessageEvent: { type: 'text_delta' } });

  // Viewer attaches mid-message -> next update starts with a fresh full snapshot.
  stream.socket.onmessage({ data: JSON.stringify({ type: 'watch', watching: true }) });
  await f.emit('message_update', update('River bends wide 1 2 3', ' 3'));
  const resumed = await stream.next();
  assert.equal(resumed.type, 'message_update');
  assert.equal(resumed.message.content[0].text, 'River bends wide 1 2 3');

  await f.emit('agent_end', { messages: [], willContinue: false });
  const ended = await stream.next();
  assert.equal(ended.type, 'agent_end');
  assert.equal(ended.isTerminal, true);
});

test('a widget can hand the phone its own lines while the terminal draws something else', async (t) => {
  const f = await fixture(t);
  const phone = await f.connect();
  const payload = JSON.stringify({ v: 1, entries: [] });
  f.ui.setWidget('plain-english', ['▸ 2/4 Build it', '  Running tests'], { placement: 'aboveEditor', mirrorLines: [payload] });
  const frame = await phone.next();
  assert.deepEqual(frame.widgetLines, [payload]);
  assert.equal(frame.widgetPlacement, 'aboveEditor');
  assert.deepEqual(f.terminalCalls.at(-1).slice(1, 3), ['plain-english', ['▸ 2/4 Build it', '  Running tests']]);
  // The terminal strip can clear (the run ended) while the phone keeps the final payload.
  f.ui.setWidget('plain-english', undefined, { mirrorLines: [payload] });
  assert.deepEqual((await phone.next()).widgetLines, [payload]);
  f.ui.setWidget('plain-english', undefined);
  assert.equal((await phone.next()).widgetLines, undefined);
  await phone.reader.cancel();
});

test('watching a paused desktop restores the last unwatched update without another token', async t => {
  const f = await fixture(t);
  const stream = await f.connect();
  const watch = watching => stream.socket.onmessage({data:JSON.stringify({type:'watch',watching})});
  watch(false);
  const message = {role:'assistant',responseId:'r1',content:[{type:'text',text:'paused'}]};
  await f.emit('message_update',{type:'message_update',message,assistantMessageEvent:{type:'text_delta',delta:'paused'}});
  assert.equal((await stream.next()).type,'message_mark');
  watch(true);
  const restored = await stream.next();
  assert.equal(restored.type,'message_update');
  assert.deepEqual(restored.message,message);
  assert.equal(restored.assistantMessageEvent?.delta,undefined,'a recovered snapshot must not append old deltas');
  watch(false);
  await f.emit('message_end',{type:'message_end',message});
  assert.equal((await stream.next()).type,'message_end');
  watch(true);
  await new Promise(resolve=>setTimeout(resolve,12));
  await f.emit('agent_end',{messages:[],willContinue:false});
  assert.equal((await stream.next()).type,'agent_end');
});

test('desktop /btw asks, streams btw_record, reads history, and cancels while streaming', async (t) => {
  const records = [];
  let cancelledId;
  let closed = 0;
  class FakeBtwController {
    constructor(_session, emit) { this.emit = emit; }
    async ask(question, recordId) {
      const record = { id: recordId ?? 'btw-1', question, answer: '', status: 'running', createdAt: 1, updatedAt: 1 };
      records.push(record);
      this.emit({ type: 'btw_record', record });
      return record;
    }
    cancel(recordId) { cancelledId = recordId; return true; }
    async history() { return records; }
    async close() { closed++; }
  }
  const f = await fixture(t, () => {}, undefined, {
    loadBtw: async () => ({ RpcBtwController: FakeBtwController }),
  });
  const stream = await f.connect();
  assert.ok(stream.hello.capabilities.includes('btw'));
  const askRes = await (await f.request('btw', { question: 'what changed?' })).json();
  assert.equal(askRes.ok, true);
  assert.equal(askRes.data.record.id, 'btw-1');
  const evt = await stream.next();
  assert.equal(evt.type, 'btw_record');
  assert.equal(evt.record.question, 'what changed?');
  const histRes = await (await f.request('get_btw_history', {})).json();
  assert.equal(histRes.ok, true);
  assert.equal(histRes.data.records.length, 1);
  const cancelRes = await (await f.request('btw_cancel', { recordId: 'btw-1' })).json();
  assert.equal(cancelRes.ok, true);
  assert.equal(cancelRes.data.cancelled, true);
  assert.equal(cancelledId, 'btw-1');
  await f.emit('session_shutdown');
  assert.equal(closed, 1);
});

test('desktop full parity: goal, plan_mode, settings, export_html, clear_context, picker, stats, slash /mcp, interrupt prompt', async (t) => {
  const calls = [];
  let goalState = null;
  let planState = undefined;
  let steeringMode = 'all';
  let followUpMode = 'all';
  let interruptMode = 'wait';
  let autoRetry = true;
  let fast = false;
  let slow = false;
  class FakeGoalController {
    async handle(params) {
      calls.push(['goal', params.op]);
      if (params.op === 'create') goalState = { enabled: true, goal: { objective: params.objective, status: 'active' } };
      else if (params.op === 'pause' && goalState) goalState = { enabled: false, goal: { ...goalState.goal, status: 'paused' } };
      else if (params.op === 'drop') goalState = null;
      return { goal: goalState?.goal ?? null, state: goalState };
    }
    observe() {}
    stopForHostAbort() { calls.push(['goal_abort']); }
    async settled() {}
  }
  class FakeModelPicker {
    query(query, limit) { return { rows: [{ provider: 'p', id: 'm', current: true }], recent: 1, total: 1, query, limit }; }
  }
  const f = await fixture(t, ({ owner, context, api }) => {
    api.getSessionName = () => 'Desktop Session';
    context.getContextUsage = () => ({ tokens: 1200, contextWindow: 100_000, percent: 1.2 });
    Object.assign(owner, {
      get steeringMode() { return steeringMode; },
      get followUpMode() { return followUpMode; },
      get interruptMode() { return interruptMode; },
      get autoRetryEnabled() { return autoRetry; },
      setSteeringMode: (m) => { steeringMode = m; calls.push(['steering', m]); },
      setFollowUpMode: (m) => { followUpMode = m; calls.push(['followUp', m]); },
      setInterruptMode: (m) => { interruptMode = m; calls.push(['interrupt', m]); },
      setAutoRetryEnabled: (v) => { autoRetry = v; calls.push(['autoRetry', v]); },
      abortRetry: () => calls.push(['abortRetry']),
      abortBranchSummary: () => calls.push(['abortBranchSummary']),
      isFastModeEnabled: () => fast,
      isFastModeActive: () => fast,
      isUltrafastModeEnabled: () => false,
      setFastMode: (v) => { fast = v; return true; },
      isSlowModeSupported: () => true,
      isSlowModeEnabled: () => slow,
      getSlowModeScope: () => 'session',
      setSlowMode: (v) => { slow = v; return true; },
      resetSessionContext: async () => { calls.push(['clear_context']); return true; },
      exportToHtml: async (outputPath) => { calls.push(['export_html', outputPath]); return outputPath; },
      getSessionStats: () => ({ tokens: { total: 42 } }),
      getAvailableThinkingLevels: () => ['low', 'high'],
      getLastAssistantText: () => 'done',
      getGoalModeState: () => goalState ?? undefined,
      goalRuntime: { createGoal: async () => goalState },
      getPlanModeState: () => planState,
      setPlanModeState: (s) => { planState = s; },
      setActiveToolsByName: async () => {},
      restoreNonMCPToolPresentation: async () => {},
      getEnabledToolNames: () => ['read', 'write'],
      getAllToolNames: () => ['read', 'write'],
      hasBuiltInTool: () => true,
      modelRegistry: { getAvailable: () => [], awaitBackgroundRefresh: async () => {} },
      messages: [{ role: 'user', content: 'hi' }],
    });
  }, undefined, {
    loadGoal: async () => ({ RpcGoalController: FakeGoalController }),
    loadPicker: async () => ({ RpcModelPicker: FakeModelPicker, DEFAULT_MODEL_PICKER_LIMIT: 50 }),
    loadAcpBuiltins: async () => ({
      async executeAcpBuiltinSlashCommand(text, rt) {
        if (text === '/mcp list') {
          rt.output('github: enabled');
          return { consumed: true };
        }
        return false;
      },
    }),
  });

  const stream = await f.connect();
  for (const cap of ['btw', 'goal', 'plan_mode', 'session_settings', 'abort_retry', 'abort_branch_summary', 'clear_context', 'export_html', 'model_picker', 'slash_commands', 'interrupt_prompt']) {
    assert.ok(stream.hello.capabilities.includes(cap), `missing capability ${cap}`);
  }

  const st = (await (await f.request('get_state')).json()).data;
  assert.equal(st.isDesktop, true);
  assert.equal(st.settingsReadOnly, false);
  assert.equal(st.sessionName, 'Desktop Session');
  assert.equal(st.contextUsage.tokens, 1200);
  assert.equal(st.fastModeEnabled, false);
  assert.equal(st.slowModeSupported, true);
  assert.equal(st.autoRetryEnabled, true);
  assert.equal(st.messageCount, 1);

  assert.equal((await (await f.request('set_steering_mode', { mode: 'one-at-a-time' })).json()).ok, true);
  assert.equal((await (await f.request('set_follow_up_mode', { mode: 'one-at-a-time' })).json()).ok, true);
  assert.equal((await (await f.request('set_interrupt_mode', { mode: 'immediate' })).json()).ok, true);
  assert.equal((await (await f.request('set_auto_retry', { enabled: false })).json()).ok, true);
  assert.equal((await (await f.request('set_fast_mode', { enabled: true })).json()).data.enabled, true);
  assert.equal((await (await f.request('set_slow_mode', { enabled: true })).json()).data.enabled, true);
  assert.equal((await (await f.request('abort_retry')).json()).ok, true);
  assert.equal((await (await f.request('abort_branch_summary')).json()).ok, true);
  assert.equal((await (await f.request('clear_context')).json()).data.cleared, true);
  assert.equal((await (await f.request('export_html', { outputPath: '/tmp/out.html' })).json()).data.path, '/tmp/out.html');
  assert.equal((await (await f.request('get_model_picker', { query: 'm', limit: 10 })).json()).data.rows.length, 1);
  assert.equal((await (await f.request('get_session_stats')).json()).data.tokens.total, 42);
  assert.deepEqual((await (await f.request('get_available_thinking_levels')).json()).data.levels, ['off', 'low', 'high']);
  assert.equal((await (await f.request('get_last_assistant_text')).json()).data.text, 'done');
  assert.equal((await (await f.request('get_messages_page', { limit: 10 })).json()).data.total, 1);

  assert.equal((await (await f.request('goal', { op: 'create', objective: 'ship parity' })).json()).data.goal.objective, 'ship parity');
  assert.equal((await (await f.request('goal', { op: 'drop' })).json()).data.goal, null);

  assert.equal((await (await f.request('plan_mode', { enabled: true })).json()).data.enabled, true);
  assert.equal((await (await f.request('plan_mode', { enabled: false })).json()).data.enabled, false);

  const mcp = await (await f.request('session_command', { text: '/mcp list' })).json();
  assert.equal(mcp.ok, true);
  assert.equal(mcp.data.output, 'github: enabled');
});

test('a widget set through an extension\'s own omp 19 facade reaches the phone', async (t) => {
  const f = await fixture(t);
  await f.emit('session_shutdown');
  const calls = [];
  const original = (...args) => { calls.push(args); };
  f.ui.setOwnedWidget = original;
  await f.emit('session_start');
  const link = await f.connect();
  // omp's runner binds each extension's setWidget to its path like this.
  const facade = Object.create(f.ui, {
    setWidget: { value: (key, content, options) => f.ui.setOwnedWidget('/ext/build.ts', key, content, options) },
  });
  facade.setWidget('build', ['ready'], { placement: 'aboveEditor' });
  const frame = await link.next();
  assert.equal(frame.method, 'setWidget');
  assert.equal(frame.widgetKey, 'build');
  assert.deepEqual(frame.widgetLines, ['ready']);
  assert.equal(frame.widgetPlacement, 'aboveEditor');
  assert.deepEqual(calls, [['/ext/build.ts', 'build', ['ready'], { placement: 'aboveEditor' }]]);
  facade.setWidget('build', undefined);
  assert.equal((await link.next()).widgetLines, undefined);
  await f.emit('session_shutdown');
  assert.equal(f.ui.setOwnedWidget, original);
});

test('an offline send is checked on the desktop before input hooks and again before handoff', async t => {
  let leaf = 'initial';
  const f = await fixture(t, ({ context }) => { context.sessionManager.getLeafId = () => leaf; });
  let runs = 0;
  f.owner.extensionRunner = {
    hasHandlers: event => event === 'input',
    async emitInput() { ++runs; leaf = 'overtook'; return { handled: false }; },
  };
  const send = async afterLeaf => (await f.request('prompt', { text: 'offline work', afterLeaf })).json();
  assert.equal((await send('old')).code, 'chat_changed');
  assert.equal(runs, 0);
  assert.equal((await send('initial')).code, 'chat_changed');
  assert.equal(runs, 1);
  assert.deepEqual(f.sent, []);
  assert.equal((await send('overtook')).ok, true);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].streamingBehavior, undefined, 'never steer or queue if a turn starts');
  await f.emit('agent_start');
  assert.equal((await send('overtook')).code, 'chat_changed');
  assert.equal(f.sent.length, 1);
});

test('only a new headless main run inside an omp tool records its origin', async (t) => {
  const saved = process.env;
  process.env = { ...saved };
  t.after(() => { process.env = saved; });
  process.env.PI_SESSION_ID = 'parent';
  process.env.PI_TOOL_CALL_ID = 'call';
  const activation = { type: 'custom', customType: 'session_activation' };
  const f = await fixture(t, ({ context }) => {
    context.mode = 'print';
    context.agent = { kind: 'main' };
    context.sessionManager.getHeader = () => ({ id: 'fixture-session' });
    context.sessionManager.getEntries = () => [activation];
    process.env.OMP_PULSE_CHILD = '1'; // inherited from a phone agent
  });
  const origin = { sessionId: 'fixture-session', parentId: 'parent', toolCallId: 'call' };
  assert.deepEqual(f.entries.map(e => [e.customType, e.data]), [['omp-pulse-helper', origin]]);
  f.context.mode = 'json';
  await f.emit('session_start');
  assert.deepEqual(f.entries[1].data, origin);
  await f.emit('session_switch');
  for (const mode of ['rpc', 'rpc-ui', 'tui', undefined]) {
    f.context.mode = mode;
    await f.emit('session_start');
  }
  f.context.mode = 'print';
  f.context.agent.kind = 'sub';
  await f.emit('session_start');
  f.context.agent.kind = 'main';
  for (const key of ['PI_TOOL_CALL_ID', 'PI_SESSION_ID']) {
    const value = process.env[key];
    delete process.env[key];
    await f.emit('session_start');
    process.env[key] = value;
  }
  for (const entry of [activation, { type: 'message' }, { type: 'title_change' }]) {
    f.context.sessionManager.getEntries = () => [entry, activation];
    await f.emit('session_start');
  }
  f.context.sessionManager.getEntries = () => [activation];
  f.context.sessionManager.getHeader = () => ({ id: 'fixture-session', toolOrigin: origin });
  await f.emit('session_start'); // native omp already stamped the header
  f.context.sessionManager.getHeader = () => ({ id: 'fixture-session', parentSession: 'source' });
  await f.emit('session_start');
  assert.equal(f.entries.length, 2);
});
