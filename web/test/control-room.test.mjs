import assert from 'node:assert/strict';
import test from 'node:test';
import { importBundled } from './support/bundle-module.mjs';

const { checkpoint, difference, fingerprint, visit, workingSet, previewLines, draftOn } = await importBundled('web/src/app/nav/control-room.ts');
const chat = { path: '/private/a.jsonl', activeAt: 5, revision: '1', running: true,
  now: { tools: 3, step: 'Reading the private branch', todo: { at: 2, total: 4, text: 'Migrate the tables' } } };
const here = 'https://laptop.test', there = 'https://office.test';
const key = (path, origin = here) => fingerprint(origin, path);
const last = checkpoint(chat, 'working');

test('time, revision, tool chatter and bookkeeping do not constitute a new step', () => {
  assert.equal(difference(chat, 'working', undefined), 'first');
  for (let tools = 4; tools < 100; tools++) {
    const next = { ...chat, activeAt: tools, revision: String(tools), now: { ...chat.now, tools, step: `Tool ${tools}` } };
    assert.equal(difference(next, 'working', last), 'same');
  }
  assert.equal(difference({ ...chat, now: { ...chat.now, todo: { ...chat.now.todo, at: 3 } } }, 'working', last), 'step');
  assert.equal(difference({ ...chat, activityStale: true }, 'working', last), 'stale');
  assert.doesNotMatch(JSON.stringify(last), /private|Migrate/);
});

test('answers, failures and requests supersede progress; repeated inspections are quiet', () => {
  const answer = { ...chat, snippet: { role: 'assistant', text: 'Index deployed' } };
  assert.equal(difference(answer, 'working', last), 'update');
  assert.equal(difference(answer, 'working', checkpoint(answer, 'working')), 'same');
  const done = { ...answer, running: false, now: null, lastTurnOutcome: 'completed' };
  assert.equal(difference(done, 'unread', last), 'reply');
  assert.equal(difference(done, 'idle', checkpoint(done, 'unread')), 'same');
  assert.equal(difference({ ...done, lastTurnOutcome: 'failed' }, 'idle', last), 'stopped');
  const failed = { ...done, snippet: undefined, lastTurnOutcome: 'failed' };
  assert.equal(difference(failed, 'idle', checkpoint(failed, 'idle')), 'stopped');
  const asked = { ...answer, pendingAsk: { question: 'Ship?' } };
  assert.equal(difference(asked, 'needs-you', last), 'ask');
  assert.equal(difference({ ...asked, pendingAsk: { question: 'Rollback?' } }, 'needs-you', checkpoint(asked, 'needs-you')), 'ask');
});

test('the strip prioritises three available recents, then activity, other visits and stable listing order', () => {
  const states = ['working', 'idle', 'on-computer', 'idle', 'needs-you', 'unread', 'working', 'idle', 'idle'];
  const rows = Array.from({ length: 500 }, (_, i) => ({ id: String(i), state: states[i] ?? 'idle' }));
  const recent = ['gone', '1', '3', '8', '7', '100', '99'];
  assert.deepEqual(workingSet(rows, recent, '3').map(row => row.id),
    ['1', '8', '7', '4', '0', '6', '5', '100', '99', '2', '9', '10']);
  assert.deepEqual(workingSet(rows, [], null).map(row => row.id),
    ['4', '0', '6', '5', '1', '2', '3', '7', '8', '9', '10', '11']);
});

test('the previous three distinct chats lead, even with equal paths, without resurrecting a removed chat', () => {
  const ids = [key('a'), key('b'), key('a', there), key('c'), key('d'), key('e')];
  let recent = [];
  for (let i = 0; i < 600; i++) {
    const id = key(`other-${i}`);
    recent = visit(visit(recent, id), id);
    assert.equal(recent.length, Math.min(i + 1, 12));
    assert.equal(new Set(recent).size, recent.length);
  }
  for (const id of [ids[3], ids[1], ids[2], ids[1], key('missing'), ids[0]]) recent = visit(recent, id);
  const candidates = ids.map((id, index) => ({ id, state: index === 5 ? 'needs-you' : 'working' }));
  assert.deepEqual(workingSet(candidates, recent, ids[0]).map(c => c.id), [ids[1], ids[2], ids[3], ids[5], ids[4]]);
  assert.equal(workingSet(candidates, visit(recent, ids[1]), ids[1])[0].id, ids[0]);
});

test('a Director draft matches its exact computer, not a hostname prefix, title or bare path', () => {
  const computers = [{ id: 'pc', url: `${there}/app/` }];
  const draft = { open: true, session: `pulse://pc/${chat.path}` };
  assert.equal(draftOn(draft, chat.path, there, computers), true);
  for (const origin of [null, here, `${there}.other`]) assert.equal(draftOn(draft, chat.path, origin, computers), false);
  assert.equal(draftOn({ ...draft, open: false }, chat.path, there, computers), false);
  assert.equal(draftOn({ ...draft, session: chat.path }, chat.path, null, computers), true);
  assert.equal(draftOn({ ...draft, session: chat.path }, chat.path, there, computers), false);
});

const { arrival } = await importBundled('web/src/app/nav/transition.ts');
test('a destination uses the same device clock, exact machine and exact session, once and promptly', () => {
  const trip = 'a472fbc0-6436-42bd-9237-7e6b5e8758f9';
  const ticket = JSON.stringify({ trip, at: 500, to: key(chat.path, there) });
  assert.deepEqual(arrival(ticket, key(chat.path, there), 730), { trip, ms: 230 });
  assert.equal(arrival(ticket, key(chat.path, here), 730), null);
  assert.equal(arrival(ticket, key('other', there), 730), null);
  for (const now of [499, 60501]) assert.equal(arrival(ticket, key(chat.path, there), now), null);
  for (const invalid of ['{', ticket.replace(trip, chat.path)]) assert.equal(arrival(invalid, key(chat.path, there), 730), null);
});

test('a clipped step and its full reply appear once without conflating distinct work', () => {
  const reply = 'The preview now opens in week view. All 11 cases pass.';
  for (const step of [reply, 'The preview now opens in week view.', 'The preview now opens in we…', 'The preview   now opens in we...', 'The **preview** now opens…']) {
    assert.deepEqual(previewLines(step, reply), [reply]);
    assert.deepEqual(previewLines(reply, step), [reply]);
  }
  assert.deepEqual(previewLines('Run test 1', 'Run test 11'), ['Run test 1', 'Run test 11']);
  assert.deepEqual(previewLines('Check the tablet', reply), ['Check the tablet', reply]);
  assert.deepEqual(previewLines(null, reply), [reply]);
  assert.deepEqual(previewLines('Waiting', null), ['Waiting']);
  assert.deepEqual(previewLines(null, null), []);
});
