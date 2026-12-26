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
async function api(route, body, signal, expected = 200) {
  const response = await fetch(`${daemon.base}/api/${route}`, {
    headers: { ...headers, 'Content-Type': 'application/json', Connection: 'close' }, signal,
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  });
  assert.equal(response.status, expected, route);
  return response.json();
}
async function fresh(word) {
  const { sessionPath } = await api('new', { cwd: at('sessions') });
  assert(!existsSync(sessionPath));
  return { commandId: randomUUID(), sessionPath, text: `Reply with exactly: ${word}` };
}
const messages = c => readSessionEntries(c.sessionPath).filter(r => r.type === 'message').map(r => r.message);
const check = async c => (await api(`receipts/${c.commandId}?session=${encodeURIComponent(c.sessionPath)}`)).receipt;

async function cut(sends, update) {
  // Read another, old receipt. A pipe stands in for the slow file. Opening
  // the writer succeeds only once the daemon has the ledger lock and is reading.
  const old = randomUUID();
  const fifo = at('state', 'command-receipts', `${createHash('sha256').update(old).digest('base64url')}.json`);
  execFileSync('mkfifo', [fifo]);
  const lookup = api(`receipts/${old}?written=true`).then(r => r.receipt.commandId === old, () => false);
  const gate = await until('an archive read', () => {
    try { return openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK); }
    catch (error) { if (error.code !== 'ENXIO') throw error; }
  });
  try {
    for (const command of sends) {
      const { sessionPath } = command;
      const abort = new AbortController();
      const first = api('prompt', command, abort.signal).catch(error => error.name);
      // Only the prompt handler has touched this name. A complete header
      // proves it saw the body, not just the HTTP headers.
      await until('the new chat on disk', () => existsSync(sessionPath) && readFileSync(sessionPath, 'utf8').endsWith('\n'));
      abort.abort();
      assert.equal(await first, 'AbortError');
    }
    const before = (await api('swap')).daemonInstanceId; // new connection
    if (update) {
      await api('swap', {}, undefined, 202);
      // The old daemon can leave without ever committing the sends. Let
      // the disk answer once the update is waiting for them, or has left.
      await until('the update to begin', async () => {
        const current = await api('swap', null, AbortSignal.timeout(1500)).catch(() => null);
        return !current || current.daemonInstanceId !== before || current.swap.for === 'a message that is being sent';
      }, 15_000);
    }
    const receipt = { commandId: old, sessionPath: sends[0].sessionPath, state: 'completed', createdAt: 1, updatedAt: 2 };
    try { writeSync(gate, JSON.stringify({ receipt, fingerprint: 'fixture' })); }
    catch (error) { if (!update || error.code !== 'EPIPE') throw error; }
    return { before, lookup };
  } finally {
    closeSync(gate);
  }
}

try {
  await daemon.start();
  assert.notEqual(daemon.port, 7682);
  const command = await fresh('FENNEL');
  assert(await (await cut([command], false)).lookup);
  // Do not race the retry with the original admission. Wait for the receipt.
  await until('the original command committed', () => {
    const file = at('state', 'commands.json');
    return existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).receipts[command.commandId];
  });
  const replay = (await api('prompt', command)).receipt;
  await until('the answer', async () => (await check(command)).state === 'completed', 20_000).catch(() => {});
  const final = await check(command);
  const roles = messages(command).map(m => m.role);
  console.log({ replay: replay.state, final: final.state, roles });

  // Two phones on different chats. Both lose the connection, and an
  // update starts before the disk answers. No retry should be necessary.
  const pair = [await fresh('TANSY'), await fresh('YARROW')];
  assert.notEqual(pair[0].sessionPath, pair[1].sessionPath);
  const { before, lookup } = await cut(pair, true);
  await until('the new daemon', async () => {
    const next = (await api('swap').catch(() => ({}))).daemonInstanceId;
    return next && next !== before;
  }, 30_000);
  await lookup;
  const states = () => Promise.all(pair.map(c => check(c).then(r => r.state, () => 'missing')));
  await until('two answers', async () => (await states()).every(s => s === 'completed'), 20_000).catch(() => {});
  const received = await states(), counts = pair.map(c => messages(c).length);
  console.log({ received, counts });
  assert.equal(final.state, 'completed', 'a persisted send must still reach the writer');
  assert.deepEqual(roles, ['user', 'assistant']);
  assert.deepEqual(received, ['completed', 'completed']);
  for (const [i, sent] of pair.entries()) {
    assert.equal((await api('prompt', sent)).receipt.state, 'completed');
    await api('prompt', { ...sent, sessionPath: pair[1 - i].sessionPath }, undefined, 409);
    const saved = messages(sent);
    assert.deepEqual(saved.map(m => m.role), ['user', 'assistant']);
    assert(JSON.stringify(saved[0].content).includes(sent.text));
    assert(!JSON.stringify(saved).includes(pair[1 - i].text));
  }
} finally {
  stopAll();
}
