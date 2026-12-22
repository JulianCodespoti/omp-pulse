import test from 'node:test';
import assert from 'node:assert/strict';
import { loopFromReport, loopLimitLabel } from '../src/runtime/loop-state.ts';

// Shapes from omp 19.8.9 wire/state.ts (LoopState) and wire/frames.ts (loop_updated).
test('get_state and loop_updated carry the same loop; an ended loop is null', () => {
  const loop = { state: 'running', limit: { kind: 'iterations', initial: 5, remaining: 3 }, condition: { command: 'npm test', until: true } };
  for (const report of [{ type: 'loop_updated', loop }, { model: 'x', loop }]) {
    const shown = loopFromReport(report);
    assert.equal(shown.state, 'running');
    assert.deepEqual(shown.condition, { command: 'npm test', until: true });
    assert.equal(loopLimitLabel(shown), '3 of 5 left');
  }
  assert.equal(loopFromReport({ loop: null }), null);
  assert.equal(loopLimitLabel(loopFromReport({ loop: { state: 'paused' } })), '');
  assert.match(loopLimitLabel(loopFromReport({ loop: { state: 'waiting', limit: { kind: 'duration', durationMs: 1, deadlineMs: Date.now() } } })), /^until /);
});

test('a report that cannot speak for loops keeps what is known', () => {
  assert.equal(loopFromReport({ model: 'x' }), undefined, 'older omp, file peek or desktop link');
  assert.equal(loopFromReport({ loop: { state: 'dancing' } }), undefined);
  assert.equal(loopFromReport(null), undefined);
});
