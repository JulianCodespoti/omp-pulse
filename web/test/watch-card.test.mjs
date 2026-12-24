import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
const src = (path) => JSON.stringify(resolve(root, 'web/src', path));

const code = await bundleDomFixture(`
import { createElement as h, act } from ${JSON.stringify(require.resolve('react'))};
import { createRoot } from ${JSON.stringify(require.resolve('react-dom/client'))};
import { WatchCard } from ${src('app/chat/WatchCard.tsx')};
import { watchChat, watchedChat } from ${src('app/chat/watched-chat.ts')};
import { createOmpStore } from ${src('runtime/omp-store.ts')};
const kept = new Map();
const store = createOmpStore();
const controller = { getStore: () => store, keepRow: (path, onGone) => { kept.set(path, onGone); return () => kept.delete(path); } };
const opened = [];
let mounted;
window.fixture = {
  kept, opened, watchChat, watched: () => watchedChat()?.path ?? null,
  rows: (rows) => act(async () => { store.getState().setSessions(rows); }),
  show: (currentPath) => act(async () => {
    mounted ??= createRoot(document.getElementById('root'));
    mounted.render(h(WatchCard, { controller, currentPath, onOpen: (path) => opened.push(path), aboveTabs: true }));
  }),
  act, unmount: () => act(async () => mounted.unmount()),
};
`);

const row = (path, more = {}) => ({ path, title: `Chat ${path}`, cwd: '/p', activeAt: Date.now(), ...more });

test('a watched chat follows its agent from working to a question to done', async (t) => {
  const dom = createDomFixture(code);
  const { window: w } = dom;
  const f = w.fixture;
  t.after(async () => { await f.unmount(); dom.close(); });
  const card = () => w.document.querySelector('[data-testid="watch-card"]');
  const status = () => w.document.querySelector('[data-testid="watch-status"]').textContent;

  f.watchChat('/a');
  await f.rows([row('/a', { status: 'streaming', now: { state: 'tool', tool: 'Bash', label: 'cargo test', since: Date.now(), turnStartedAt: Date.now() - 65_000, tools: 3 }, snippet: { role: 'assistant', text: 'Building **the** report' } }), row('/b')]);
  await f.show('/b');
  assert.equal(card().dataset.tone, 'running');
  assert.match(status(), /^Running a command · 1:0\d$/);
  assert.equal(w.document.querySelector('[data-testid="watch-words"]').textContent, 'Building the report');

  await f.rows([row('/a', { status: 'waiting', pendingAsk: { question: 'Ship it?' } }), row('/b')]);
  assert.equal(card().dataset.tone, 'warning');
  assert.equal(status(), 'Ship it?');

  await f.rows([row('/a', { status: 'idle', lastTurnOutcome: 'completed' }), row('/b')]);
  assert.equal(card().dataset.tone, 'success');
  assert.equal(status(), 'Done');

  await f.rows([row('/a', { status: 'idle', lastTurnOutcome: 'failed' }), row('/b')]);
  assert.equal(status(), 'Stopped early');

  await f.act(async () => w.document.querySelector('[data-testid="watch-open"]').click());
  assert.deepEqual([...f.opened], ['/a']);
  // Its own chat is on screen now; the card would only cover it.
  await f.show('/a');
  assert.equal(card() === null, true);
});

test('a chat that drops off the list is held there while it is watched, and one that is gone stops being watched', async (t) => {
  const dom = createDomFixture(code);
  const { window: w } = dom;
  const f = w.fixture;
  t.after(async () => { await f.unmount(); dom.close(); });
  const status = () => w.document.querySelector('[data-testid="watch-status"]')?.textContent;
  f.watchChat('/old');
  await f.rows([row('/old', { status: 'idle' }), row('/b')]);
  await f.show('/b');
  assert.deepEqual([...f.kept.keys()], ['/old']);
  // Off the first page, until the listing that names it arrives.
  await f.rows([row('/b')]);
  assert.equal(status(), 'Done');

  f.watchChat('/deleted');
  await f.show('/b');
  assert.deepEqual([...f.kept.keys()], ['/deleted']);
  await f.act(async () => f.kept.get('/deleted')());
  assert.equal(f.watched(), null);
  assert.equal(status(), undefined);
  assert.equal(f.kept.size, 0);
});
