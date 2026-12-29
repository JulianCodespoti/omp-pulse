#!/usr/bin/env node
// Exercise the real boundary: omp's Bash tool launches a second top-level
// omp, in the same directory and mode as a directly launched conversation.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { until } from '../lib/wait.mjs';

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_BIN: pulse,
  OMP_PULSE_TEST_SESSIONS: root, OMP_PULSE_TEST_TMP: tmp, PI_CODING_AGENT_DIR: agent,
  OMP_BIN: omp = 'omp' } = process.env;
assert(base && token && pulse && tmp && root && agent, 'run through e2e/run.sh');
assert.equal(agent, join(tmp, 'agent'));
assert.equal(root, join(tmp, 'data', 'omp', 'sessions'));
const model = JSON.parse(readFileSync(join(agent, 'config.yml'))).modelRoles.default;
assert.equal(model, 'pulsefixture/scripted');
// Run the same assertions against an explicitly supplied native build, with
// extensions disabled on both sides of the tool boundary.
const native = process.env.OMP_PULSE_TEST_NATIVE_ORIGIN === '1';
const flags = native ? ['--no-extensions'] : [];
const folder = join(root, 'project');
mkdirSync(folder);
const env = { ...process.env, OMP_PULSE_CHILD: '1', FIXTURE_OMP: omp, FIXTURE_MODEL: model };
for (const key of ['PI_SESSION_ID', 'PI_SESSION_FILE', 'PI_TOOL_CALL_ID']) delete env[key];
execFileSync(pulse, ['desktop-control', 'install'], { env, cwd: tmp });
writeFileSync(join(tmp, 'helper.sh'), `set -eu
"$FIXTURE_OMP" ${flags.join(' ')} --session-dir "$OMP_PULSE_TEST_SESSIONS/project" --no-lsp --no-skills --no-rules --model "$FIXTURE_MODEL" -p nestedquartz </dev/null
`);
const run = prompt => execFileSync(omp, [...flags, '--session-dir', folder, '--no-lsp', '--no-skills',
  '--no-rules', '--model', model, '-p', prompt], { env, cwd: tmp, timeout: 60000 });
run('Use the bash tool to run `bash helper.sh`');
run('directquartz');
const sessions = readdirSync(folder).filter(name => name.endsWith('.jsonl')).map(name => {
  const path = join(folder, name);
  const entries = readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const header = entries.find(entry => entry.type === 'session');
  const custom = entries.find(entry => entry.customType === 'omp-pulse-helper');
  if (native || header.toolOrigin) assert.equal(custom, undefined);
  return { path, id: header.id, marker: header.toolOrigin ?? custom?.data,
    call: entries.flatMap(entry => entry.message?.content ?? []).find(part => part.type === 'toolCall')?.id };
});
assert.equal(sessions.length, 3);
const parent = sessions.find(row => row.call);
const [child, ...others] = sessions.filter(row => row.marker);
assert.equal(others.length, 0);
assert(parent && child, 'the nested print session must record its origin');
assert.deepEqual(child.marker, { sessionId: child.id, parentId: parent.id, toolCallId: parent.call });
const get = async route => {
  const res = await fetch(`${base}/api/${route}`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200, route);
  return res.json();
};
const listing = async () => (await get('sessions')).sessions.map(s => s.path).sort();
await until('direct chat and parent', async () => (await listing()).length >= 2);
assert.deepEqual(await listing(), sessions.filter(s => s !== child).map(s => s.path).sort());
assert.equal((await get('search?q=nestedquartz')).hits.length, 0);
assert.equal((await get('search?q=directquartz')).hits.length, 1);
const brief = async () => (await get('director/brief')).text;
const before = await brief();
assert(before.includes(parent.id.slice(-8)));
assert(!before.includes(child.id.slice(-8)));
assert.doesNotMatch(before, /nestedquartz/);
assert.doesNotMatch((await get('director/find?q=quartz')).text, /nestedquartz/);
assert.match(JSON.stringify(await get(`history?session=${encodeURIComponent(child.path)}`)), /nestedquartz/);
writeFileSync(join(root, '.pulse-origins.json'), JSON.stringify({ visible: [child.id] }));
await until('promotion without touching the transcript', async () => (await listing()).includes(child.path));
assert.match((await get('director/find?q=quartz')).text, /nestedquartz/);
assert((await brief()).includes(child.id.slice(-8)));
console.log('ok nested omp hidden from chats, search and Director; direct history and promotion work');
