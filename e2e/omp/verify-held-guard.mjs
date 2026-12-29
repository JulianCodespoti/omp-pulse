#!/usr/bin/env node
// While we wait for the sole slot the file can change. The new daemon
// must still check an instruction passed on to it by an update.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, appendFileSync } from 'node:fs';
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
  const busy = chatOn(local, 'Hold this slot', 8);
  await api('prompt', { sessionPath: busy, commandId: randomUUID(), text: 'Use the ask tool to ask me: "Ship the blue one?"' });
  await until('the only slot occupied', async () => (await api('awaiting')).sessions.includes(busy), 30_000);
  const held = [];
  for (const label of ['Solved','Wanted']) {
    const path = chatOn(local, label, 5);
    const last = (await api(`history?session=${encodeURIComponent(path)}`)).entries.at(-1);
    assert.match(last.replyRevision, /^[0-9a-f]{16}$/);
    const ask = {commandId:`after1-${last.replyRevision}-${randomUUID()}`,sessionPath:path+'#unchanged', text:`Reply with exactly: ${label}Now`};
    await api('prompt', ask);
    await until('agent slot full', async () => (await receipt(ask)).code === 'agents_busy', 5000);
    held.push({ path, ask });
  }
  const before = (await api('swap')).daemonInstanceId;
  await api('swap', {});
  await until('the new daemon', async () => {
    const after = (await api('swap').catch(() => ({}))).daemonInstanceId;
    return after && after !== before;
  }, 20_000);
  // No process owns this fixture. A writer has finished and left by
  // the time the agent can start it.
  appendFileSync(held[0].path, JSON.stringify({type:'message', id:'a0000003', parentId:'a0000002',timestamp:new Date().toISOString(),message:{role:'assistant',content:[{type:'text',text:'Solved'}],stopReason:'stop'}})+'\n');
  await api('prompt', held[0].ask);
  assert.equal((await api('panes/answer', { sessionPath: busy, text: 'Yes', optionIndex: 0 })).ok, true);
  const final = await until('both decisions', async () => {
    const rows = await Promise.all(held.map(({ask}) => receipt(ask)));
    return rows.every(row => ['failed','completed'].includes(row.state)) && rows;
  }, 45_000);
  const sent = held.map(({path}) => readSessionEntries(path).filter(r => r.message?.role === 'user').length - 1);
  const outcomes = final.map(r => r.code ?? r.state);
  console.log({ outcomes, sent });
  assert.deepEqual(outcomes, ['chat_changed','completed']);
  assert.deepEqual(sent, [0,1]);
} finally {
  stopAll();
}
