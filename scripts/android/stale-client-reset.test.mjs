import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { probeScript, resetScript } from './stale-client-reset.mjs';

const APP = 'http://127.0.0.1:7681/app/';

function memoryStorage() {
  const items = new Map();
  return { getItem: (key) => items.get(key) ?? null, setItem: (key, value) => { items.set(key, value); } };
}

function harness({ controller = null, registrations = [], cacheKeys = [], failRegistrations = false, sessionStorage = memoryStorage(), page = {} } = {}) {
  let reloads = 0;
  const unregistered = [];
  const deleted = [];
  const worker = {
    unregister: async () => { unregistered.push('worker'); return true; }
  };
  const { origin, protocol, pathname } = new URL(APP);
  const window = { sessionStorage, origin, opener: null };
  window.top = window;
  Object.assign(window, page);
  const context = {
    window,
    document: { getElementById: (id) => (id === 'root' ? {} : null) },
    navigator: {
      serviceWorker: {
        controller,
        getRegistrations: async () => {
          if (failRegistrations) throw new Error('cleanup failed');
          return registrations;
        }
      }
    },
    caches: {
      keys: async () => cacheKeys.slice(),
      delete: async (key) => { deleted.push(key); return true; }
    },
    location: { origin, protocol, pathname: page.pathname ?? pathname, reload: () => { reloads += 1; } }
  };
  vm.createContext(context);
  const runProbe = () => vm.runInContext(probeScript(APP), context);
  const runReset = () => vm.runInContext(resetScript(), context);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return { context, worker, unregistered, deleted, runProbe, runReset, settle, reloads: () => reloads };
}

test('fresh origin does not reload when its first worker registers during load', async () => {
  const registrations = [];
  const h = harness({ controller: null, registrations });
  h.runProbe();
  assert.equal(h.context.window.__ompHadController, false);

  // The page may register its first service worker before onPageFinished.
  registrations.push(h.worker);
  assert.equal(h.runReset(), 'done');
  await h.settle();
  assert.equal(h.reloads(), 0);
  assert.deepEqual(h.unregistered, []);
  assert.equal(h.context.window.__ompReset, undefined);
});

test('an upgrade keeps the one worker that the running app confirms is current', async () => {
  const registrations = [];
  const h = harness({ controller: {}, registrations });
  h.runProbe();
  registrations.push(h.worker);
  h.context.window.__ompCurrentClient = async (registration) => registration === h.worker;
  assert.equal(h.runReset(), 'started');
  await h.settle();
  assert.equal(h.context.window.__ompReset, 'done');
  assert.equal(h.reloads(), 0);
  assert.deepEqual(h.unregistered, []);
});

test('a negative answer, another worker or a legacy cache still needs cleanup', async () => {
  for (const reason of ['stale', 'another', 'legacy']) {
    const registrations = [];
    const h = harness({ controller: {}, registrations, cacheKeys: reason === 'legacy' ? ['old'] : [] });
    h.runProbe();
    registrations.push(h.worker);
    if (reason === 'another') registrations.push(h.worker);
    h.context.window.__ompCurrentClient = async () => reason !== 'stale';
    h.runReset();
    await h.settle();
    assert.equal(h.reloads(), 1, reason);
    assert.deepEqual(h.deleted, reason === 'legacy' ? ['old'] : []);
    assert.equal(h.unregistered.length, registrations.length);
  }
});

test('controlled document cleans stale caches/worker and reloads once', async () => {
  const registrations = [];
  const h = harness({
    controller: {},
    registrations,
    cacheKeys: ['omp-pulse-release-current', 'stale-cache']
  });
  h.runProbe();
  assert.equal(h.context.window.__ompHadController, true);
  registrations.push(h.worker);

  assert.equal(h.runReset(), 'started');
  await h.settle();
  assert.equal(h.context.window.__ompReset, 'reload');
  assert.equal(h.reloads(), 1);
  assert.deepEqual(h.unregistered, ['worker']);
  assert.deepEqual(h.deleted, ['stale-cache']);
});

test('controlled cleanup failure still reloads and reports reload-error', async () => {
  const h = harness({ controller: {}, failRegistrations: true });
  h.runProbe();
  assert.equal(h.context.window.__ompHadController, true);
  assert.equal(h.runReset(), 'started');
  await h.settle();
  assert.equal(h.context.window.__ompReset, 'reload-error');
  assert.equal(h.reloads(), 1);
});

test('cleanup that keeps failing reloads once, not forever', async () => {
  const sessionStorage = memoryStorage();
  const states = [];
  for (let load = 0; load < 3; load += 1) {
    const h = harness({ controller: {}, failRegistrations: true, sessionStorage });
    h.runProbe();
    h.runReset();
    await h.settle();
    states.push([h.context.window.__ompReset, h.reloads()]);
  }
  assert.deepEqual(states, [['reload-error', 1], ['error', 0], ['error', 0]]);
});

test('a page that is not the app is left alone', () => {
  const others = [
    { top: {} },
    { opener: {} },
    { origin: 'null' },
    { pathname: '/p/grant/report.html' },
  ];
  for (const page of others) {
    const h = harness({ controller: {}, page });
    h.runProbe();
    assert.equal(h.context.window.__ompHadController, undefined, Object.keys(page)[0]);
  }
});

test('probe fails closed and error page skips cleanup', () => {
  const h = harness();
  h.context.navigator = {};
  h.runProbe();
  assert.equal(h.context.window.__ompHadController, false);

  const errorPage = harness();
  errorPage.context.navigator = {};
  assert.equal(errorPage.runReset(), 'skip');
});
