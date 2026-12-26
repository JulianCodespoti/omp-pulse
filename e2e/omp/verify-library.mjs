#!/usr/bin/env node
// A real terminal owner and a real rpc-ui child, both answered locally. This
// verifies retrieval and authority, NOT whether a model's work improved.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startDesktopOmp } from '../lib/desktop-omp.mjs';
import { SCRIPTED_MODEL } from '../lib/scripted-model.mjs';
import { until } from '../lib/wait.mjs';

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: tmp,
  OMP_PULSE_TEST_STATE_DIR: stateDir, OMP_PULSE_TEST_SESSIONS: sessions } = process.env;
assert.ok(tmp && stateDir && sessions && token && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && !base.endsWith(':7682') &&
  existsSync(join(tmp, 'scripted-model.log')), 'Use the isolated scripted-model harness.');
const api = async (path, body) => {
  const response = await fetch(`${base}/api/${path}`, { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(60_000) });
  const data = await response.json();
  assert.ok(response.ok && data.ok !== false, data.error ?? `Failed: ${path}`);
  return data;
};
const library = body => api('director/library', body);
const fresh = async cwd => (await api('new', { cwd, start: { model: SCRIPTED_MODEL } })).sessionPath;
const records = path => readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
const result = entries => entries.filter(e => e.message?.role === 'toolResult').at(-1)?.message?.content?.map(c => c.text).join('') ?? '';
async function turn(sessionPath, action) {
  const before = existsSync(sessionPath) ? records(sessionPath).length : 0;
  const commandId = randomUUID();
  await api('prompt', { sessionPath, text: `Fixture notebook: ${action}`, commandId });
  await until('the fixture reply', async () => {
    const {receipt} = await api(`receipts/${commandId}?session=${encodeURIComponent(sessionPath)}`);
    assert.notEqual(receipt?.state, 'failed', receipt?.error);
    return receipt?.state === 'completed';
  }, { timeout: 60_000, every: 100 });
  return result(records(sessionPath).slice(before));
}
assert.equal((await library()).setting.mode, 'off');
await library({ action: 'mode', revision: 0, mode: 'use' });
const desk = await startDesktopOmp({ tmp, stateDir, sessionDir: join(sessions, '-bridge-desktop'), model: SCRIPTED_MODEL });
try {
  // No warm-up turn: a desktop session may not exist on disk until the first
  // answer. Knowledge must also work as that chat's first action.
  await until('desktop connected', async () => (await api('status')).desktopLink === 'attached');
  await desk.type('Fixture notebook: save');
  await until('desktop save', () => desk.ends() >= 1, { timeout: 30_000 });
  assert.equal((await library()).changes, 1, `desktop save failed: ${result(records(desk.sessionPath))}`);
  await until('desktop link', async () => (await api('sessions')).sessions.some(s => s.path === desk.sessionPath && s.bridge));
  await desk.type('Reply with exactly: blueberry');
  await until('a second example', () => desk.ends() >= 2, { timeout: 30_000 });
  const worker = await fresh(desk.cwd);
  const list = await turn(worker, 'search');
  assert.match(list, /Checks\/Synthetic/);
  assert.doesNotMatch(list, /before starting/);
  assert.match(await turn(worker, 'read'), /quartz fixture before starting/);
  assert.match(await turn(worker, 'source'), /Fixture notebook: save/);
  assert.match(await turn(worker, 'history'), /blueberry/);
  assert.match(await turn(worker, 'revise'), /revision.*2/);
  assert.match(await turn(worker, 'late'), /changed/);
  const other = join(tmp, 'other');
  mkdirSync(other);
  assert.match(await turn(await fresh(other), 'read'), /unavailable/);
  assert.equal((await library()).usage.reads, 2);
  await library({ action: 'harmful', id: 1, revision: 2 });
  assert.match(await turn(worker, 'read'), /withdrawn/);
  await library({ action: 'restore', id: 1, revision: 3, to: 1 });
  assert.match(await turn(worker, 'read'), /before starting/);
  await library({ action: 'mode', revision: 1, mode: 'off' });
  assert.match(await turn(worker, 'read'), /switched off/);
  console.log('Desktop → phone, search, evidence, revisions, isolation, withdrawal, restore and off passed.');
} finally {
  desk.stop();
}
