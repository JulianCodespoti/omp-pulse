import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const from = (path) => JSON.stringify(resolve(root, 'web/src', path));
const code = await bundleDomFixture(`
import { act, createElement as h, Fragment } from 'react';
import { createRoot } from 'react-dom/client';
import { LoopChip } from ${from('app/chat/LoopChip.tsx')};
import { LoopSheet } from ${from('app/chat/LoopSheet.tsx')};
import { createOmpStore } from ${from('runtime/omp-store.ts')};
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.fixture = { act, mount() {
  const store = createOmpStore(), calls = [];
  const root = createRoot(document.getElementById('root'));
  const run = (name) => async () => { calls.push(name); if (name === 'end') throw new Error('The agent is not running'); };
  root.render(h(Fragment, null,
    h(LoopChip, { store, onOpen: () => calls.push('open') }),
    h(LoopSheet, { open: true, onOpenChange() {}, store, onPause: run('pause'), onEnd: run('end') })));
  return { store, calls, unmount: () => root.unmount() };
} };
`);

test('a loop shows in the header, pauses and ends; a failure stays on screen', async (t) => {
  const dom = createDomFixture(code), w = dom.window, api = w.fixture;
  w.Element.prototype.getAnimations = () => [];
  let f;
  await api.act(async () => { f = api.mount(); });
  t.after(async () => {
    try { await api.act(async () => f.unmount()); assert.deepEqual(dom.blocked, []); } finally { dom.close(); }
  });
  const el = (id) => w.document.querySelector(`[data-testid="${id}"]`);
  const click = (id) => api.act(async () => { el(id).click(); });
  assert.equal(el('loop-chip'), null);
  await api.act(async () => f.store.setState({ loop: {
    state: 'running', limit: { kind: 'iterations', initial: 5, remaining: 3 }, condition: { command: 'npm test', until: true },
  } }));
  assert.match(el('loop-chip').textContent, /Loop.*Repeating · 3 of 5 left/);
  assert.match(el('loop-sheet').textContent, /Repeats until npm test succeeds/);
  await click('loop-chip');
  await click('loop-pause');
  await click('loop-end');
  assert.deepEqual([...f.calls], ['open', 'pause', 'end']);
  assert.match(el('loop-sheet').textContent, /not running/i);
  await api.act(async () => f.store.setState({ loop: { state: 'paused' } }));
  assert.equal(el('loop-pause'), null);
  assert.match(el('loop-sheet').textContent, /next message becomes the one that repeats/);
});
