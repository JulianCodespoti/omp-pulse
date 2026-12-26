#!/usr/bin/env node
// No handover this time. When a daemon dies with two sends waiting
// for an agent, the second is just as definitely unsent as the first.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { at, Daemon, headers, stopAll, until } from '../lib/alerts.mjs';
import { chatOn } from '../lib/second-daemon.mjs';

const { OMP_PULSE_TEST_TMP: tmp, PI_CODING_AGENT_DIR: agent } = process.env;
assert(tmp && agent === join(tmp, 'agent') && JSON.parse(readFileSync(join(agent, 'config.yml'), 'utf8')).modelRoles.default === 'pulsefixture/scripted',
  'use e2e/run.sh with its local scripted agent');
process.env.OMP_PULSE_MAX_CHILDREN = '1';
const daemon = new Daemon();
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
  const before = [status(await send(waiting[0])), status(await send(waiting[1]))];
  assert.equal(before[0], 'accepted/agents_busy');
  assert.deepEqual((await api('awaiting')).sessions, [busy.sessionPath]);
  await daemon.kill();
  await daemon.start();
  const after = (await Promise.all(waiting.map(check))).map(status);
  const repeated = (await Promise.all(waiting.map(send))).map(status);
  const running = status(await check(busy));
  const untouched = original.equals(readFileSync(sessionPath));
  console.log({ before, after, repeated, running, untouched });
  assert(untouched, 'neither send reached an agent, including the repeated POSTs');
  assert.deepEqual(repeated, after);
  assert.equal(running, 'forwarded/agent_accepted_outcome_untracked');
  assert.deepEqual(after, ['failed/agents_busy', 'failed/agents_busy'], 'offer both sends back for editing');
  assert.equal(before[1], 'accepted/agents_busy');
} finally {
  stopAll();
}
