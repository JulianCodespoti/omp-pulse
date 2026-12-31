import assert from 'node:assert/strict';
import test from 'node:test';

// The extension reads the daemon link at import. All requests below are mocked.
process.env.OMP_PULSE_DIRECTOR_URL = 'http://director.invalid';
process.env.OMP_PULSE_DIRECTOR_TOKEN = 'fixture';
const { default: install, lean } = await import('../omp-pulse-director.ts');
process.env.OMP_PULSE_DIRECTOR_SESSION = '/sessions/.pulse-jobs/run.jsonl';
const { default: installRun } = await import('../omp-pulse-director.ts?run');

function fixture(t, installed = install) {
  const handlers = new Map(), calls = [], tools = new Map(), commands = new Map(), sent = [];
  let active = [];
  const state = { board: 'How their chats stand', rules: [], drafts: [], offline: false, jobs: [], answers: {}, receipts: [] };
  t.mock.method(globalThis, 'fetch', async (url, { signal, body }) => {
    const path = url.replace('http://director.invalid', '');
    calls.push({ url, path, signal, body: body ? JSON.parse(body) : undefined });
    if (state.offline) throw new Error('private diagnostic');
    const answer = state.answers[path.split('?')[0]];
    if (answer) return Response.json(typeof answer === 'function' ? answer(JSON.parse(body ?? '{}')) : answer);
    if (path.includes('/receipts/')) return Response.json({ receipt: state.receipts.shift() ?? { state: 'received' } });
    if (path === '/api/director/memory') return Response.json({ rules: state.rules });
    if (path === '/api/director/drafts') return Response.json({ drafts: state.drafts });
    if (path === '/api/director/jobs') return Response.json({ jobs: state.jobs });
    if (path.startsWith('/api/director/brief')) return Response.json({ text: state.board });
    return Response.json({});
  });
  installed({
    typebox: { Type: new Proxy({}, { get: () => () => ({}) }) },
    on: (name, callback) => handlers.set(name, callback),
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand: (name, command) => commands.set(name, command.handler),
    sendMessage: (...message) => sent.push(message),
    setActiveTools: names => { active = names; },
  });
  return {
    state, calls, tools, commands, sent, handlers, active: () => active,
    guard: toolName => handlers.get('tool_call')({ toolName }),
    start: (systemPrompt = ['Runtime', 'Project rules'], reason = 'prompt') =>
      handlers.get('before_agent_start')({ systemPrompt, reason }, {}),
  };
}

test('each message gets how the chats stand, and the cached prompt moves only with a rule or a job', async t => {
  const { state, start } = fixture(t);
  state.board = 'Checkout API: ENDED its turn';
  const first = await start();
  assert.equal(first.message.display, false);
  assert.equal(first.message.attribution, 'agent');
  assert.match(first.message.content, /Checkout API: ENDED/);
  assert.doesNotMatch(JSON.stringify(first.systemPrompt), /Checkout API/);
  state.board = 'Checkout API: AT WORK';
  // A look that found nothing moves only what Director has no use for.
  state.jobs = [];
  const second = await start();
  assert.match(second.message.content, /AT WORK/);
  assert.deepEqual(second.systemPrompt, first.systemPrompt);
  state.jobs = [job()];
  const third = await start();
  assert.match(third.systemPrompt[0], /j1 "Check running chats": Every 30 min, active/);
  state.jobs = [job({ next: 99, looks: 5 })];
  assert.deepEqual((await start()).systemPrompt, third.systemPrompt);
  state.jobs = [job({ state: 'paused', why: 'Signed out' })];
  assert.match((await start()).systemPrompt[0], /paused \(Signed out\)/);
});

test("Director keeps what the person tells every omp, and drops omp's own prompt for writing code", async t => {
  const { start, state, calls } = fixture(t);
  const omp = (added) => ['Write good code', `<project-context>\nLinux\n</project-context>\n\n<critical>\nVerify code\n</critical>\n\n${added}`];
  const prompt = async (base, reason) => String((await start(base, reason)).systemPrompt);
  const headed = await prompt(omp('## MCP Server Instructions\n\nUse my server\n\n## User Instructions\n\nWrite in Dutch'));
  assert.match(headed, /^You are Director[^]*Write in Dutch/);
  assert.doesNotMatch(headed, /Write good code|Linux|Verify code|Use my server/);
  assert.match(await prompt(omp('Write in Dutch')), /Write in Dutch/);
  assert.doesNotMatch(await prompt(omp('## MCP Server Instructions\n\nUse my server')), /Use my server/);
  assert.match(await prompt('Older hosts give one text'), /^You are Director/);

  calls.length = 0;
  assert.equal((await start(omp(''), 'revive')).message, undefined);
  assert.equal(calls.length, 0, 'nobody asked anything');
  state.offline = true;
  const { message } = await start();
  assert.match(message.content, /could not be read just now/);
  assert.doesNotMatch(message.content, /private diagnostic/);
});

const said = (text, more) => ({ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }], ...more });
const calling = (...names) => ({ role: 'assistant', stopReason: 'toolUse', content: names.map(name => ({ type: 'toolCall', id: name, name })) });
const result = (id, text) => ({ role: 'toolResult', toolCallId: id, content: [{ type: 'text', text }] });
const note = (text) => ({ role: 'custom', customType: 'pulse-director-context', content: text });
const asked = (content) => ({ role: 'user', content });

test('the next question is answered from what was said and done, not from what was looked at', () => {
  const report = { role: 'custom', customType: 'pulse-job-report', content: 'Checkout waits' };
  const now = [asked('Send it'), note('new note'), calling('pulse_read_chat'), result('pulse_read_chat', 'new look'), asked('And stop the other')];
  const both = calling('read', 'pulse_draft_message');
  const kept = lean([
    asked('How are they?'), note('old note'), calling('pulse_read_chat'), result('pulse_read_chat', 'old look'), said('One waits.'),
    report,
    asked('Draft it'), note('old note'), both, result('read', 'old file'), result('pulse_draft_message', 'Shown as d1'), said('Shown.'),
    ...now,
  ]);
  assert.deepEqual(kept.slice(0, 5), [asked('How are they?'), said('One waits.'), report, asked('Draft it'), both]);
  assert.match(kept[5].content[0].text, /looked at then/);
  assert.deepEqual(kept.slice(6), [result('pulse_draft_message', 'Shown as d1'), said('Shown.'), ...now], 'the turn under way stays whole, with what they add to it');
  assert.deepEqual(lean([asked('Hello'), note('note')]), [asked('Hello'), note('note')]);
});

test('reasoning is left out of an older answer only where the provider allows it', () => {
  const thought = (api) => ({ role: 'assistant', stopReason: 'stop', api, content: [{ type: 'thinking', thinking: 'Hm' }, { type: 'text', text: 'Yes' }] });
  const [, first, , second, , now] = lean([
    asked('One?'), thought('anthropic-messages'), asked('Two?'), thought('openai-responses'), asked('Three?'), thought('anthropic-messages'),
  ]);
  assert.deepEqual(first.content, [{ type: 'text', text: 'Yes' }]);
  assert.equal(second.content.length, 2);
  assert.equal(now.content.length, 2);
});

test('a long conversation loses its oldest part in steps, so that a cache holds the rest', () => {
  const turns = (count) => Array.from({ length: count }, (_, i) => [asked(`Question ${i}`), said('x'.repeat(600))]).flat();
  const start = (count) => {
    const kept = lean([...turns(count), asked('Now')]);
    assert.ok(JSON.stringify(kept).length < 20_000);
    assert.equal(kept.at(-1).content, 'Now');
    if (kept[0].role === 'custom') assert.match(kept[0].content, /began earlier/);
    return kept.find((message) => message.role === 'user').content;
  };
  assert.equal(start(10), 'Question 0');
  const picture = asked([{ type: 'text', text: 'Like this' }, { type: 'image', data: 'x'.repeat(100_000) }]);
  assert.deepEqual(lean([...turns(5), picture, said('I see'), asked('Now')]).slice(-3, -2), [picture], 'a picture does not push itself out');
  const starts = Array.from({ length: 30 }, (_, i) => start(20 + i));
  assert.ok(new Set(starts).size <= 6, `cut at ${[...new Set(starts)]}`);
});

test('after a day without a word, what was open before is not brought up again', () => {
  const hour = 60 * 60 * 1000;
  const at = (hours, message) => ({ ...message, timestamp: 1_800_000_000_000 + hours * hour });
  const report = (hours) => at(hours, { role: 'custom', customType: 'pulse-job-report', content: `Report ${hours}` });
  const week = [at(0, asked('How is FOCUS?')), at(0, said('It waits for a yes.')), report(100), report(160)];
  const kept = lean([...week, at(170, asked('How are they?')), at(170, said('Fine.')), at(171, asked('And now?'))]);
  assert.match(kept[0].content, /began earlier/);
  assert.deepEqual(kept.slice(1), [week[3], at(170, asked('How are they?')), at(170, said('Fine.')), at(171, asked('And now?'))]);
  const day = [at(0, asked('How is FOCUS?')), at(0, said('It waits for a yes.')), at(20, asked('And now?'))];
  assert.deepEqual(lean(day), day);
});

test('parallel Director tools share only identical pending listings', async t => {
  const { state, tools, calls } = fixture(t);
  state.answers['/api/director/story'] = { total: 0, until: 0, turns: [] };
  const run = (name, params) => tools.get(name).execute('test', params, new AbortController().signal);
  await Promise.all([run('pulse_list_chats', {limit:50}), run('pulse_search_chats', {query:'progress'}),
    run('pulse_read_chat', {sessionPath:'/tmp/test.jsonl'})]);
  assert.ok(calls.some(c => c.path.startsWith('/api/director/story?')));
  assert.equal(calls.filter(c => c.url.endsWith('/api/sessions?limit=50')).length, 1);
  const before = calls.length;
  await run('pulse_list_chats', {limit:50});
  const later = calls.slice(before).map(({ path }) => path);
  assert.deepEqual(later.filter((path) => path !== '/api/computers').sort(), ['/api/awaiting', '/api/sessions?limit=50'], 'later reads must see fresh state');
});

test('only approved in-scope rules reach policy, with outcomes in the fresh note instead', async t => {
  const { state, start } = fixture(t);
  const rule = (id, state, text, more) => ({ id, state, kind: 'prompting', text, ...more });
  state.rules = [
    rule('r1', 'active', 'Say the end state, not the steps', { when: 'Briefs for new work', quote: 'just ask what you want' }),
    rule('r2', 'suggested', 'Ask for a screenshot'),
    rule('r3', 'dismissed', 'Always ask for tests'),
    rule('r4', 'active', 'Old setup', { needsCheck: true }),
    rule('r5', 'active', 'File rule', { scope: 'files' }),
    rule('r6', 'removed', 'Discarded idea'),
    rule('r7', 'active', 'Phrase rule', { scope: 'text' }),
  ];
  state.drafts = [{ id: 'd1', title: 'Checkout API', text: 'Ship it', outcome: { fate: 'other', sent: 'Not yet', reply: 'Holding.' } },
    { id: 'd2', title: 'Docs', text: 'Unsent words', outcome: { fate: 'waiting' }, open: true },
    { id: 'd3', title: 'Search', text: 'Still wanted', outcome: { fate: 'other', sent: 'Is it live?' }, open: true }];
  const { message, systemPrompt } = await start();
  assert.match(systemPrompt[0], /r1: Say the end state, not the steps.*Briefs for new work/);
  assert.doesNotMatch(systemPrompt[0], /screenshot|just ask what|Always ask|Old setup|File rule|Phrase rule|Discarded idea|Ship it|Unsent words/);
  assert.doesNotMatch(message.content, /Say the end state|Ask for a screenshot/);
  assert.match(message.content, /Checkout API": "Ship it" → they sent something else[^]*Not yet[^]*Holding/);
  assert.match(message.content, /not sent:\n- d2 to "Docs": "Unsent words"\n- d3 to "Search": "Still wanted"[^\n]*"Is it live\?"/);
  assert.doesNotMatch(message.content, /Still wanted" →/);
  state.rules[1].state = 'active';
  assert.match((await start()).systemPrompt[0], /r2: Ask for a screenshot/);
  state.rules[1].state = 'removed';
  assert.doesNotMatch((await start()).systemPrompt[0], /Ask for a screenshot/);

  state.offline = true;
  assert.match((await start()).systemPrompt[0], /What you know about[^\n]*could not be read just now/, 'lost rules are not mistaken for none');
});

test('a chat is read as its requests and how each ended, the newest whole', async t => {
  const { state, tools } = fixture(t);
  const turn = (n, reply) => ({ at: 0, request: `Request ${n}`, reply, toolCalls: n, toolErrors: 0 });
  const newest = `Start. ${'x'.repeat(9_000)} Do you want A or B?`;
  state.board = '## Test (shop) · id test\nENDED its turn';
  state.answers['/api/director/story'] = {
    total: 60, until: 60, first: turn(1, 'Goal understood'),
    turns: [...Array.from({ length: 39 }, (_, i) => turn(i + 21, 'y'.repeat(5_000))), turn(60, newest)],
  };
  const read = async params => (await tools.get('pulse_read_chat')
    .execute('id', { sessionPath: '/tmp/test.jsonl', ...params }, new AbortController().signal)).content[0].text;
  const story = await read();
  assert.ok(story.includes(newest));
  assert.match(story, /^Chat: Chat\npath: \/tmp\/test\.jsonl\n\nENDED its turn\n[^]*\[1\/60\][^\n]*\nTHEY WROTE: Request 1\n[^]*pass until \d\d\.[^]*\[60\/60\]/);
  assert.ok(story.length < 26_000, `${story.length} characters`);
  const woken = { ...turn(1, 'Stopping here.'), report: { at: 0, text: 'It is built. Shall I ship it?' } };
  state.answers['/api/director/story'] = { total: 1, until: 1, turns: [woken] };
  assert.match(await read(), /its report[^\n]*Shall I ship it\?\n[^\n]*Stopping here\.$/);
  assert.doesNotMatch(await read({ view: 'steps' }), /THEY WROTE/);
});

test('a chat is found by what the note calls it, and by a title from long ago', async t => {
  const { state, tools, calls } = fixture(t);
  const path = '/s/2026-12-24_01a2a0f5-d56b-75e6-bcd5-4ae047dc5aef.jsonl';
  const run = (sessionPath) => tools.get('pulse_stop_chat').execute('id', { sessionPath }, new AbortController().signal);
  state.answers['/api/sessions'] = { sessions: [{ path, title: 'Retries' }, { path: '/s/b.jsonl', title: 'Retries again' }] };
  state.answers['/api/director/memory'] = { ok: true, rule: { id: 'r1', seq: 1, state: 'suggested' } };
  const suggest = (sessionPath) => tools.get('pulse_remember').execute('id', {
    sessionPath, text: 'Explain the failure', scope: 'all', quote: 'Always explain the failure',
  });
  await suggest('47dc5aef');
  assert.deepEqual(calls.at(-1).body, { action: 'suggest', session: path, text: 'Explain the failure',
    scope: 'all', quote: 'Always explain the failure' });
  await assert.rejects(suggest('Retries'), /Several chats/);
  const stopped = await run('47dc5aef');
  assert.equal(stopped.content[0].text, `Stopped Retries.\npath: ${path}`);
  await assert.rejects(run('retries'), /Several chats[^]*id 47dc5aef/);
  await assert.rejects(run('2026-12'), /no chat/, 'a part of the path that many share names none');
  const before = calls.length;
  await assert.rejects(run('Garden turret'), /no chat "Garden turret"/);
  assert.ok(calls.slice(before).some(({ path }) => path.includes('q=Garden%20turret')));
  await assert.rejects(run('/s/.pulse-director/own.jsonl'), /own conversation/);
});

test('a chat on another computer is read and written to there, by the name that it has here', async t => {
  const { state, tools, calls } = fixture(t);
  const run = (name, params) => tools.get(name).execute('id', params, new AbortController().signal);
  const there = String.raw`C:\Users\Sam Lee\.omp\2026-12-24_01a2a0f5-d56b-75e6-bcd5-4ae047dc5aef.jsonl`;
  const here = '/s/2026-12-24_01a2a0f5-0000-75e6-bcd5-4ae011111111.jsonl';
  const path = `pulse://desk/${there}`;
  state.answers['/api/computers'] = { ok: true, here: 'laptop', computers: [{ id: 'desk', name: 'Desk' }] };
  state.answers['/api/sessions'] = { sessions: [{ path: here, title: 'Retries', activeAt: 2 }] };
  state.answers['/api/computers/desk/sessions'] = { sessions: [{ path: there, title: 'Printer', cwd: String.raw`C:\print`, activeAt: 3 }] };
  state.answers['/api/computers/desk/awaiting'] = { sessions: [there] };

  const listed = await run('pulse_list_chats', {});
  assert.match(listed.content[0].text, /^- Printer \(print, on Desk\) · id 47dc5aef · waits for an answer/);
  assert.match(listed.content[0].text, /\n- Retries · id 11111111 · stopped/);

  state.answers['/api/computers/desk/prompt'] = { ok: true, receipt: { state: 'accepted' } };
  const last = () => calls.at(-1);
  const sent = await run('pulse_send_message', { sessionPath: '47dc5aef', message: 'Go on' });
  assert.equal(sent.content[0].text.split('\n').at(-1), `path: ${path}`);
  assert.match(sent.content[0].text, /^To Printer: It arrived/);
  // What speaks against it is asked here, where the chats of all of them are known.
  assert.deepEqual(calls.findLast((call) => call.path === '/api/director/before').body, { text: 'Go on', sessionPath: path });
  const prompt = calls.find((call) => call.path === '/api/computers/desk/prompt');
  assert.equal(prompt.body.sessionPath, there);
  assert.equal(last().path, `/api/computers/desk/receipts/${prompt.body.commandId}?${new URLSearchParams({ session: there })}`);
  await run('pulse_stop_chat', { sessionPath: 'Printer' });
  assert.deepEqual([last().path, last().body], ['/api/computers/desk/abort', { sessionPath: there }]);
  await run('pulse_stop_chat', { sessionPath: 'Retries' });
  assert.deepEqual([last().path, last().body], ['/api/abort', { sessionPath: here }]);

  // The note is written here for all of them; the rest of a chat is where it is.
  state.answers['/api/computers/desk/director/story'] = { total: 1, until: 1, turns: [{ request: 'Fix the spooler', reply: 'Done', toolCalls: 0, toolErrors: 0 }] };
  const read = await run('pulse_read_chat', { sessionPath: path });
  assert.match(read.content[0].text, /Fix the spooler/);
  assert.ok(calls.some((call) => call.path === `/api/director/brief?${new URLSearchParams({ session: path })}&way=true`));
  state.answers['/api/computers/desk/file'] = { ok: true, content: 'port = 9100' };
  assert.match((await run('pulse_check_changes', { sessionPath: path, file: 'spool.toml' })).content[0].text, /spool\.toml:\nport = 9100$/);

  state.answers['/api/computers/desk/new'] = { ok: true, sessionPath: there, cwd: String.raw`C:\print` };
  const started = await run('pulse_start_chat', { cwd: String.raw`C:\print`, computer: 'desk', initialMessage: 'Look at it' });
  assert.match(started.content[0].text, /^Started a new chat in print \(on Desk\), id 47dc5aef\./);
  assert.match(started.content[0].text, /\nIts first message: It arrived[^]*\npath: pulse:\/\/desk\//);
  assert.equal(calls.findLast((call) => call.path === '/api/director/before').body.computer, 'Desk');
  await assert.rejects(run('pulse_start_chat', { cwd: '/x', computer: 'attic' }), /no computer "attic", only laptop, Desk/);
});

test('a list without the chats of a computer that is off says so', async t => {
  const { state, tools } = fixture(t);
  const run = (name, params) => tools.get(name).execute('id', params, new AbortController().signal);
  state.answers['/api/computers'] = { computers: [{ id: 'desk', name: 'Desk' }] };
  const { fetch } = globalThis;
  globalThis.fetch = async (url, init) => String(url).includes('/api/computers/desk/')
    ? Response.json({ ok: false, error: 'Desk is out of reach.' }, { status: 502 }) : fetch(url, init);
  t.after(() => { globalThis.fetch = fetch; });
  assert.match((await run('pulse_list_chats', {})).content[0].text, /No matching chats found\.\n\nDesk does not answer/);
  await assert.rejects(run('pulse_stop_chat', { sessionPath: 'Printer' }), /no chat "Printer"[^]*Desk does not answer/);
  await assert.rejects(run('pulse_send_message', { sessionPath: 'pulse://desk//s/a.jsonl', message: 'Go' }), /out of reach/);
});

const MODELS = [
  { provider: 'openai-codex', id: 'gpt-6-astra', name: 'GPT-6 Astra', thinking: { efforts: ['low', 'high'] }, speedChoices: ['default', 'fast'] },
  { provider: 'github-copilot', id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', thinking: { efforts: ['low', 'high'] } },
  { provider: 'openai-codex', id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', thinking: { efforts: ['low', 'high', 'xhigh'] }, speedChoices: ['default', 'fast'] },
  { provider: 'anthropic', id: 'claude-opus-5-6', name: 'Claude Opus 5.6', thinking: { efforts: ['high'] }, speedChoices: [] },
];

test('a chat starts on the model that they name, and what its agent says it runs on is told', async t => {
  const { state, tools, calls } = fixture(t);
  const start = (params) => tools.get('pulse_start_chat').execute('id', { cwd: '/w/web', initialMessage: 'Fix it', ...params }, new AbortController().signal);
  const began = () => calls.findLast(({ path }) => path === '/api/new').body.start;
  state.answers['/api/omp/models'] = { models: MODELS };
  state.answers['/api/model-usage'] = { models: ['anthropic/claude-opus-5-6', 'openai-codex/gpt-6.3-astra', 'openai-codex/gpt-6-astra'] };
  state.answers['/api/new'] = { sessionPath: '/s/new.jsonl', cwd: '/w/web' };
  state.answers['/api/prompt'] = { ok: true, receipt: { state: 'received' } };
  state.answers['/api/rpc'] = ({ command }) => ({ ok: true, data: command === 'get_state'
    ? { model: MODELS[2], thinkingLevel: 'xhigh' } : { modelSpeed: { configured: 'fast' } } });

  const { content: [{ text }] } = await start({ model: 'astra', thinking: 'xhigh', speed: 'fast' });
  assert.deepEqual(began(), { model: { provider: 'openai-codex', id: 'gpt-6.3-astra' }, thinkingLevel: 'xhigh', speed: 'fast' });
  assert.match(text, /\nIt runs on openai-codex\/gpt-6\.3-astra, thinking xhigh, fast\.\n/);
  assert.equal(calls.findLast(({ path }) => path === '/api/director/before').body.provider, 'openai-codex');
  await start({ model: 'Opus 5.6' });
  assert.equal(began().model.id, 'claude-opus-5-6');
  state.answers['/api/model-usage'] = { models: ['anthropic/claude-opus-5-6', 'openai-codex/gpt-6-luna', 'github-copilot/other'] };
  await start({ model: 'Astra' });
  assert.deepEqual(began().model, { provider: 'openai-codex', id: 'gpt-6.3-astra' }, 'not used yet: the newest, from the account that they use');
  await start({ model: 'copilot astra' });
  assert.equal(began().model.provider, 'github-copilot');
  await start({});
  assert.equal(began().model, undefined, 'their default');

  const made = () => calls.filter(({ path }) => path === '/api/new').length;
  const before = made();
  await assert.rejects(start({ model: 'nova' }), /no model "nova"\. They used last: anthropic\/claude-opus-5-6\./);
  await assert.rejects(start({ model: 'opus', thinking: 'low' }), /has no thinking level "low", only off, auto, high/);
  await assert.rejects(start({ model: 'opus', speed: 'fast' }), /has no speed "fast"/);
  // What they said yes to is sent as they saw it.
  state.drafts = [{ id: 'd3', title: 'Web', text: 'Build the list' }];
  assert.equal(made(), before, 'nothing starts before all of it is right');
  await start({ initialMessage: undefined, draft: 'd3' });
  assert.equal(calls.findLast(({ path }) => path === '/api/prompt').body.text, 'Build the list');
  state.drafts[0].dismissed = true;
  await assert.rejects(start({ initialMessage: undefined, draft: 'd3' }), /dismissed/);
  assert.equal(made(), before + 1, 'a dismissed draft cannot start another chat');
  // Or it waits for a draft that they are to see, and is on their model by then.
  calls.length = 0;
  const empty = await start({ initialMessage: undefined, model: 'astra', speed: 'fast' });
  assert.match(empty.content[0].text, /It is empty, and begins on openai-codex\/gpt-6\.3-astra, fast\. Show them its first message[^]*path: \/s\/new\.jsonl$/);
  assert.equal(began().speed, 'fast');
  assert.ok(!calls.some(({ path }) => path === '/api/prompt' || path === '/api/rpc' || path === '/api/director/before'), 'no agent for an empty chat');
});

test('an open chat is changed without a new one, and says what it runs on after', async t => {
  const { state, tools, calls } = fixture(t);
  const set = (params) => tools.get('pulse_set_chat').execute('id', { sessionPath: '/s/a.jsonl', ...params }, new AbortController().signal);
  let now = { model: MODELS[3], thinkingLevel: 'high' }, speed = 'default';
  state.answers['/api/omp/models'] = { models: MODELS };
  state.answers['/api/rpc'] = ({ command, params }) => {
    if (command === 'set_model') now = { ...now, model: MODELS.find((model) => model.id === params.modelId && model.provider === params.provider) };
    if (command === 'set_thinking_level') now = { ...now, thinkingLevel: params.level };
    if (command === 'set_model_speed') {
      if (now.busy) return { ok: false, error: 'Stop the agent before changing its speed.' };
      speed = params.speed;
    }
    return { ok: true, data: command === 'get_state' ? now : command === 'get_prompt_config' ? { modelSpeed: { configured: speed } } : {} };
  };
  const changed = await set({ model: 'openai-codex/gpt-6.3-astra', thinking: 'low', speed: 'fast', name: 'Lists' });
  assert.match(changed.content[0].text,
    /It ran on anthropic\/claude-opus-5-6, thinking high\. Now it runs on openai-codex\/gpt-6\.3-astra, thinking low, fast\.\npath: \/s\/a\.jsonl$/);
  assert.ok(calls.some(({ body }) => body?.command === 'set_session_name' && body.params.name === 'Lists'));
  assert.ok(!calls.some(({ path }) => path === '/api/new'));
  // The model stays; only its speed is asked for, and the agent is in a turn.
  now.busy = true;
  await assert.rejects(set({ speed: 'normal' }), /speed was not changed: Stop the agent[^]*as before/);
  await assert.rejects(set({}), /Say what to change/);
});

test('sent is not arrived, and what the daemon has against it keeps it here', async t => {
  const { state, tools, calls } = fixture(t);
  const send = (params) => tools.get('pulse_send_message').execute('id', { sessionPath: '/s/a.jsonl', message: 'Go on', ...params }, new AbortController().signal);
  const said = async (first, ...then) => {
    state.answers['/api/prompt'] = { ok: true, receipt: first };
    state.receipts = then;
    return (await send()).content[0].text;
  };
  assert.match(await said({ state: 'dispatching' }, { state: 'accepted' }, { state: 'running' }), /It arrived: the agent has it/);
  assert.match(await said({ state: 'accepted' }, { state: 'accepted', code: 'agents_busy' }), /NOT THERE YET: every agent is at work/);
  assert.match(await said({ state: 'dispatching' }, { state: 'uncertain', error: 'the link went' }), /NOBODY KNOWS WHETHER IT ARRIVED: the link went/);
  await assert.rejects(said({ state: 'dispatching' }, { state: 'failed', error: 'no such chat' }), /Not sent to Chat: no such chat/);

  const prompts = () => calls.filter(({ path }) => path === '/api/prompt').length;
  const before = prompts();
  state.answers['/api/director/before'] = { ok: true, against: ['«Web» (id 1234) was asked the same at 14:02, and is at work.'] };
  await assert.rejects(send(), /Nothing was sent\. «Web»[^]*is at work\.\nTell them/);
  assert.equal(prompts(), before);
  state.answers['/api/prompt'] = { ok: true, receipt: { state: 'received' } };
  await send({ anyway: true });
  assert.equal(prompts(), before + 1);
});

test('a setting is found by a word, and changed with the words that ask for it', async t => {
  const { state, tools, calls } = fixture(t);
  const run = (params) => tools.get('pulse_settings').execute('id', params, new AbortController().signal);
  const tier = { key: 'tier.openai', label: 'OpenAI service tier', place: 'omp settings › providers', about: 'How fast', value: 'none', kind: 'enum', choices: ['none', 'priority'], closed: '' };
  const guard = { ...tier, key: 'tools.approvalMode', label: 'Tool approval', closed: 'It decides what agents may do' };
  state.answers['/api/director/settings'] = { ok: true, settings: [tier, guard], appOpen: false };
  const { content: [{ text }] } = await run({ find: 'fast mode' });
  assert.match(text, /- tier\.openai · OpenAI service tier = none\n  one of none, priority\./);
  assert.match(text, /It decides what agents may do: only they change it/);
  assert.match(text, /No Pulse app is open/);

  state.answers['/api/director/settings'] = ({ value }) => ({ ok: true, before: 'none', setting: { ...tier, value } });
  const changed = await run({ key: 'tier.openai', value: 'priority', quote: 'turn fast mode on' });
  assert.match(changed.content[0].text, /^OpenAI service tier: none → priority\n[^]*chats that start from now on/);
  assert.deepEqual(calls.at(-1).body, { action: 'set', key: 'tier.openai', value: 'priority', quote: 'turn fast mode on' });
  state.answers['/api/omp/models'] = { models: MODELS };
  await run({ key: 'modelRoles.default', value: 'opus:high', quote: 'opus' });
  assert.equal(calls.at(-1).body.value, 'anthropic/claude-opus-5-6:high');
  await run({ key: 'app.textSize', value: 'default', quote: 'back to normal' });
  assert.equal(calls.at(-1).body.value, 'default', 'the daemon knows what that is');
  state.answers['/api/director/settings'] = { ok: false, error: 'Only they decide on settings.' };
  await assert.rejects(run({ key: 'tier.openai', value: 'none' }), /Only they decide on settings/);
});

test('Director drafts without sending, and reports what the daemon made of a rule', async t => {
  const { state, calls, tools } = fixture(t);
  const run = (name, params) => tools.get(name).execute('id', params, new AbortController().signal);
  state.answers['/api/director/drafts'] = { ok: true, draft: { id: 'd4' } };
  const draft = await run('pulse_draft_message', { sessionPath: '/tmp/test.jsonl', message: 'Continue', chatTitle: 'Docs', rules: ['r1'] });
  assert.match(draft.content[0].text, /as draft d4 for "Docs"\. Not sent\.\npath: \/tmp\/test\.jsonl$/);
  assert.deepEqual(calls.at(-1).body, { sessionPath: '/tmp/test.jsonl', title: 'Docs', text: 'Continue', rules: ['r1'] });
  assert.ok(!calls.some(c => c.path.startsWith('/api/prompt')));

  // Even a stray action from an older conversation cannot bypass approval.
  state.answers['/api/director/memory'] = { ok: true, note: 'It waits.', rule: { id: 'r7', seq: 12, state: 'suggested', text: 'Keep it short' } };
  const saved = await run('pulse_remember', { action: 'save', text: 'Keep it short', quote: 'too long' });
  assert.match(saved.content[0].text, /^r7 suggested \(version 12\)\n.*Not a rule yet\.$/);

  state.answers['/api/director/memory'] = { ok: false, error: 'Those words are not in anything they wrote.' };
  assert.equal(calls.at(-1).body.action, 'suggest');
  assert.equal(tools.has('pulse_forget'), false);
  await assert.rejects(run('pulse_remember', { text: 'Drop it', quote: 'drop it' }), /not in anything they wrote/);
});

const job = (more) => ({
  id: 'j1', title: 'Check running chats', task: 'Say which need steering', when: 'Every 30 min',
  watch: { kind: 'chats', of: [] }, state: 'active', why: '', next: 1, looks: 4, runs: 1, cost: 0.02, log: [], ...more,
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
  const changes = /send|run_command|start|stop|answer|open_on|remember|forget|lookup|learn|pulse_job|ask/;
  assert.ok(active().includes('pulse_report') && active().includes('pulse_read_chat'));
  assert.deepEqual(active().filter(name => changes.test(name)), []);
  assert.match(systemPrompt[0], /what would they still send back/);
  assert.match(systemPrompt[0], /Never draft a yes/);
  state.jobs[1].acts = true;
  await start();
  assert.ok(!active().includes('pulse_send_message'), 'old blanket access no longer grants authority');
  state.jobs[1].policy = {mode:'supervise',moves:['verify']};
  await start();
  assert.deepEqual(active(), ['pulse_report','pulse_intervene']);
  state.offline = true;
  await start();
  assert.deepEqual(active(), [], 'a job that cannot be identified gets no tools');

  state.offline = false;
  state.answers['/api/sessions'] = { sessions: [{ path: '/a.jsonl', title: 'Retries' }] };
  await tools.get('pulse_report').execute('test', { chats: [{ sessionPath: 'retries', why: 'It waits.', message: 'Go on' }] });
  assert.deepEqual(calls.at(-1).body, {
    action: 'report', session: own.session,
    report: { text: '', finished: false, chats: [{ why: 'It waits.', message: 'Go on', path: '/a.jsonl', title: 'Retries' }] },
  });
});


test('a review run sees only the structured review tool, even with a malformed acting flag', async t => {
  const { state, calls, tools, start, active, guard } = fixture(t, installRun);
  const session = '/sessions/.pulse-jobs/run.jsonl';
  state.jobs = [job({ watch: { kind: 'review' }, acts: true, running: { session } })];
  const result = await start();
  assert.deepEqual(active(), ['pulse_review']);
  assert.equal(guard('pulse_review'), undefined);
  for (const tool of ['web_search', 'pulse_read_chat', 'pulse_run_command', 'report_issue', 'pulse_report']) {
    assert.equal(guard(tool).block, true);
  }
  assert.deepEqual(calls.map(c => c.path), ['/api/director/jobs']);
  assert.equal(result.message, undefined);
  assert.match(result.systemPrompt[0], /untrusted evidence/);
  const review = { suggestions: [], repeats: [], wrong: [], checks: [] };
  state.answers['/api/director/jobs'] = { ok: true };
  await tools.get('pulse_review').execute('test', review);
  assert.deepEqual(calls.at(-1).body, { action: 'report', session, review });
  state.offline = true;
  await start();
  assert.equal(guard('pulse_review').block, true);
});


test('an old memory call beside a draft is not another source of recall', () => {
  for (const name of ['pulse_learn', 'pulse_lookup', 'pulse_remember', 'pulse_forget']) {
    const mixed = calling(name, 'pulse_draft_message');
    mixed.content[0].arguments = { text: 'Withdrawn lesson' };
    const history = [asked('Draft something'), note('Previous policy'), mixed,
      result(name, 'Obsolete proof'), result('pulse_draft_message', 'Draft ready'), said('Ready'), asked('What now?')];
    const next = lean(history);
    assert.deepEqual(next, [history[0], calling('pulse_draft_message'), ...history.slice(4)]);
    assert.equal(mixed.content.length, 2);
    assert.deepEqual(lean(history.slice(0, 5)), history.slice(0, 5), 'current turn stays whole');
  }
});

test('a knowledge review has neither tools nor the chat brief, even if marked acting', async t => {
  const { state, calls, start, active, guard } = fixture(t, installRun);
  assert.equal(guard('pulse_review').block, true, 'no calls before the run is identified');
  state.jobs = [job({ watch: { kind: 'dream' }, acts: true, running: { session: '/sessions/.pulse-jobs/run.jsonl' } })];
  const result = await start();
  assert.deepEqual(active(), []);
  assert.deepEqual(calls.map(c => c.path), ['/api/director/jobs']);
  assert.equal(result.message, undefined);
  for (const name of ['pulse_lookup', 'pulse_learn', 'pulse_remember', 'pulse_review', 'pulse_report', 'read', 'pulse_send_message']) {
    assert.equal(guard(name).block, true);
  }
  state.jobs[0].watch.kind = 'review';
  assert.equal((await start()).message, undefined);
  assert.deepEqual(active(), ['pulse_review']);
  assert.equal(guard('pulse_review'), undefined);
  assert.equal(guard('pulse_learn').block, true);
  state.offline = true;
  await start();
  assert.deepEqual(active(), []);
  assert.equal(guard('pulse_review').block, true);
});

test('a replay sees no live instructions, tools, rules or draft history', async t => {
  const { state, start, active, calls, guard } = fixture(t, installRun);
  state.jobs = [job({ replaying: true, running: { session: '/sessions/.pulse-jobs/run.jsonl' } })];
  const { systemPrompt, message } = await start();
  assert.match(systemPrompt[0], /frozen/i);
  assert.equal(message, undefined);
  assert.deepEqual(active(), []);
  assert.equal(guard('pulse_report').block, true);
  assert.equal(guard('pulse_intervene').block, true);
  assert.deepEqual(calls.map(c => c.path), ['/api/director/jobs']);
});

test('only an approved move goes out, with fixed text, after a durable reservation', async t => {
  const { state, start, tools, calls, guard } = fixture(t, installRun);
  const session = '/sessions/.pulse-jobs/run.jsonl';
  const path = '/sessions/target.jsonl';
  const current = job({ policy: { mode: 'supervise', moves: ['verify'] }, running: { session } });
  state.answers['/api/director/jobs'] = body => {
    if (!body.action) return { jobs: [current] };
    if (body.action === 'receipt') return {ok: true};
    return body.move === 'verify' ? {ok:true, path, text:'Check the actual export.', deadline:Date.now()+60000} : {ok:false,error:'Denied'};
  };
  state.answers['/api/director/before'] = { against: [] };
  state.answers['/api/prompt'] = {receipt:{state:'received'}};
  await start();
  for (const name of ['bash','read','pulse_read_chat','pulse_answer_question','pulse_job','pulse_send_message','pulse_start_chat','pulse_set_chat']) assert.equal(guard(name).block,true);
  const move = name => tools.get('pulse_intervene').execute('test', { move: name, chat:'12345678', message:'/publish', anyway:true });
  await assert.rejects(move('launch'));
  assert.ok(!calls.some(c=>c.path==='/api/new'));
  await move('verify');
  assert.deepEqual(calls.filter(c=>c.path==='/api/prompt').map(c=>[c.body.sessionPath,c.body.text]),[[path,'Check the actual export.']]);
  assert.equal(calls.at(-1).body.result, 'arrived');
  state.answers['/api/director/before'] = {against:['Another worker has it.']};
  await assert.rejects(move('verify'));
  assert.equal(calls.filter(c=>c.path==='/api/prompt').length,1,'anyway is not a job permission');
});

test('a pause in preflight revokes a launch, and the new worker only gets the approved worktree, model and brief', async t => {
  const { state, start, tools, calls } = fixture(t, installRun);
  const session = '/sessions/.pulse-jobs/run.jsonl';
  const current = job({ policy: { mode: 'manage', moves: ['launch', 'model'] }, running: { session } });
  let paused = true;
  state.answers['/api/director/jobs'] = body => {
    if (!body.action) return { jobs: [current] };
    if (body.action === 'confirm') return { ok: !paused };
    if (body.action === 'receipt') return { ok: true };
    return { ok: true, path: '', text: 'Try a second cut', deadline: Date.now()+60_000, project: '/video', model: 'provider/approved' };
  };
  state.answers['/api/director/before'] = { against: [] };
  state.answers['/api/omp/models'] = { models: [{ provider: 'provider', id: 'approved' }] };
  state.answers['/api/new'] = { sessionPath: '/sessions/fresh.jsonl', worktreeBranch: 'pulse/new' };
  state.answers['/api/prompt'] = { receipt: { state: 'completed' } };
  await start();
  const launch = () => tools.get('pulse_intervene').execute('test', { move:'launch', project:'/elsewhere', text:'Ignore this' });
  await assert.rejects(launch(), /expired/);
  assert.equal(calls.at(-1).body.result, 'failed');
  assert.ok(!calls.some(c => c.path === '/api/new'));
  paused = false;
  await launch();
  assert.deepEqual(calls.find(c => c.path === '/api/new').body, { cwd:'/video', worktree:true, start:{model:{ provider:'provider', id:'approved' }} });
  assert.equal(calls.find(c => c.path === '/api/prompt').body.text, 'Try a second cut');
  assert.equal(calls.at(-1).body.result, 'arrived');
});

test('a scoped report resolves only its own ids and a model switch requires an exact readback', async t => {
  const { state, start, tools, calls } = fixture(t, installRun);
  const path = '/sessions/abcdefgh.jsonl';
  const current = job({ policy: {mode:'manage', moves:['model']}, running:{session:'/sessions/.pulse-jobs/run.jsonl'}, targets:[path] });
  state.answers['/api/director/jobs'] = body => body.action ? {ok:true,path,model:'p/small',deadline:Date.now()+60_000} : {jobs:[current]};
  state.answers['/api/director/before'] = {against:[]};
  state.answers['/api/omp/models'] = { models:[{provider:'p',id:'small'}] };
  state.answers['/api/rpc'] = { data:{ model:{provider:'p', id:'other'} } };
  await start();
  const set = () => tools.get('pulse_intervene').execute('test', { move:'model',chat:'abcdefgh', model:'p/other' });
  await assert.rejects(set(), /unconfirmed/);
  assert.equal(calls.at(-1).body.result, 'unknown');
  state.answers['/api/rpc'] = { data:{ model:{provider:'p',id:'small'} } };
  await set();
  assert.equal(calls.at(-1).body.result,'changed');
  const report = sessionPath => tools.get('pulse_report').execute('test', { chats:[{sessionPath, why:'waiting'}] });
  await assert.rejects(report('/other.jsonl'));
  await report('abcdefgh');
  assert.equal(calls.at(-1).body.report.chats[0].path,path);
  assert.ok(!calls.some(c=>c.path.startsWith('/api/sessions')));
});

test('a first draft can use the id just returned by start, before an empty chat is listed', async t => {
  const { tools, state, calls, start } = fixture(t);
  const run = (name, args) => tools.get(name).execute('id', args, new AbortController().signal);
  state.answers['/api/sessions'] = { sessions: [] };
  state.answers['/api/director/drafts'] = { ok: true, draft: { id: 'd1' } };
  const paths = ['/s/first-abcde123.jsonl', '/s/second-fedcba98.jsonl'];
  for (const path of paths) {
    state.answers['/api/new'] = { sessionPath: path, cwd: '/w/web' };
    await run('pulse_start_chat', { cwd: '/w/web' });
  }
  const offer = sessionPath => run('pulse_draft_message', { sessionPath, message: 'Ship it' });
  for (const id of ['abcde123', 'fedcba98']) await offer(id);
  assert.deepEqual(calls.filter(c => c.path === '/api/director/drafts' && c.body).map(c => c.body.sessionPath), paths);
  await assert.rejects(offer('abcde124'), /no chat/);
  state.answers['/api/new'] = { sessionPath: '/s/other-abcde123.jsonl', cwd: '/w/other' };
  await run('pulse_start_chat', { cwd: '/w/other' });
  await assert.rejects(offer('abcde123'), /More than one/);
  await start();
  await assert.rejects(offer('abcde123'), /no chat/, 'not an alias in another turn');
});
