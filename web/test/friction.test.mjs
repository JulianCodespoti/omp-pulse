import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const code = await bundleDomFixture(`
import * as capture from ${JSON.stringify(resolve(root, 'web/src/platform/friction.ts'))};
window.capture = capture;
`);

function recording(t) {
  const dom = createDomFixture(code);
  t.after(() => dom.close());
  const w = dom.window;
  let frame, timeout, now = 0, hidden = false;
  Object.defineProperty(w.document, 'hidden', { get: () => hidden });
  w.performance.now = () => now;
  w.requestAnimationFrame = callback => { frame = callback; return 1; };
  w.cancelAnimationFrame = () => { frame = undefined; };
  w.setTimeout = (callback, delay) => { timeout = { callback, delay }; return 1; };
  w.clearTimeout = () => { timeout = undefined; };
  return {
    w, api: w.capture, frame: () => frame, timeout: () => timeout,
    tick(ms) { now += ms; frame?.(now); },
    visible(value) { hidden = !value; w.document.dispatchEvent(new w.Event('visibilitychange')); }
  };
}

test('opt-in trace excludes contents, background time and identifiers and releases its listeners', t => {
  const r = recording(t);
  assert.equal(r.frame(), undefined);
  r.api.startCapture();
  assert.equal(r.timeout().delay, 30000);
  r.tick(16);
  const field = r.w.document.createElement('input');
  field.value = field.id = 'private-user-session-42';
  r.w.document.body.append(field);
  field.dispatchEvent(new r.w.KeyboardEvent('keydown', { bubbles: true, key: field.value }));
  r.tick(64);
  r.visible(false);
  r.tick(8000);
  r.visible(true);
  r.tick(16);
  r.tick(16);
  r.timeout().callback();
  const report = r.api.captureState();
  assert.equal(report.frameP95Ms, 64);
  assert.equal(report.inputs, 1);
  assert.ok(!JSON.stringify(report).includes(field.value));
  assert.equal(r.timeout(), undefined);
  assert.equal(r.frame(), undefined);
  r.api.clearCapture();
  r.visible(false);
  r.visible(true);
  assert.equal(r.frame(), undefined);
  assert.equal(r.api.captureState(), null);
});

test('a stalled timer cannot retain an unlimited trace and clearing a live capture discards it', t => {
  const r = recording(t);
  r.api.startCapture();
  for (let i = 0; i < 10000; i++) r.tick(2);
  r.api.stopCapture();
  assert.ok(r.api.captureState().frames <= 8192);
  r.api.startCapture();
  r.tick(16);
  r.api.clearCapture();
  assert.equal(r.frame(), undefined);
  assert.equal(r.timeout(), undefined);
  assert.equal(r.api.captureState(), null);
});
