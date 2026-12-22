import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
const code = await bundleDomFixture(`
import { createElement as h, act } from ${JSON.stringify(require.resolve('react'))};
import { createRoot } from ${JSON.stringify(require.resolve('react-dom/client'))};
import { MadeFiles } from ${JSON.stringify(resolve(root, 'web/src/app/chat/MadeFiles.tsx'))};
import { forgetMadeFiles } from ${JSON.stringify(resolve(root, 'web/src/app/chat/made-files-known.ts'))};
const mounted = createRoot(document.getElementById('root')), none = [], onOpen = () => {};
window.fixture = {
  act, forgetMadeFiles,
  show: (reply) => act(async () => mounted.render(h(MadeFiles, { session: '/home/me/.omp/chat.jsonl', reply, writes: none, startedAt: 1000, onOpen }))),
  unmount: () => act(async () => mounted.unmount()),
};
`);

/** A phone with what it kept from last time, and a computer that answers when told to. */
function phone(t, kept = {}) {
  const dom = createDomFixture(code), w = dom.window, asked = [];
  for (const [key, value] of Object.entries(kept)) w.localStorage.setItem(key, value);
  w.fetch = (url, options) => new Promise((answer) => {
    const { paths } = JSON.parse(options.body);
    asked.push(paths);
    f.answer = () => w.fixture.act(async () => {
      answer(new Response(JSON.stringify({ files: paths.map((path) => ({ path, size: 2048, mtime: 9_000_000 })) }), { headers: { 'content-type': 'application/json' } }));
      await new Promise((done) => setTimeout(done, 20));
    });
  });
  const f = {
    w, asked,
    show: async (reply) => { await w.fixture.show(reply); await w.fixture.act(async () => { await new Promise((done) => setTimeout(done, 5)) }) },
    names: () => [...w.document.querySelectorAll('[data-testid="made-file"]')].map((row) => row.getAttribute('aria-label')),
  };
  t.after(async () => { await w.fixture.unmount(); dom.close() });
  return f;
}
const reply = { id: 'live-1', role: 'assistant', text: 'The chart is in `out/chart.png`.', parts: [] };

test('a reply keeps its list while the computer saves it', async (t) => {
  const f = phone(t);
  await f.show(reply);
  assert.deepEqual(f.names(), [], 'nothing is claimed before the computer has said so');
  await f.answer();
  assert.deepEqual(f.names(), ['Open chart.png']);
  let gone = 0;
  const watch = new f.w.MutationObserver(() => { if (!f.names().length) gone += 1 });
  watch.observe(f.w.document.body, { childList: true, subtree: true });
  await f.show({ ...reply, id: 'e9', slotKey: 'live-1' });
  assert.deepEqual([f.names(), gone, f.asked.length], [['Open chart.png'], 0, 1]);
});

test('the next time the list is there from the start, and is asked for once more', async (t) => {
  const first = phone(t);
  await first.show(reply);
  await first.answer();
  await first.show({ ...reply, id: 'e9', slotKey: 'live-1' });
  const kept = Object.fromEntries(Object.entries(first.w.localStorage));

  const later = phone(t, kept);
  await later.show({ ...reply, id: 'e9' });
  assert.deepEqual([later.names(), later.asked.length], [['Open chart.png'], 1]);
  await later.answer();
  assert.deepEqual(later.names(), ['Open chart.png']);

  later.w.fixture.forgetMadeFiles();
  assert.doesNotMatch(JSON.stringify(Object.entries(later.w.localStorage)), /chart|chat\.jsonl/, 'unpairing leaves no name behind');
});
