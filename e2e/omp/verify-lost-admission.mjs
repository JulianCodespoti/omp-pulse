#!/usr/bin/env node
// Hold a receipt read on disk so a disconnect falls between the prompt
// reaching the daemon and the daemon committing it. No delay by the clock.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { at, Daemon, headers, stopAll, until } from '../lib/alerts.mjs';
import { readSessionEntries } from '../lib/session-file.mjs';

const { OMP_PULSE_TEST_TMP: tmp, PI_CODING_AGENT_DIR: agent } = process.env;
assert(tmp && agent === join(tmp, 'agent') && JSON.parse(readFileSync(join(agent, 'config.yml'), 'utf8')).modelRoles.default === 'pulsefixture/scripted',
  'use e2e/run.sh with the local scripted model');
const daemon = new Daemon();
async function api(route, body, signal) {
  const response = await fetch(`${daemon.base}/api/${route}`, {
    headers: { ...headers, 'Content-Type': 'application/json', Connection: 'close' }, signal,
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  });
  assert.equal(response.status, 200, route);
  return response.json();
}
let gate;
try {
  await daemon.start();
  assert.notEqual(daemon.port, 7682);
  const { sessionPath } = await api('new', { cwd: at('sessions') });
  assert(!existsSync(sessionPath));
  const command = { commandId: randomUUID(), sessionPath, text: 'Reply with exactly: FENNEL' };
  // Read another, old receipt. A pipe stands in for the slow file. Opening
  // the writer succeeds only once the daemon has the ledger lock and is reading.
  const old = randomUUID();
  const fifo = at('state', 'command-receipts', `${createHash('sha256').update(old).digest('base64url')}.json`);
  execFileSync('mkfifo', [fifo]);
  const lookup = api(`receipts/${old}?written=true`);
  gate = await until('an archive read', () => {
    try { return openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK); }
    catch (error) { if (error.code !== 'ENXIO') throw error; }
  });
  const abort = new AbortController();
  const first = api('prompt', command, abort.signal).catch(error => error.name);
  // Only the prompt handler has touched this new name. A complete header
  // proves the daemon has received the entire request, not just the headers.
  await until('the new chat on disk', () => existsSync(sessionPath) && readFileSync(sessionPath, 'utf8').endsWith('\n'));
  abort.abort();
  assert.equal(await first, 'AbortError');
  await api('swap'); // one round trip over the replacement connection, GET only
  writeSync(gate, JSON.stringify({ receipt: { commandId: old, sessionPath, state: 'completed', createdAt: 1, updatedAt: 2 }, fingerprint: 'fixture' }));
  closeSync(gate);
  gate = undefined;
  assert.equal((await lookup).receipt.commandId, old);
  // Do not race the retry with the original admission. Wait for the receipt.
  await until('the original command committed', () => {
    const file = at('state', 'commands.json');
    return existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).receipts[command.commandId];
  });
  const replay = (await api('prompt', command)).receipt;
  const check = async () => (await api(`receipts/${command.commandId}?session=${encodeURIComponent(sessionPath)}`)).receipt;
  await until('the answer', async () => (await check()).state === 'completed', 20_000).catch(() => {});
  const final = await check();
  const roles = readSessionEntries(sessionPath).filter(r => r.type === 'message').map(r => r.message.role);
  console.log({ replay: replay.state, final: final.state, roles });
  assert.equal(final.state, 'completed', 'a persisted send must still reach the writer');
  assert.deepEqual(roles, ['user', 'assistant']);
} finally {
  if (gate !== undefined) closeSync(gate);
  stopAll();
}
