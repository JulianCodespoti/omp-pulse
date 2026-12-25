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
import {FoldedSteps} from ${JSON.stringify(resolve(root, 'web/src/app/chat/TranscriptRows.tsx'))};
import {planStepFolds,tapFold,useStepFolds,FOLD_STEPS_AFTER,KEEP_STEPS} from ${JSON.stringify(resolve(root, 'web/src/app/chat/step-folds.ts'))};
window.fixture = {act,h,createRoot,planStepFolds,tapFold,useStepFolds,FoldedSteps,FOLD_STEPS_AFTER,KEEP_STEPS};
`);
const fixture = (t) => { const dom = createDomFixture(code); t.after(() => dom.close()); return dom.window.fixture; };

const message = (id, role, text = '') => ({ kind: 'message', message: { id, role, text, parts: text ? [{ kind: 'text', text }] : [] } });
const user = (id) => message(id, 'user', 'go');
const step = (n) => message(`a${n}`, 'assistant', `Step ${n}.`);
const run = (...calls) => ({ kind: 'run', key: `run:${calls[0]}`, messages: calls.map(id => ({ id, role: 'assistant', text: '', parts: [] })), continued: true, reply: '' });
/** Steps `from` to `to` as a page holds them: each a sentence and what was done for it. */
const steps = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => [step(from + i), run(`r${from + i}`)]).flat();
const turn = (count) => [user('u1'), ...steps(1, count)];
const marker = { kind: 'marker', key: 'marker:compact', label: 'Compacted', at: 0, tone: 'muted' };

/** The timeline as it is drawn: a line as how many steps are behind it, a sentence as its number. */
const drawn = (timeline, plan) => timeline.flatMap((item, i) => {
  const fold = plan.starts.get(i);
  const line = fold ? [fold.open ? 'open' : `(${fold.count})`] : [];
  return plan.hidden.has(i) ? line : [...line, ...(item.kind === 'message' ? [item.message.id] : [])];
}).join(' ');

test('a turn with few narrated steps folds nothing', t => {
  const { planStepFolds, FOLD_STEPS_AFTER } = fixture(t);
  const plan = planStepFolds(turn(FOLD_STEPS_AFTER));
  assert.equal(plan.starts.size, 0);
  assert.equal(plan.hidden.size, 0);
});

test('a long turn keeps its newest steps and folds the rest, steps and their runs together', t => {
  const { planStepFolds, KEEP_STEPS } = fixture(t);
  const timeline = turn(10);
  const plan = planStepFolds(timeline);
  assert.equal(plan.starts.size, 1);
  const [[start, fold]] = plan.starts;
  assert.equal(start, 1, 'the line is drawn where the first folded step was');
  assert.equal(fold.count, 10 - KEEP_STEPS);
  assert.equal(fold.open, false);
  const keptFrom = timeline.findIndex(item => item.kind === 'message' && item.message.id === `a${10 - KEEP_STEPS + 1}`);
  assert.deepEqual([...plan.hidden].sort((a, b) => a - b), Array.from({ length: keptFrom - 1 }, (_, i) => i + 1));
  assert.ok(!plan.hidden.has(timeline.length - 1) && !plan.hidden.has(0), 'the prompt and the newest step stay');
});

test('opening a fold shows every row and keeps the line, also as the turn grows', t => {
  const { planStepFolds, tapFold } = fixture(t);
  const small = planStepFolds(turn(9));
  const [{ key }] = small.starts.values();
  const grown = planStepFolds(turn(14), small.steps);
  assert.deepEqual({ ...[...grown.starts.values()][0] }, { key, count: 11, open: false }, 'the same line, counting up');
  const opened = planStepFolds(turn(14), tapFold(small.steps, key));
  assert.equal(opened.hidden.size, 0);
  assert.deepEqual({ ...[...opened.starts.values()][0] }, { key, count: 11, open: true });
});

test('only steps fold: a marker ends the stretch, and each side needs two steps to be worth a line', t => {
  const { planStepFolds } = fixture(t);
  const timeline = turn(12).toSpliced(9, 0, marker);
  const plan = planStepFolds(timeline);
  assert.ok(!plan.hidden.has(9), 'the marker stays in the flow');
  assert.equal(plan.starts.size, 2, 'one line either side of it');
  assert.ok([...plan.starts.values()].every(fold => fold.count >= 2));
});

test('an answer is never behind the line, and notes that come after it push nothing there', t => {
  const { planStepFolds } = fixture(t);
  const answer = (id) => { const item = message(id, 'assistant', 'All done.'); item.message.stopReason = 'stop'; return item; };
  const note = (id) => { const item = message(id, 'assistant', 'Needs you'); item.message.customType = 'plain-english'; return item; };
  const notes = [1, 2, 3, 4, 5].map(n => note(`n${n}`));
  const short = [...turn(4), ...notes];
  assert.equal(planStepFolds(short).starts.size, 0, 'five notes make no long turn of a short one');
  const timeline = [...turn(8), answer('first'), ...steps(9, 16), answer('last'), ...notes];
  assert.equal(drawn(timeline, planStepFolds(timeline)), 'u1 (8) first (6) a15 a16 last n1 n2 n3 n4 n5');
  const before = planStepFolds(timeline.slice(0, 20));
  assert.equal(drawn(timeline, planStepFolds(timeline, before.steps)), 'u1 (8) first (6) a15 a16 last n1 n2 n3 n4 n5');
});

test('turns are counted on their own: a short turn after a long one is untouched', t => {
  const { planStepFolds } = fixture(t);
  const timeline = [...turn(10), user('u2'), step(11), run('r11'), step(12)];
  const plan = planStepFolds(timeline);
  assert.ok([...plan.hidden].every(index => index < 21), 'nothing of the second turn is hidden');
});

/** The hook on a chat whose viewport says what `at` says, with every plan it drew. */
async function chat(t, left) {
  const dom = createDomFixture(code);
  const f = dom.window.fixture;
  const at = { reading: false };
  const viewport = { current: { isReading: () => at.reading } };
  let hook;
  const Chat = ({ timeline }) => { hook = f.useStepFolds(timeline, '/chat', viewport, () => left); return null; };
  const reactRoot = f.createRoot(dom.window.document.getElementById('root'));
  t.after(async () => { await f.act(async () => reactRoot.unmount()); dom.close(); });
  let shown;
  const show = async (timeline) => { shown = timeline; await f.act(async () => reactRoot.render(f.h(Chat, { timeline }))); return drawn(timeline, hook.folds); };
  const tap = async (key) => { await f.act(async () => hook.toggle(key)); return drawn(shown, hook.folds); };
  return { at, show, tap, line: () => [...hook.folds.starts.values()][0], hook: () => hook, act: f.act, now: () => drawn(shown, hook.folds) };
}

test('an older page that lands takes nothing out of view, for a reader further up or at the end', async t => {
  for (const reading of [true, false]) {
    const c = await chat(t);
    c.at.reading = reading;
    const page = steps(20, 25);
    assert.equal(await c.show(page), 'a20 a21 a22 a23 a24 a25');
    // The turn is now long enough to fold: only what was never on the page does.
    assert.equal(await c.show([...steps(10, 19), ...page]), '(10) a20 a21 a22 a23 a24 a25');
    const { key } = c.line();
    assert.equal(await c.show([user('u1'), ...steps(1, 19), ...page]), 'u1 (19) a20 a21 a22 a23 a24 a25');
    assert.equal(c.line().key, key, 'a thumb already on the line finds it again');
  }
});

test('a run whose first calls are on the page that lands above it stays in view', async t => {
  const c = await chat(t);
  c.at.reading = true;
  await c.show([run('r5'), ...steps(6, 11)]);
  const landed = [...steps(1, 4), run('r4b', 'r5'), ...steps(6, 11)];
  await c.show(landed);
  const { folds } = c.hook();
  assert.ok(!folds.hidden.has(landed.length - 13), 'the run the reader was on');
  assert.equal(c.now(), '(4) a6 a7 a8 a9 a10 a11');
});

test('new steps fold older ones for a reader at the end, and none for one who has scrolled up', async t => {
  const c = await chat(t);
  assert.equal(await c.show(turn(8)), 'u1 (5) a6 a7 a8');
  assert.equal(await c.show(turn(9)), 'u1 (6) a7 a8 a9');
  c.at.reading = true;
  assert.equal(await c.show(turn(10)), 'u1 (6) a7 a8 a9 a10');
  assert.equal(await c.show(turn(12)), 'u1 (6) a7 a8 a9 a10 a11 a12');
  c.at.reading = false;
  assert.equal(await c.show(turn(12)), 'u1 (6) a7 a8 a9 a10 a11 a12', 'coming back to the end moves nothing by itself');
  assert.equal(await c.show(turn(13)), 'u1 (10) a11 a12 a13');
});

test('what a long chat drops and reads again is as it was', async t => {
  const c = await chat(t);
  c.at.reading = true;
  const page = steps(20, 25);
  await c.show(page);
  const all = [...steps(10, 19), ...page];
  await c.show(all);
  await c.show(all.slice(0, -6));
  assert.equal(await c.show(all), '(10) a20 a21 a22 a23 a24 a25');
});

test('an opened fold stays open under an older page, whose steps have a line of their own', async t => {
  const c = await chat(t);
  await c.show(steps(20, 30));
  c.at.reading = true;
  assert.equal(await c.tap(c.line().key), 'open a20 a21 a22 a23 a24 a25 a26 a27 a28 a29 a30');
  assert.equal(await c.show([...steps(10, 19), ...steps(20, 30)]), '(10) open a20 a21 a22 a23 a24 a25 a26 a27 a28 a29 a30');
  assert.equal(await c.tap([...c.hook().folds.starts.values()][1].key), '(10) (8) a28 a29 a30', 'the tapped line stays under the thumb');
});

test('a reader who comes back finds the steps they left in view, though the agent has gone on', async t => {
  const first = await chat(t);
  first.at.reading = true;
  await first.show(steps(20, 25));
  await first.show([...steps(10, 19), ...steps(20, 25)]);
  const left = first.hook().drawn.current.steps;

  const second = await chat(t, left);
  second.at.reading = true;
  assert.equal(await second.show([]), '');
  // The page of that visit starts below the place, which is read after it.
  assert.equal(await second.show(steps(24, 40)), 'a24 a25 (12) a38 a39 a40');
  assert.equal(await second.show([...steps(10, 23), ...steps(24, 40)]), '(10) a20 a21 a22 a23 a24 a25 (12) a38 a39 a40');
});

test('going to a step behind the line opens it', async t => {
  const c = await chat(t);
  await c.show(turn(12));
  let opened;
  await c.act(async () => { opened = c.hook().show('a3'); });
  assert.equal(opened, true);
  assert.equal(c.now(), 'u1 open a1 a2 a3 a4 a5 a6 a7 a8 a9 a10 a11 a12');
  await c.act(async () => { opened = [c.hook().show('a3'), c.hook().show('a12'), c.hook().show('gone')]; });
  assert.deepEqual([...opened], [false, false, false], 'nothing to open');
  assert.equal(c.line().open, true);
});

test('the line says how many steps it holds and opens on a tap', async t => {
  const dom = createDomFixture(code); t.after(() => dom.close());
  const f = dom.window.fixture;
  const taps = [];
  let r;
  await f.act(async () => { r = f.createRoot(dom.window.document.getElementById('root')); r.render(f.h(f.FoldedSteps, { fold: { key: 'a1', count: 9, open: false }, onToggle: key => taps.push(key) })); });
  const button = dom.window.document.querySelector('[data-testid="folded-steps"]');
  assert.equal(button.textContent, '9 earlier steps');
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  await f.act(async () => { button.click(); });
  assert.deepEqual(taps, ['a1']);
  await f.act(async () => { r.render(f.h(f.FoldedSteps, { fold: { key: 'a1', count: 9, open: true }, onToggle: () => { } })); });
  assert.equal(button.textContent, 'Hide earlier steps');
  await f.act(async () => r.unmount());
});
