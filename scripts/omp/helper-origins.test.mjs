import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recover } from './helper-origins.mjs';

test('backfill requires a recorded spawn, not a command mention or a reused PID', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pulse-origins-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const logs = join(root, 'logs');
  const project = join(root, 'project');
  await mkdir(logs);
  await mkdir(project);
  const at = seconds => new Date(1700000000000 + seconds * 1000).toISOString();
  const write = (file, ...rows) => writeFile(file, rows.map(row => JSON.stringify(row) + '\n').join('') + '{');
  const header = (id, start) => ({ type: 'session', timestamp: at(start), id });
  const prompt = 'Same first message in an agent and a real chat';
  const user = { type: 'message', message: { role: 'user', content: [{ type: 'text', text: prompt }] } };
  const history = [{ kind: 'Spawn', pid: 1, argv: [] }, { kind: 'CmdExpanded', pid: 2 },
    { kind: 'Spawn', pid: 3, argv: ['omp', '-p', prompt] }];
  const parent = join(project, 'parent.jsonl');
  await write(parent, header('parent', 0),
    { type: 'message', timestamp: at(10), message: { role: 'assistant',
      content: [{ type: 'toolCall', name: 'bash', id: 'call' }] } },
    { type: 'message', timestamp: at(15), message: { role: 'toolResult', toolCallId: 'call', toolName: 'bash', details: { trace: { history } } } });
  const log = (pid, sessionId, seconds) => ({ pid, sessionId, message: 'Agent start prepared', timestamp: at(seconds) });
  await write(join(logs, 'omp.2026-01-01.1.log'), log(1, 'child', 12), log(1, 'unrelated', 100));
  await write(join(logs, 'omp.2026-01-01.2.log'), log(2, 'expanded', 12));
  for (const id of ['child', 'expanded', 'unrelated']) await write(join(project, `${id}.jsonl`), header(id, 11));
  await write(join(project, 'argv.jsonl'), header('argv', 11), user);
  await write(join(project, 'real.jsonl'), header('real', 16), user);
  const expected = sessionId => ({ sessionId, parentId: 'parent', toolCallId: 'call', via: sessionId === 'argv' ? 'argv' : 'pid' });
  assert.deepEqual((await recover(root, logs)).helpers, [expected('argv'), expected('child')]);
  await write(join(project, 'real.jsonl'), header('real', 11), user);
  assert.deepEqual((await recover(root, logs)).helpers, [expected('child')]);
});
