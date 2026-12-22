import test from 'node:test';
import assert from 'node:assert/strict';
import { clearBackgroundRecordings, keepBackgroundRecording, receiveBackgroundRecording } from '../src/runtime/dictation-retry.ts';

test('background audio is bounded, short-lived, credential-scoped and claimed once', t => {
  const timers = new Map();
  let sequence = 0;
  globalThis.window = {
    setTimeout(callback, ms) { assert.equal(ms, 300_000); timers.set(++sequence, callback); return sequence; },
    clearTimeout(id) { timers.delete(id); },
  };
  t.after(() => { delete globalThis.window; });
  const put = (scope, size = 12) => keepBackgroundRecording({ scope, namespace: 'first', clips: [{ size: 1 }, { size: size - 1 }], generation: 1, audioMs: 500 }, 'offline');
  const received = [];
  const claim = (scope, namespace = 'first') => receiveBackgroundRecording(namespace, scope, failed => received.push(failed.take.scope))();
  for (const name of ['one', 'two', 'three', 'four']) put(name);
  assert.equal(timers.size, 3);
  claim('one'); claim('two', 'second');
  assert.deepEqual(received, []);
  claim('two'); claim('two');
  assert.deepEqual(received, ['two']);
  for (const expire of timers.values()) expire();
  claim('three'); claim('four');
  put('too-big', 8 * 1024 * 1024 + 1); claim('too-big');
  put('removed'); clearBackgroundRecordings('first'); claim('removed');
  assert.equal(timers.size, 0);
  assert.deepEqual(received, ['two']);
});
