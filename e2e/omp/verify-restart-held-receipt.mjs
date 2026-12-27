#!/usr/bin/env node
// No handover this time. When a daemon dies with three sends waiting
// for an agent, all three are definitely unsent, even across a copy.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { at, Daemon, headers, stopAll, until } from '../lib/alerts.mjs';
import { chatOn } from '../lib/second-daemon.mjs';

const { OMP_PULSE_TEST_TMP: tmp, PI_CODING_AGENT_DIR: agent } = process.env;
assert(tmp && agent === join(tmp, 'agent') && JSON.parse(readFileSync(join(agent, 'config.yml'), 'utf8')).modelRoles.default === 'pulsefixture/scripted',
  'use e2e/run.sh with its local scripted agent');
process.env.OMP_PULSE_MAX_CHILDREN = '1';
const daemon = new Daemon();
// One phone still has the original file open. omp has gone on in a
// copy, so the next phone starts there. Both send to the same agent.
function continuation(path) {
  const before = readFileSync(path, 'utf8').trim().split('\n').map(s => JSON.parse(s));
  const [head, , last] = before;
  const id = randomUUID();
  const file = join(dirname(path), `2026-09-01T02-00-00-000Z_${id}.jsonl`);
  const at = new Date(Date.now() - 60000).toISOString();
  before[0] = { ...head, id, timestamp: at, continuationOf: head.id, parentSession: head.id };
  before.push({ ...last, id: 'f0066666', timestamp: at, parentId: last.id, message: { ...last.message, content: [{type:'text', text:'In the copy'}] } });
  writeFileSync(file, before.map(row => JSON.stringify(row)).join('\n')+'\n',{flag:'wx'});
  return file;
}
async function api(route, body) {
  const response = await fetch(`${daemon.base}/api/${route}`, {
    headers: { ...headers, 'Content-Type': 'application/json', Connection: 'close' },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  });
  assert.equal(response.status, 200, route);
  return response.json();
}
const send = async command => (await api('prompt', command)).receipt;
const check = async ({ commandId, sessionPath }) => (await api(`receipts/${commandId}?session=${encodeURIComponent(sessionPath)}`)).receipt;
const status = ({ state, code }) => `${state}/${code ?? '-'}`;
try {
  await daemon.start();
  assert.notEqual(daemon.port, 7682);
  const disk = { scratch: at('work'), sessions: at('sessions') };
  const busy = { sessionPath: chatOn(disk, 'Busy', 6), commandId: randomUUID(), text: 'Use the ask tool to ask me: "Ship the blue one?"' };
  await send(busy);
  await until('the only agent to be at work', async () => (await api('awaiting')).sessions.includes(busy.sessionPath), 30_000);
  const sessionPath = chatOn(disk, 'Waiting', 5);
  const original = readFileSync(sessionPath);
  const waiting = ['FIRST', 'SECOND'].map(label => ({ sessionPath, commandId: randomUUID(), text: `Reply with exactly: ${label}` }));
  const copy = continuation(sessionPath);
  const next = readFileSync(copy);
  waiting.push({ ...waiting[1], commandId: randomUUID(), sessionPath: copy, text: 'Reply with exactly: THIRD' });
  const before = [];
  for (const command of waiting) before.push(status(await send(command)));
  assert.equal(before[0], 'accepted/agents_busy');
  assert.deepEqual((await api('awaiting')).sessions, [busy.sessionPath]);
  await daemon.kill();
  await daemon.start();
  const after = (await Promise.all(waiting.map(check))).map(status);
  const repeated = (await Promise.all(waiting.map(send))).map(status);
  const running = status(await check(busy));
  const untouched = original.equals(readFileSync(sessionPath)) && next.equals(readFileSync(copy));
  console.log({ before, after, repeated, running, untouched });
  assert(untouched, 'no send reached an agent, including the repeated POSTs');
  assert.deepEqual(repeated, after);
  assert.equal(running, 'forwarded/agent_accepted_outcome_untracked');
  assert.deepEqual(after, waiting.map(() => 'failed/agents_busy'), 'offer all three sends back for editing');
  assert.deepEqual(before, waiting.map(() => 'accepted/agents_busy'));
} finally {
  stopAll();
}
