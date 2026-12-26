#!/usr/bin/env node
// The only agent is waiting for an answer. Two sends to a different
// chat have reached the daemon. Update it, then send a third from a
// second client while the first two are still waiting for an agent.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { at, Daemon, headers, stopAll, until } from '../lib/alerts.mjs';
import { chatOn } from '../lib/second-daemon.mjs';
import { readSessionEntries } from '../lib/session-file.mjs';

const { OMP_PULSE_TEST_TMP: tmp, PI_CODING_AGENT_DIR: agent } = process.env;
assert(tmp && agent === join(tmp, 'agent') && JSON.parse(readFileSync(join(agent, 'config.yml'), 'utf8')).modelRoles.default === 'pulsefixture/scripted',
  'run through e2e/run.sh with the local scripted model');
process.env.OMP_PULSE_MAX_CHILDREN = '1';
const daemon = new Daemon();
async function api(route, body) {
  const response = await fetch(`${daemon.base}/api/${route}`, {
    headers: { ...headers, 'Content-Type': 'application/json', Connection: 'close' },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  });
  assert(response.ok, `${route}: ${response.status}`);
  return response.json();
}
const receipt = async ({ commandId, sessionPath }) => (await api(`receipts/${commandId}?session=${encodeURIComponent(sessionPath)}`)).receipt;
try {
  await daemon.start();
  assert(daemon.port !== 7682);
  const local = { scratch: at('work'), sessions: at('sessions') };
  const busy = chatOn(local, 'Hold this slot', 8), sessionPath = chatOn(local, 'The queue', 5);
  await api('prompt', { sessionPath: busy, commandId: randomUUID(), text: 'Use the ask tool to ask me: "Ship the blue one?"' });
  await until('the only slot occupied', async () => (await api('awaiting')).sessions.includes(busy), 30_000);
  const commands = ['ONE', 'TWO', 'THREE'].map(label => ({ commandId: randomUUID(), sessionPath, delivery: 'queue', text: `Reply with exactly: ${label}` }));
  // Do not race the requests. Complete each round trip before starting the next.
  await api('prompt', commands[0]);
  assert.equal((await receipt(commands[0])).code, 'agents_busy');
  await api('prompt', commands[1]);
  const before = (await api('swap')).daemonInstanceId;
  await api('swap', {});
  await until('the new daemon', async () => {
    const after = (await api('swap').catch(() => ({}))).daemonInstanceId;
    return after && after !== before;
  }, 20_000);
  await api('prompt', commands[2]);
  assert.deepEqual((await api('awaiting')).sessions, [busy]);
  // A lost response on the first phone must not add another copy.
  await api('prompt', commands[1]);
  const pending = await Promise.all(commands.map(receipt));
  const answer = await api('panes/answer', { sessionPath: busy, text: 'Yes', optionIndex: 0 });
  assert.equal(answer.ok, true);
  await until('all three answers', async () => (await Promise.all(commands.map(receipt))).every(r => r.state === 'completed'), 45_000);
  const order = (file) => readSessionEntries(file).filter(r => r.type === 'message' && r.message.role === 'user').slice(1)
    .map(({ message: { content } }) => commands.findIndex(c => c.text === (typeof content === 'string' ? content : content.map(p => p.text).join(''))) + 1);
  const actual = order(sessionPath);
  console.log({ held: pending.map(r => r.state), order: actual });
  assert.deepEqual(actual, [1, 2, 3], 'both older sends ahead of the new one, each once');
  assert(!order(busy).some(Boolean), 'nothing reached the chat that was at work');
} finally {
  stopAll();
}
