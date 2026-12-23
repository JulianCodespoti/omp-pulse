import test from 'node:test';
import assert from 'node:assert/strict';
import { createDomFixture } from './support/react-dom.mjs';

// A clock that skips or reorders timers would let every test that waits for "nothing happened" pass on nothing.
function standstill(t) {
  const dom = createDomFixture('', { standstill: true }), w = dom.window, start = w.Date.now(), log = [];
  t.after(() => dom.close());
  return { w, log, pass: ms => dom.clock.pass(ms), at: () => w.Date.now() - start, note: name => () => { log.push([name, w.Date.now() - start]); } };
}

test('time stands still until it is passed, and then stops exactly there', async t => {
  const { w, log, pass, at, note } = standstill(t), before = w.performance.now();
  w.setTimeout(note('due'), 5);
  w.setTimeout(note('later'), 21);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual([log, at()], [[], 0]);
  await pass(20);
  assert.deepEqual([log, at(), Math.round(w.performance.now() - before), new w.Date() - w.Date.now()], [[['due', 5]], 20, 20, 0]);
  await pass(1);
  assert.deepEqual(log.at(-1), ['later', 21]);
});

test('timers run in order of time, with what a timer started finished before the next', async t => {
  const { w, log, pass, note } = standstill(t);
  w.setTimeout(note('third'), 10);
  w.setTimeout(async () => {
    note('first')();
    const { port1, port2 } = new w.MessageChannel();
    port1.onmessage = async () => { await new Promise(resolve => setImmediate(resolve)); w.setTimeout(note('second'), 5); };
    port2.postMessage();
  }, 2);
  w.setTimeout(note('fourth'), 10);
  await pass(10);
  assert.deepEqual(log, [['first', 2], ['second', 7], ['third', 10], ['fourth', 10]]);
});

test('intervals repeat, cleared timers do not run, and one that sets itself again at once does not stop time', async t => {
  const { w, log, pass, note } = standstill(t);
  const every = w.setInterval(note('every'), 4);
  w.setTimeout(() => w.clearInterval(every), 9);
  w.clearTimeout(w.setTimeout(note('cleared'), 1));
  let turns = 0;
  const again = () => { turns++; w.setTimeout(again, 0); };
  w.setTimeout(again, 0);
  await pass(20);
  assert.deepEqual([log, turns], [[['every', 4], ['every', 8]], 21]);
});

test('a frame is drawn once for all who asked; who asks during it gets the next', async t => {
  const { w, log, pass, note } = standstill(t);
  let second;
  w.requestAnimationFrame(() => { note('a')(); w.cancelAnimationFrame(second); w.requestAnimationFrame(note('next')); });
  second = w.requestAnimationFrame(note('cancelled'));
  w.requestAnimationFrame(note('b'));
  await pass(16);
  assert.deepEqual(log, []);
  await pass(18);
  assert.deepEqual(log, [['a', 16], ['b', 16], ['next', 33]]);
});
