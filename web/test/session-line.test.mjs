import test from 'node:test';
import assert from 'node:assert/strict';
import { importBundled } from './support/bundle-module.mjs';

const { sessionLine } = await importBundled('web/src/app/session-line.ts');
const { runningTime } = await importBundled('web/src/app/session-format.ts');
const running = (now) => ({ path: '/a', status: 'streaming', running: true, now: { state: 'tool', since: 1, turnStartedAt: 1, tools: 0, ...now } });
const text = (session, state, isBrief) => sessionLine(session, state, isBrief)?.text ?? null;

test('a chat that waits says what it asks', () => {
  assert.deepEqual(sessionLine({ path: '/a', pendingAsk: { question: 'Limit by `user` or by **IP**?' } }, 'needs-you'), { text: 'Limit by user or by IP?', tone: 'warning' });
  assert.equal(text({ path: '/a', sessionState: { pendingInput: { method: 'confirm', title: 'Delete the branch?' } } }, 'needs-you'), 'Delete the branch?');
  assert.equal(text({ path: '/a', sessionState: { pendingApproval: { toolCallId: '1', toolName: 'bash' } }, pendingAsk: { question: 'Old?' } }, 'needs-you'), 'Needs approval');
  assert.equal(text({ path: '/a' }, 'needs-you'), 'Waiting for answer');
});

test('a working chat says its task, else its own words, and never a command', () => {
  assert.deepEqual(sessionLine(running({ tool: 'bash', label: 'npm test', step: 'Running the tests', todo: { text: 'Fix the cart', at: 4, total: 7 } }), 'working'), { text: 'Fix the cart', count: '4 of 7', tone: 'muted' });
  assert.deepEqual(sessionLine(running({ todo: { text: 'Fix the cart', at: 1, total: 1 } }), 'working'), { text: 'Fix the cart', tone: 'muted' });
  assert.equal(text(running({ tool: 'bash', label: 'cd ~/shop; npm test', step: 'Running the tests' }), 'working'), 'Running the tests');
  assert.equal(text(running({ tool: 'bash', label: 'cd ~/shop; npm test' }), 'working'), 'Running a command');
  assert.equal(text(running({ tool: 'edit', label: 'src/cart/invoice-client.ts' }), 'working'), 'Editing invoice-client.ts');
  assert.equal(text(running({ tool: 'read', label: `${'a/'.repeat(40)}…` }), 'working'), 'Reading a file');
  assert.equal(text({ path: '/a', sessionState: { turn: 'idle', activeAgents: 2 } }, 'working'), '2 agents running');
});

test('a reply nobody has opened says its first sentence, unless the turn was cut short', () => {
  const done = { path: '/a', lastTurnOutcome: 'completed', snippet: { role: 'assistant', text: 'Uploads are faster. And', gist: 'Uploads are faster.' } };
  assert.equal(text(done, 'unread'), 'Uploads are faster.');
  assert.equal(text(done, 'idle'), null);
  assert.equal(text({ ...done, snippet: { role: 'user', text: 'Hi' } }, 'unread'), null);
  for (const lastTurnOutcome of ['failed', 'interrupted']) {
    assert.deepEqual(sessionLine({ ...done, lastTurnOutcome }, 'unread'), { text: 'Stopped early', tone: 'danger' });
  }
});

test('with the status line off nothing of what was said is in the list', () => {
  assert.equal(text({ path: '/a', pendingAsk: { question: 'Which key?' } }, 'needs-you', true), 'Waiting for answer');
  assert.equal(text(running({ step: 'Running the tests' }), 'working', true), null);
  assert.equal(text({ path: '/a', snippet: { role: 'assistant', gist: 'Done with it all.' } }, 'unread', true), null);
  assert.equal(text({ path: '/a', interrupted: { startedAt: 1, detectedAt: 2, cause: 'exited' } }, 'idle', true), 'Interrupted');
});

test('a running time is as short as the times beside it', () => {
  const after = (minutes) => runningTime(0, minutes * 60_000);
  assert.deepEqual([after(0.5), after(12.9), after(95), after(600)], ['<1m', '12m', '1h 35m', '10h 0m']);
});
