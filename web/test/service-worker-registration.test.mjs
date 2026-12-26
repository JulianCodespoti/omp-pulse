import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const code = await bundleDomFixture(`
  import { registerServiceWorker, applyClientUpdate } from ${JSON.stringify(resolve(root, 'web/src/platform/service-worker.ts'))};
  window.pulse = { registerServiceWorker, applyClientUpdate };
`, [{
  name: 'worker-registration-environment',
  transform(source, id) {
    if (id.endsWith('/service-worker.ts')) return source.replaceAll('import.meta', '{env:{BASE_URL:"/app/"}}');
  },
}]);

function page(t) {
  const { window: w, clock, close } = createDomFixture(code, { standstill: true });
  t.after(close);
  Object.defineProperty(w, 'isSecureContext', { value: true });
  const started = Promise.withResolvers();
  const register = t.mock.fn(() => started.promise);
  w.navigator.serviceWorker = Object.assign(new w.EventTarget(), { register });
  const actions = [];
  const waiting = Object.assign(new w.EventTarget(), {
    state: 'installed',
    postMessage({ type }) { actions.push(type); },
  });
  const registration = { waiting };
  return { ...w.pulse, clock, register, started, registration, actions, activate() {
    waiting.state = 'activated';
    waiting.dispatchEvent(new w.Event('statechange'));
  } };
}

test('Update during startup waits for the same registration and activation before reloading', async t => {
  const p = page(t);
  const startup = p.registerServiceWorker();
  const tap = p.applyClientUpdate().then(() => p.actions.push('reload'));
  await p.clock.pass(0);
  assert.deepEqual(p.actions, [], 'the old worker still controls this page');
  p.started.resolve(p.registration);
  assert.equal(await startup, p.registration);
  await p.clock.pass(0);
  assert.deepEqual(p.actions, ['SKIP_WAITING']);
  p.activate();
  await tap;
  assert.deepEqual(p.actions, ['SKIP_WAITING', 'reload']);
  assert.equal(await p.registerServiceWorker(), p.registration);
  assert.equal(p.register.mock.callCount(), 1);
});

test('a late registration cannot activate the worker after the update deadline', async t => {
  const p = page(t);
  const startup = p.registerServiceWorker();
  const result = p.applyClientUpdate().then(() => 'reloaded', error => error.message);
  await p.clock.pass(10_000);
  p.started.resolve(p.registration);
  await startup;
  await p.clock.pass(0);
  assert.match(await result, /timed out/);
  assert.deepEqual(p.actions, []);
});

test('registration failure is shared but does not prevent a later retry', async t => {
  const p = page(t);
  const calls = [p.registerServiceWorker(), p.registerServiceWorker()];
  p.started.reject(new Error('offline'));
  assert.deepEqual(await Promise.all(calls), [null, null]);
  assert.equal(p.register.mock.callCount(), 1);
  p.register.mock.mockImplementation(async () => p.registration);
  assert.equal(await p.registerServiceWorker(), p.registration);
  assert.equal(p.register.mock.callCount(), 2);
});
