import assert from 'node:assert/strict';
import test from 'node:test';

// The extension reads the daemon link at import. All requests below are mocked.
process.env.OMP_PULSE_DIRECTOR_URL = 'http://director.invalid';
process.env.OMP_PULSE_DIRECTOR_TOKEN = 'fixture';
const { default: install } = await import('../omp-pulse-director.ts');
process.env.OMP_PULSE_DIRECTOR_SESSION = '/sessions/.pulse-jobs/run.jsonl';
const { default: installRun } = await import('../omp-pulse-director.ts?run');

function fixture(t, installed = install) {
  const handlers = new Map(), calls = [], entries = new Map(), tools = new Map(), commands = new Map(), sent = [];
  let active = [];
  const state = { chats: [], rules: [], drafts: [], offline: false, jobs: [], leaf: undefined, answers: {} };
  t.mock.method(globalThis, 'fetch', async (url, { signal, body }) => {
    const path = url.replace('http://director.invalid', '');
    calls.push({ url, path, signal, body: body ? JSON.parse(body) : undefined });
    if (state.offline) throw new Error('private diagnostic');
    const answer = state.answers[path.split('?')[0]];
    if (answer) return Response.json(answer);
    if (path === '/api/director/memory') return Response.json({ rules: state.rules });
    if (path === '/api/director/drafts') return Response.json({ drafts: state.drafts });
    if (path === '/api/director/jobs') return Response.json({ jobs: state.jobs });
    const { chats } = state;
    return Response.json({ chats, running: chats.filter(r => r.running).length, awaiting: chats.filter(r => r.awaiting).length });
  });
  installed({
    typebox: { Type: new Proxy({}, { get: () => () => ({}) }) },
    on: (name, callback) => handlers.set(name, callback),
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand: (name, command) => commands.set(name, command.handler),
    sendMessage: (...message) => sent.push(message),
    setActiveTools: names => { active = names; },
  });
  const sessionManager = { getLeafEntry: () => state.leaf, getEntry: id => entries.get(id) };
  return {
    state, calls, tools, commands, sent, active: () => active,
    start: (systemPrompt = ['Runtime', 'Project rules'], reason = 'prompt') =>
      handlers.get('before_agent_start')({ systemPrompt, reason }, { sessionManager }),
    commit(entry) {
      state.leaf = { id: String(entries.size), parentId: state.leaf?.id, ...entry };
      entries.set(state.leaf.id, state.leaf);
    },
  };
}

test('Director appends only changed, committed fleet data without rewriting policy or prior messages', async t => {
  const { state, calls, start, commit } = fixture(t);
  state.chats = [{ path: '/one.jsonl', title: 'Checkout API', snippet: 'Initial check' }];
  const first = await start();
  assert.equal(first.message.display, false);
  assert.equal(first.message.attribution, 'agent');
  assert.deepEqual(first.systemPrompt.slice(1), ['Runtime', 'Project rules']);
  assert.doesNotMatch(JSON.stringify(first.systemPrompt), /Checkout API|Initial check|one\.jsonl/);
  assert.match(first.message.content, /Initial check/);
  assert.deepEqual((await start()).message, first.message, 'abandoned preparation does not consume snapshot');
  commit({ type: 'custom_message', ...first.message });
  commit({ type: 'message' });
  const prefix = JSON.stringify(first);
  assert.equal((await start()).message, undefined, 'no repeated snapshot');
  state.chats[0].snippet = 'Updated status';
  const second = await start();
  assert.deepEqual(second.systemPrompt, first.systemPrompt);
  assert.equal(JSON.stringify(first), prefix);
  assert.match(second.message.content, /Updated status/);
  assert.doesNotMatch(second.message.content, /What you know about/, 'unchanged rules are not said again');
  assert.equal(calls.filter(c => c.path === '/api/director/fleet').length, 4);
  assert.ok(calls.every(c => c.signal instanceof AbortSignal));
  commit({ type: 'custom_message', ...second.message });
  commit({ type: 'compaction' });
  const whole = (await start()).message;
  assert.match(whole.content, /What you know about[^]*Updated status/, 'compaction requires fresh context');
  state.leaf = undefined;
  assert.deepEqual((await start()).message, whole, 'new branch cannot inherit deduplication state');
});

test('Director prioritises waiting and running chats, bounds context and never shortens action targets', async t => {
  const { state, start } = fixture(t);
  state.chats = Array.from({ length: 25 }, (_, i) => ({
    path: `/project/${i}.jsonl`, title: 'x'.repeat(500), snippet: 'y'.repeat(500), awaiting: i === 24, running: i === 23,
  }));
  state.chats[0].path = '/oversized/' + 'z'.repeat(3_000) + '.jsonl';
  const { message } = await start();
  assert.ok(message.content.slice(message.content.indexOf('Live fleet snapshot')).length <= 2_000);
  assert.doesNotMatch(message.content, /oversized/);
  const rows = message.content.split('\n').filter(line => line.startsWith('[')).map(line => JSON.parse(line));
  assert.equal(rows.length, 6);
  assert.deepEqual(rows.slice(0, 2).map(row => row[2]), ['/project/24.jsonl', '/project/23.jsonl']);
  assert.match(message.content, /19 more recent chats/);
});

test('Director supports string policy, skips revival fetches and keeps failures out of the prefix', async t => {
  const { state, start, calls } = fixture(t);
  const { systemPrompt } = await start('Runtime rules', 'revive');
  assert.match(systemPrompt, /Runtime rules$/);
  assert.equal(calls.length, 0);
  state.offline = true;
  const offline = await start('Runtime rules');
  assert.equal(offline.systemPrompt, systemPrompt);
  assert.match(offline.message.content, /unavailable/);
  assert.doesNotMatch(offline.message.content, /private diagnostic/);
  state.offline = false;
  const empty = await start('Runtime rules');
  assert.equal(empty.systemPrompt, systemPrompt);
  assert.match(empty.message.content, /0 recent/);
});

test('parallel Director tools share only identical pending listings', async t => {
  const { tools, calls } = fixture(t);
  const run = (name, params) => tools.get(name).execute('test', params, new AbortController().signal);
  await Promise.all([run('pulse_list_chats', {limit:50}), run('pulse_search_chats', {query:'progress'}),
    run('pulse_read_chat', {sessionPath:'/tmp/test.jsonl'})]);
  assert.ok(calls.some(c => c.path.startsWith('/api/director/story?')));
  assert.equal(calls.filter(c => c.url.endsWith('/api/sessions?limit=50')).length, 1);
  const before = calls.length;
  await run('pulse_list_chats', {limit:50});
  assert.equal(calls.length, before + 2, 'later reads must see fresh state');
});

test('every prompt carries the rules in force, and marks what is not one', async t => {
  const { state, start, commit } = fixture(t);
  const rule = (id, state, text, more) => ({ id, state, kind: 'prompting', text, ...more });
  state.rules = [
    rule('r1', 'active', 'Say the end state, not the steps', { when: 'Briefs for new work', quote: 'just ask what you want' }),
    rule('r2', 'suggested', 'Ask for a screenshot'),
    rule('r3', 'dismissed', 'Always ask for tests'),
  ];
  state.drafts = [{ id: 'd1', title: 'Checkout API', text: 'Ship it', outcome: { fate: 'other', sent: 'Not yet', reply: 'Holding.' } },
    { id: 'd2', title: 'Docs', text: 'Unsent words', outcome: { fate: 'waiting' } }];
  const { message } = await start();
  const [rules, suggested, refused] = message.content.split(/You suggested these|They turned these down/);
  assert.match(rules, /r1: Say the end state, not the steps.*Briefs for new work.*just ask what you want/);
  assert.doesNotMatch(rules, /screenshot|Always ask/);
  assert.match(suggested, /not rules[^]*r2: Ask for a screenshot/);
  assert.match(refused, /r3: Always ask for tests/);
  assert.match(message.content, /Checkout API": "Ship it" → they sent something else[^]*Not yet[^]*Holding/);
  assert.doesNotMatch(message.content, /Unsent words/, 'a draft nobody answered teaches nothing');

  commit({ type: 'custom_message', ...message });
  state.rules[1].state = 'active';
  const next = (await start()).message;
  assert.match(next.content, /r2: Ask for a screenshot/);
  assert.doesNotMatch(next.content, /Live fleet snapshot|What came of/);

  state.offline = true;
  assert.match((await start()).message.content, /could not be read just now/, 'lost rules are not mistaken for none');
});

test('a chat is read as its requests and how each ended, the newest whole', async t => {
  const { state, tools } = fixture(t);
  const turn = (n, reply) => ({ at: 0, request: `Request ${n}`, reply, toolCalls: n, toolErrors: 0 });
  const newest = `Start. ${'x'.repeat(9_000)} Do you want A or B?`;
  state.answers['/api/director/story'] = {
    total: 60, first: turn(1, 'Goal understood'),
    turns: [...Array.from({ length: 39 }, (_, i) => turn(i + 21, 'y'.repeat(5_000))), turn(60, newest)],
  };
  const read = async params => (await tools.get('pulse_read_chat')
    .execute('id', { sessionPath: '/tmp/test.jsonl', ...params }, new AbortController().signal)).content[0].text;
  const story = await read();
  assert.ok(story.includes(newest));
  assert.match(story, /\[1\/60\][^\n]*\nTHEY WROTE: Request 1\n[^]*earlier turns not shown[^]*\[60\/60\]/);
  assert.ok(story.length < 40_000, `${story.length} characters`);
  assert.doesNotMatch(await read({ view: 'steps' }), /THEY WROTE/);
});

test('Director drafts without sending, and reports what the daemon made of a rule', async t => {
  const { state, calls, tools } = fixture(t);
  const run = (name, params) => tools.get(name).execute('id', params, new AbortController().signal);
  state.answers['/api/director/drafts'] = { ok: true, draft: { id: 'd4' } };
  const draft = await run('pulse_draft_message', { sessionPath: '/tmp/test.jsonl', message: 'Continue', chatTitle: 'Docs', rules: ['r1'] });
  assert.match(draft.content[0].text, /as draft d4 for "Docs"\. Not sent\.\npath: \/tmp\/test\.jsonl$/);
  assert.deepEqual(calls.at(-1).body, { sessionPath: '/tmp/test.jsonl', title: 'Docs', text: 'Continue', rules: ['r1'] });
  assert.ok(!calls.some(c => c.path.startsWith('/api/prompt')));

  // The daemon found no request to remember in their words.
  state.answers['/api/director/memory'] = { ok: true, note: 'It waits.', rule: { id: 'r7', seq: 12, state: 'suggested', text: 'Keep it short' } };
  const saved = await run('pulse_remember', { action: 'save', text: 'Keep it short', quote: 'too long' });
  assert.match(saved.content[0].text, /^r7 suggested \(version 12\)\n.*Not a rule yet.*It waits\.$/);
test('a waiting question is read whole, not by its title', async t => {
  const { state, calls, tools } = fixture(t);
  const read = async () => (await tools.get('pulse_read_chat')
    .execute('id', { sessionPath: '/tmp/test.jsonl' }, new AbortController().signal)).content[0].text;
  assert.doesNotMatch(await read(), /Waiting for an answer/);
  assert.ok(!calls.some(c => c.path.startsWith('/api/ask')), 'nothing waits, nothing is asked for');
  state.answers['/api/history'] = { ok: true, entries: [], extensionDialogs: { requests: [{ id: 'd1' }] } };
  state.answers['/api/ask'] = { ok: true, text: 'Wireless debugging is off.\nIs it on?\n- It is on now' };
  assert.match(await read(), /Waiting for an answer to:\nWireless debugging is off\.\nIs it on\?\n- It is on now/);
});


  state.answers['/api/director/memory'] = { ok: false, error: 'Those words are not in anything they wrote.' };
  await assert.rejects(run('pulse_forget', { id: 'r7', quote: 'drop it' }), /not in anything they wrote/);
});

const job = (more) => ({
  id: 'j1', title: 'Check running chats', task: 'Say which need steering', when: 'Every 30 min',
  watch: { kind: 'chats', of: [] }, acts: false, state: 'active', why: '', next: 1, looks: 4, runs: 1, cost: 0.02, log: [], ...more,
});

test('Director knows its jobs, and is told again only when one changes', async t => {
  const { state, start, commit } = fixture(t);
  const first = (await start()).message;
  assert.match(first.content, /Jobs you repeat for them: none\./);
  commit({ type: 'custom_message', ...first });
  state.jobs = [job()];
  const second = (await start()).message;
  assert.match(second.content, /j1 "Check running chats": Every 30 min, active/);
  commit({ type: 'custom_message', ...second });
  // A look that found nothing moves only what Director has no use for.
  state.jobs = [job({ next: 99, looks: 5 })];
  assert.equal((await start()).message, undefined);
  state.jobs = [job({ state: 'paused', why: 'Signed out' })];
  assert.match((await start()).message.content, /paused \(Signed out\)/);
});

test('a job is set up with the words that asked for it, and only what was given is changed', async t => {
  const { state, tools, calls } = fixture(t);
  state.answers['/api/director/jobs'] = { ok: true, job: job() };
  const run = params => tools.get('pulse_job').execute('test', params);
  const made = await run({
    action: 'create', title: 'Check running chats', task: 'Say which need steering',
    every: 30, watch: 'chats', quote: 'every 30 minutes',
  });
  assert.equal(made.content[0].text, 'j1 active\nCheck running chats\nEvery 30 min');
  assert.deepEqual(calls.at(-1).body, {
    action: 'create', title: 'Check running chats', task: 'Say which need steering',
    schedule: { every: 30 }, watch: { kind: 'chats', of: [] }, quote: 'every 30 minutes',
  });
  await run({ action: 'pause', id: 'j1', quote: 'stop' });
  assert.deepEqual(calls.at(-1).body, { action: 'pause', id: 'j1', quote: 'stop' });
  state.answers['/api/director/jobs'] = { ok: false, error: 'Only they decide on jobs.' };
  await assert.rejects(run({ action: 'remove', id: 'j1' }), /Only they decide/);
});

test('what a run found goes into the conversation without starting a turn', async t => {
  const { commands, sent } = fixture(t);
  const replies = [];
  const report = { content: 'Your job found something', details: { job: 'j1' } };
  await commands.get('pulse-job-report')(`r9 ${JSON.stringify(report)}`, {
    ui: { setStatus: (...said) => replies.push(said) },
    sessionManager: { ensureOnDisk: async () => assert.deepEqual(sent, [], 'omp keeps what comes after it was told to') },
  });
  assert.deepEqual(sent, [[{ customType: 'pulse-job-report', display: true, ...report }, { triggerTurn: false }]]);
  assert.deepEqual(replies, [['omp-pulse:r9', '{"ok":true}']]);
});

test('a run can only look, unless the daemon says that its job may act', async t => {
  const { state, start, active, tools, calls } = fixture(t, installRun);
  const own = { session: '/sessions/.pulse-jobs/run.jsonl' };
  state.jobs = [job({ acts: true, running: { session: '/sessions/.pulse-jobs/other.jsonl' } }), job({ running: own })];
  const { systemPrompt } = await start();
  assert.equal(systemPrompt.length, 1, 'a prompt for writing code is not paid for');
  const changes = /send|run_command|start|stop|answer|open_on|remember|forget|pulse_job|ask/;
  assert.ok(active().includes('pulse_report') && active().includes('pulse_read_chat'));
  assert.deepEqual(active().filter(name => changes.test(name)), []);
  state.jobs[1].acts = true;
  await start();
  assert.ok(active().includes('pulse_send_message') && !active().includes('pulse_job'));
  state.offline = true;
  await start();
  assert.deepEqual(active().filter(name => changes.test(name)), [], 'not knowing is a no');

  state.offline = false;
  state.answers['/api/sessions'] = { sessions: [{ path: '/a.jsonl', title: 'Retries' }] };
  await tools.get('pulse_report').execute('test', { chats: [{ sessionPath: 'retries', why: 'It waits.', message: 'Go on' }] });
  assert.deepEqual(calls.at(-1).body, {
    action: 'report', session: own.session,
    report: { text: '', finished: false, chats: [{ why: 'It waits.', message: 'Go on', path: '/a.jsonl', title: 'Retries' }] },
  });
});
