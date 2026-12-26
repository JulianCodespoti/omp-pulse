import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerLibrary } from '../pulse-library.ts';

function tools(dir) {
  const registered = new Map();
  const hooks = new Map();
  registerLibrary({
    typebox: { Type: new Proxy({}, { get: () => () => ({}) }) },
    registerTool(tool) { registered.set(tool.name, tool); },
    on(event, handler) { hooks.set(event, handler); },
  }, dir);
  return { registered, hooks };
}

test('off spends no schema tokens; capture only adds the writer; no mode adds prompt text', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pulse-library-'));
  t.after(() => rm(dir, { recursive: true }));
  assert.equal(tools(dir).registered.size, 0);
  await mkdir(join(dir, 'director'));
  const set = mode => writeFile(join(dir, 'director', 'knowledge-mode.json'), JSON.stringify({mode}));
  await set('capture');
  assert.deepEqual([...tools(dir).registered.keys()], ['pulse_learn']);
  await set('use');
  const {registered, hooks} = tools(dir);
  assert.deepEqual([...registered.keys()], ['pulse_lookup', 'pulse_learn']);
  assert.deepEqual([...hooks.keys()], ['tool_result']);
  const result = hooks.get('tool_result');
  assert.equal(result({toolName:'context_notes',details:{bytes:42}}), undefined);
  assert.match(result({toolName:'context_notes',details:{bytes:14000},content:[]}).content[0].text, /14000\/16384/);
  assert.equal(result({toolName:'read',details:{bytes:14000}}), undefined);
});
