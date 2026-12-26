import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digest, plan, score } from './trials.mjs';

const run = { id: 'model-1', model: 'fixture-model', reasoning: 'high', tools: 'normal', omp: '1.0', repeats: 2, mode: 'use' };
const task = { id: 'check', project: 'here', start: 50, prompt: 'Resolve the failing check.', snapshot: 'a'.repeat(64), rubric: 'Run the same acceptance tests.' };
const lesson = { sourceTask: 'previous', title: 'Build', text: 'Build first.', learned: 10, project: 'here' };
function fixture() {
  let coin = 0;
  const trial = plan({ runs: [run], tasks: [task], lessons: [lesson, { ...lesson, project: 'other' },
    { ...lesson, sourceTask: 'check' }, { ...lesson, end: 50 }, { ...lesson, learned: 50 }, { ...lesson, learned: 100 }] }, () => coin++);
  return { ...trial, metrics: trial.arms.map(job => ({ ...run, arm: job.arm, hash: digest(job), input: 100, output: 10, ms: 500, retrievedBytes: 0, lookups: 0 })) };
}
test('no future results, same-task material, other projects, grades or revoked lessons reach an arm', () => {
  const { arms, review } = fixture();
  assert.deepEqual(arms.map(a => a.lessons.length), [1, 0, 0, 1]);
  assert.ok(arms.every(a => !a.rubric && a.prompt === task.prompt));
  assert.ok(review.every(r => !r.off && !r.mode && !r.lessons));
});
test('a single loss cannot be hidden by a gain or by only scoring lookups', () => {
  const { key, review, metrics } = fixture();
  const grades = review.map(r => ({ ...r, A: 91, B: 90 }));
  const [result] = score(key, grades, metrics);
  assert.deepEqual([result.wins, result.losses, result.used], [1, 1, 0]);
  assert.equal(result.regressions[0], key[1].pair);
  assert.equal(result.zeroLossUpper95, null);
  assert.throws(() => score(key, grades, metrics.slice(1)));
  assert.throws(() => score(key, review, metrics));
  metrics[1].lookups = 1;
  assert.throws(() => score(key, grades, metrics));
  metrics[1].lookups = 0;
  metrics[1].reasoning = 'low';
  assert.throws(() => score(key, grades, metrics));
});
test('more attempts are not independent tasks and cannot tighten a claim about harm', () => {
  const { key, review, metrics } = fixture();
  const [result] = score(key, review.map(r => ({ ...r, A: 90, B: 90 })), metrics);
  assert.equal(result.zeroLossUpper95, 0.95);
  assert.equal(result.distinctTasks, 1);
  assert.equal(result.ties, 2);
});
