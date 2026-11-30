import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

// A turn that narrates every step left a sentence and a "Worked for 1s" line per step: twelve of them
// filled the screen. The older steps fold behind one line while the newest stay in view.
const require = createRequire(resolve(root, 'web/package.json'));
const code = await bundleDomFixture(`
import {createElement as h,act} from ${JSON.stringify(require.resolve('react'))};
import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
import {planStepFolds,FoldedSteps,FOLD_STEPS_AFTER,KEEP_STEPS} from ${JSON.stringify(resolve(root, 'web/src/app/chat/TranscriptRows.tsx'))};
window.fixture = {act,h,createRoot,planStepFolds,FoldedSteps,FOLD_STEPS_AFTER,KEEP_STEPS};
`);
const fixture = (t) => { const dom = createDomFixture(code); t.after(() => dom.close()); return dom.window.fixture; };

const message = (id, role, text = '') => ({ kind: 'message', message: { id, role, text, parts: text ? [{ kind: 'text', text }] : [] } });
const user = (id) => message(id, 'user', 'go');
const step = (n) => message(`a${n}`, 'assistant', `Step ${n}.`);
const run = (n) => ({ kind: 'run', key: `run:r${n}`, messages: [], continued: true, reply: '' });
const turn = (steps) => [user('u1'), ...Array.from({ length: steps }, (_, i) => [step(i + 1), run(i + 1)]).flat()];
const none = new Set();

test('a turn with few narrated steps folds nothing', t => {
  const { planStepFolds, FOLD_STEPS_AFTER } = fixture(t);
  const plan = planStepFolds(turn(FOLD_STEPS_AFTER), none);
  assert.equal(plan.starts.size, 0);
  assert.equal(plan.hidden.size, 0);
});

test('a long turn keeps its newest steps and folds the rest, steps and their runs together', t => {
  const { planStepFolds, KEEP_STEPS } = fixture(t);
  const timeline = turn(10);
  const plan = planStepFolds(timeline, none);
  assert.equal(plan.starts.size, 1);
  const [[start, fold]] = plan.starts;
  assert.equal(start, 1, 'the line is drawn where the first folded step was');
  assert.equal(fold.count, 10 - KEEP_STEPS);
  assert.equal(fold.open, false);
  const keptFrom = timeline.findIndex(item => item.kind === 'message' && item.message.id === `a${10 - KEEP_STEPS + 1}`);
  assert.deepEqual([...plan.hidden].sort((a, b) => a - b), Array.from({ length: keptFrom - 1 }, (_, i) => i + 1));
  assert.ok(!plan.hidden.has(timeline.length - 1) && !plan.hidden.has(0), 'the prompt and the newest step stay');
});

test('opening a fold shows every row and keeps the line; its key does not move as the turn grows', t => {
  const { planStepFolds } = fixture(t);
  const small = planStepFolds(turn(9), none);
  const key = [...small.starts.values()][0].key;
  const grown = planStepFolds(turn(14), none);
  assert.equal([...grown.starts.values()][0].key, key, 'the same fold, counting up');
  assert.ok([...grown.starts.values()][0].count > [...small.starts.values()][0].count);
  const opened = planStepFolds(turn(14), new Set([key]));
  assert.equal(opened.hidden.size, 0);
  assert.equal([...opened.starts.values()][0].open, true);
});

test('only steps fold: a marker ends the stretch, and each side needs two steps to be worth a line', t => {
  const { planStepFolds } = fixture(t);
  const timeline = turn(12);
  timeline.splice(9, 0, { kind: 'marker', key: 'marker:compact', label: 'Compacted', at: 0, tone: 'muted' });
  const plan = planStepFolds(timeline, none);
  assert.ok(!plan.hidden.has(9), 'the marker stays in the flow');
  assert.equal(plan.starts.size, 2, 'one line either side of it');
  assert.ok([...plan.starts.values()].every(fold => fold.count >= 2));
});

test('turns are counted on their own: a short turn after a long one is untouched', t => {
  const { planStepFolds } = fixture(t);
  const timeline = [...turn(10), user('u2'), step(1), run(1), step(2)];
  const plan = planStepFolds(timeline, none);
  assert.ok([...plan.hidden].every(index => index < 22), 'nothing of the second turn is hidden');
});

test('the line says how many steps it holds and opens on a tap', async t => {
  const dom = createDomFixture(code); t.after(() => dom.close());
  const f = dom.window.fixture;
  const taps = [];
  let r;
  await f.act(async () => { r = f.createRoot(dom.window.document.getElementById('root')); r.render(f.h(f.FoldedSteps, { fold: { key: 'fold:a1', count: 9, open: false }, onToggle: key => taps.push(key) })); });
  const button = dom.window.document.querySelector('[data-testid="folded-steps"]');
  assert.equal(button.textContent, '9 earlier steps');
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  await f.act(async () => { button.click(); });
  assert.deepEqual(taps, ['fold:a1']);
  await f.act(async () => { r.render(f.h(f.FoldedSteps, { fold: { key: 'fold:a1', count: 9, open: true }, onToggle: () => {} })); });
  assert.equal(button.textContent, 'Hide earlier steps');
  await f.act(async () => r.unmount());
});
