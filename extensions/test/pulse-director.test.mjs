import assert from 'node:assert/strict';
import test from 'node:test';

// The extension reads the daemon link at import. All requests below are mocked.
process.env.OMP_PULSE_DIRECTOR_URL = 'http://director.invalid';
process.env.OMP_PULSE_DIRECTOR_TOKEN = 'fixture';
const { default: install } = await import('../omp-pulse-director.ts');

function fixture(t) {
  const handlers = new Map(), calls = [], entries = new Map(), tools = new Map();
  const state = { chats: [], offline: false, leaf: undefined };
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    calls.push({ url, signal });
    if (state.offline) throw new Error('private diagnostic');
    const { chats } = state;
    return Response.json({ chats, running: chats.filter(r => r.running).length, awaiting: chats.filter(r => r.awaiting).length });
  });
  install({
    typebox: { Type: new Proxy({}, { get: () => () => ({}) }) },
    on: (name, callback) => handlers.set(name, callback),
    registerTool(tool) { tools.set(tool.name, tool); },
  });
  const sessionManager = { getLeafEntry: () => state.leaf, getEntry: id => entries.get(id) };
  return {
    state, calls, tools,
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
  assert.equal(calls.length, 4);
  assert.ok(calls.every(c => c.url === 'http://director.invalid/api/director/fleet' && c.signal instanceof AbortSignal));
  commit({ type: 'custom_message', ...second.message });
  commit({ type: 'compaction' });
  assert.deepEqual((await start()).message, second.message, 'compaction requires fresh context');
  state.leaf = undefined;
  assert.deepEqual((await start()).message, second.message, 'new branch cannot inherit deduplication state');
});

test('Director prioritises waiting and running chats, bounds context and never shortens action targets', async t => {
  const { state, start } = fixture(t);
  state.chats = Array.from({ length: 25 }, (_, i) => ({
    path: `/project/${i}.jsonl`, title: 'x'.repeat(500), snippet: 'y'.repeat(500), awaiting: i === 24, running: i === 23,
  }));
  state.chats[0].path = '/oversized/' + 'z'.repeat(3_000) + '.jsonl';
  const { message } = await start();
  assert.ok(message.content.length <= 2_000);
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
  assert.equal(calls.length, 7);
  assert.equal(calls.filter(c => c.url.endsWith('/api/sessions?limit=50')).length, 1);
  await run('pulse_list_chats', {limit:50});
  assert.equal(calls.length, 9, 'later reads must see fresh state');
});
