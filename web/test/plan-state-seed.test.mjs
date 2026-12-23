import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

// The real controller's page adoption: plan mode is known off only once the
// branch was read back to the file's first line; until then it is unknown.
const code = await bundleDomFixture(`
import { OmpSessionController } from ${JSON.stringify(resolve(root, 'web/src/runtime/omp-session-controller.ts'))};
import { createOmpStore } from ${JSON.stringify(resolve(root, 'web/src/runtime/omp-store.ts'))};
window.fixture = () => {
  const store = createOmpStore();
  return { store, controller: new OmpSessionController(store, 'synthetic-plan') };
};
`);
const planEntry = { type: 'mode_change', id: 'm1', mode: 'plan', timestamp: '2026-10-15T10:00:00.000Z', data: { planFilePath: '/p/plan.md' } };

function open(t) {
  const dom = createDomFixture(code);
  t.after(() => { assert.deepEqual(dom.blocked, []); dom.close(); });
  return dom.window.fixture();
}

test('a tail that stops short of the start leaves plan mode unknown', (t) => {
  const { store, controller } = open(t);
  controller.pages.takeTail({ entries: [], nextBefore: 4096, endOffset: 8192 });
  assert.equal(store.getState().planMode, null);
});

test('a tail that reaches the start with no mode_change is known off', (t) => {
  const { store, controller } = open(t);
  controller.pages.takeTail({ entries: [], nextBefore: null, endOffset: 10 });
  assert.equal(JSON.stringify(store.getState().planMode), '{"enabled":false}');
});

test('an older page reaching the start settles unknown to off, and a found entry wins', (t) => {
  const { store, controller } = open(t);
  controller.pages.takeTail({ entries: [], nextBefore: 4096, endOffset: 8192 });
  controller.owner.adoptPlanEntries([], true, false);
  assert.equal(store.getState().planMode, null);
  controller.owner.adoptPlanEntries([], true, true);
  assert.equal(JSON.stringify(store.getState().planMode), '{"enabled":false}');

  const second = open(t);
  second.controller.pages.takeTail({ entries: [], nextBefore: 4096, endOffset: 8192 });
  second.controller.owner.adoptPlanEntries([planEntry], true, true);
  assert.equal(second.store.getState().planMode.enabled, true);
});

test('a live append never resets a known state', (t) => {
  const { store, controller } = open(t);
  controller.pages.takeTail({ entries: [], nextBefore: null, endOffset: 10 });
  controller.owner.adoptPlanEntries([]);
  assert.equal(JSON.stringify(store.getState().planMode), '{"enabled":false}');
  // A later tail reseed that skips a gap makes it unknown again.
  controller.pages.takeTail({ entries: [], nextBefore: 4096, endOffset: 9000 });
  assert.equal(store.getState().planMode, null);
});

test('the live agent settles an unknown plan mode and never overrides a known one', async (t) => {
  const { store, controller } = open(t);
  const path = '/s.jsonl';
  store.getState().beginSession(path);
  controller.chat.path = path;
  let state = { planModeEnabled: true, loop: { state: 'running' } };
  controller.owner.peekSessionState = async () => state;
  assert.equal(store.getState().planMode, null);
  await controller.owner.seedQueuedMessages(controller.chat.generation, path);
  assert.equal(store.getState().planMode.enabled, true);
  assert.equal(store.getState().loop.state, 'running');
  state = { planModeEnabled: false, loop: null };
  await controller.owner.seedQueuedMessages(controller.chat.generation, path);
  assert.equal(store.getState().planMode.enabled, true, 'its entry or reply is newer evidence');
  assert.equal(store.getState().loop, null);
});

test('a loop never outlives the worker that ran it', async (t) => {
  const { store, controller } = open(t);
  const path = '/s.jsonl';
  store.getState().beginSession(path);
  controller.chat.path = path;
  const loop = { state: 'running' };
  store.setState({ loop });
  // The passive answer once no worker is live: the file says nothing of loops.
  controller.owner.peekSessionState = async () => ({ source: 'file', model: 'x' });
  await controller.owner.seedQueuedMessages(controller.chat.generation, path);
  assert.equal(store.getState().loop, null);
  // A desktop or older omp does not report loops at all.
  store.setState({ loop });
  controller.owner.peekSessionState = async () => ({ model: 'x' });
  await controller.owner.seedQueuedMessages(controller.chat.generation, path);
  assert.equal(store.getState().loop, loop);
});
