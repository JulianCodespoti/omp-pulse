#!/usr/bin/env node
// A terminal is still the only writer. The first offline instruction is
// current and the second was written looking at that same, now old reply.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { startDesktopOmp } from '../lib/desktop-omp.mjs';
import { until } from '../lib/wait.mjs';
import { readSessionEntries } from '../lib/session-file.mjs';
import { SCRIPTED_MODEL } from '../lib/scripted-model.mjs';

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: tmp,
  OMP_PULSE_TEST_SESSIONS: sessions, OMP_PULSE_TEST_STATE_DIR: stateDir, PI_CODING_AGENT_DIR: agent } = process.env;
assert(tmp && agent === join(tmp, 'agent') && sessions === join(tmp,'data','omp','sessions') && stateDir === join(tmp,'state') && token
  && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && !base.endsWith(':7682'), 'use e2e/run.sh with the scripted model');
async function api(route, body) {
  const response = await fetch(`${base}/api/${route}`, {
    headers: { Authorization:`Bearer ${token}`, 'Content-Type':'application/json' },
    ...(body ? {method:'POST', body:JSON.stringify(body)} : {}),
  });
  assert(response.ok, `HTTP ${response.status}`);
  return response.json();
}
const desktop = await startDesktopOmp({ tmp, stateDir, sessionDir:join(sessions,'-terminal'), model:SCRIPTED_MODEL });
try {
  const path = desktop.sessionPath;
  await desktop.type('Reply with exactly: ReadThis');
  await until('first reply', () => desktop.ends() >= 1, {timeout:60000});
  const last = await until('terminal writer', async () => {
    const history = await api(`history?session=${encodeURIComponent(path)}`);
    return history.sessionState?.owner?.kind === 'bridge' && history.entries.findLast(entry => entry.message?.role === 'assistant');
  });
  assert.match(last.replyRevision, /^[0-9a-f]{16}$/);
  const send = async (label) => {
    const request = { sessionPath:path+'#unchanged', commandId:`after1-${last.replyRevision}-${crypto.randomUUID()}`,text:`Reply with exactly: ${label}` };
    await api('prompt',request);
    const r = await until(label, async () => {
      const {receipt} = await api(`receipts/${request.commandId}?session=${encodeURIComponent(path)}`);
      return ['forwarded','failed','completed'].includes(receipt.state) && receipt;
    });
    console.log(label, r.state, r.code);
    return r;
  };
  assert.equal((await send('DoThis')).state, 'forwarded');
  await until('terminal answer', () => desktop.ends() >= 2);
  assert.equal((await send('TooLate')).code, 'chat_changed');
  const rows = readSessionEntries(path).map(r => r.message).filter(m => m?.role === 'user');
  assert.equal(rows.length, 2);
  assert.match(JSON.stringify(rows[1]), /DoThis/);
  assert.doesNotMatch(JSON.stringify(rows), /TooLate/);
} finally { desktop.stop(); }
