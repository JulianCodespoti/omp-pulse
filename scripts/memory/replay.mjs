#!/usr/bin/env node
// One arm per fresh daemon. This is opt-in tooling, not an unattended job.
// Use a disposable sandbox with a reviewed task snapshot and a spend-limited
// gateway; an isolated omp profile by itself is NOT an OS sandbox.
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SCRIPTED_MODEL } from '../../e2e/lib/scripted-model.mjs';
import { until } from '../../e2e/lib/wait.mjs';
import { digest } from './trials.mjs';

function check(value, message) { if (!value) throw new Error(message); }
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const exclusive = { mode: 0o600, flag: 'wx' };

/** Hash the bytes, names and executable bits, not mtimes or absolute paths.
 * A Git directory would expose later solutions via history, even detached. */
export function snapshot(path) {
  const hash = createHash('sha256');
  function visit(dir) {
    for (const name of readdirSync(dir).sort()) {
      check(!['.git', '.env', '.npmrc', '.ssh'].includes(name.toLowerCase()), 'Supply an exported, sanitised snapshot, not a working checkout.');
      const file = join(dir, name);
      const info = lstatSync(file);
      check(info.isDirectory() || info.isFile(), 'No symbolic links or devices in a trial.');
      hash.update(JSON.stringify([relative(path, file), info.isDirectory(), info.mode & 0o111]));
      if (info.isDirectory()) visit(file);
      else hash.update(createHash('sha256').update(readFileSync(file)).digest());
    }
  }
  visit(path);
  return hash.digest('hex');
}

function configure(job, tmp, agent, gateway) {
  if (gateway === '--fixture') {
    check(existsSync(join(tmp, 'scripted-model.log')) && job.model === SCRIPTED_MODEL.id, 'Fixture requires --scripted-model.');
    return SCRIPTED_MODEL;
  }
  check(process.env.PULSE_TRIAL_APPROVED === digest(job), 'Approve this exact arm and its costs before starting.');
  check(/^http:\/\/127\.0\.0\.1:[1-9]\d{3,4}\/v1$/.test(gateway) && ![7681,7682].includes(Number(new URL(gateway).port)),
    'Use an explicitly budgeted local trial gateway. No keys or real profiles.');
  const model = { provider: 'pulseexperiment', id: job.model };
  const spec = `${model.provider}/${model.id}`;
  const config = join(agent, 'config.yml');
  const models = { providers: { [model.provider]: { baseUrl: gateway, api: 'openai-completions', auth: 'none',
    models: [{ id: model.id, name: model.id, reasoning: true, contextWindow: 200_000, maxTokens: 32_000 }] } } };
  writeFileSync(join(agent, 'models.yml'), JSON.stringify(models), exclusive);
  writeFileSync(config, JSON.stringify({ ...read(config), modelRoles: { default: spec, smol: spec, slow: spec } }));
  return model;
}

async function replay(job, initial, out, gateway) {
  const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: tmp,
    OMP_PULSE_TEST_STATE_DIR: state, OMP_PULSE_TEST_SESSIONS: sessions, PI_CODING_AGENT_DIR: agent } = process.env;
  check(tmp && agent && token && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && ![7681,7682].includes(Number(new URL(base).port)) &&
    realpathSync(agent) === realpathSync(join(tmp, 'agent')) && realpathSync(state) === realpathSync(join(tmp, 'state')) &&
    realpathSync(sessions) === realpathSync(join(tmp, 'data', 'omp', 'sessions')) &&
    read(join(state, 'daemon.json')).port === Number(new URL(base).port), 'Use e2e/with-test-daemon.sh --isolated-agent.');
  check(!existsSync(out) && job.tools === 'omp-default' && ['use', 'off', 'capture'].includes(job.mode), 'Choose a new output directory and the default tools.');
  const version = execFileSync('omp', ['--version'], { encoding: 'utf8' }).trim();
  check(job.omp === version, 'Wrong omp build.');
  const cwd = join(tmp, 'workspace');
  check(snapshot(initial) === job.snapshot, 'Initial snapshot mismatch.');
  cpSync(initial, cwd, { recursive: true, errorOnExist: true, force: false });
  check(snapshot(cwd) === job.snapshot, 'Copied snapshot mismatch.');
  const api = async (path, body) => {
    const response = await fetch(`${base}/api/${path}`, { redirect: 'error', signal: AbortSignal.timeout(60_000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
    const result = await response.json();
    check(response.ok && result.ok !== false, `Trial API failed: ${path.split('?')[0]}`);
    return result;
  };
  const before = await api('director/library');
  check(before.setting.revision === 0 && before.changes === 0 && (await api('sessions')).sessions.length === 0, 'Each arm needs a fresh daemon.');
  const model = configure(job, tmp, agent, gateway);
  await api('director/library', { action: 'mode', revision: 0, mode: job.mode });
  if (job.mode === 'use') {
    for (const {title, text} of job.lessons) await api('director/library', { action: 'save', title, text });
  } else check(job.lessons.length === 0, 'Contaminated control.');
  const commandId = randomUUID();
  const { sessionPath } = await api('new', { cwd, start: { model, thinkingLevel: job.reasoning } });
  const started = Date.now();
  await api('prompt', { sessionPath, text: job.prompt, commandId });
  await until('trial completion', async () => {
    const { receipt } = await api(`receipts/${commandId}?session=${encodeURIComponent(sessionPath)}`);
    check(receipt?.state !== 'failed', 'Turn failed; do not discard this pair.');
    return receipt?.state === 'completed';
  }, { every: 200, timeout: 30 * 60_000 });
  const ms = Date.now() - started;
  const { data } = await api('rpc', { sessionPath, command: 'get_state', params: {} });
  check(data?.model?.id === model.id && data.model.provider === model.provider && (data.configuredThinkingLevel ?? data.thinkingLevel) === job.reasoning, 'The agent ran different model settings.');
  const messages = readFileSync(sessionPath, 'utf8').trim().split('\n').map(line => JSON.parse(line).message).filter(m => m?.role === 'assistant');
  check(messages.length && messages.every(m => m.model === model.id && m.usage && Number.isFinite(m.usage.input) && Number.isFinite(m.usage.output)), 'Missing usage or provider fallback.');
  const input = messages.reduce((n, { usage: u }) => n + u.input + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0), 0);
  const output = messages.reduce((n, m) => n + m.usage.output, 0);
  const { usage } = await api('director/library');
  const metrics = { arm: job.arm, hash: digest(job), model: model.id, reasoning: job.reasoning, tools: job.tools, omp: version,
    input, output, ms, retrievedBytes: usage.returnedBytes, lookups: usage.searches + usage.reads + usage.historySearches };
  const answer = messages.at(-1).content.filter(c => c.type === 'text').map(c => c.text).join('\n');
  mkdirSync(out, { mode: 0o700 });
  // No transcripts, private reasoning, credentials or tool output go to the judge.
  writeFileSync(join(out, 'answer.txt'), answer, exclusive);
  writeFileSync(join(out, 'metrics.json'), JSON.stringify(metrics, null, 2), exclusive);
  cpSync(cwd, join(out, 'workspace'), { recursive: true, dereference: false });
  console.log('Arm complete. Inspect the workspace in the sandbox and grade without the key.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , action, path, initial, out, gateway] = process.argv;
  if (action === 'snapshot') console.log(snapshot(path));
  else if (action === 'inspect') {
    const job = read(path);
    console.log(JSON.stringify({ model: job.model, reasoning: job.reasoning, mode: job.mode, hash: digest(job) }));
  } else if (action === 'run') await replay(read(path), initial, out, gateway);
  else throw new Error('Usage: replay.mjs snapshot DIR | inspect ARM | run ARM SNAPSHOT OUT --fixture|GATEWAY');
}
