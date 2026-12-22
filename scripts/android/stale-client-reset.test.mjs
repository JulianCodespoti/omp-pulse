import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SHELL = fs.readFileSync(
  path.join(ROOT, 'mobile/android/app/src/main/java/com/omppulse/app/OmpShellActivity.java'),
  'utf8'
);
const CONFIG = fs.readFileSync(
  path.join(ROOT, 'mobile/android/app/src/main/java/com/omppulse/app/NativeConfig.java'),
  'utf8'
);

function javaUnescape(value) {
  return value.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, escape) => {
    if (escape[0] === 'u') return String.fromCharCode(parseInt(escape.slice(1), 16));
    switch (escape) {
      case 'n': return '\n';
      case 'r': return '\r';
      case 't': return '\t';
      case 'b': return '\b';
      case 'f': return '\f';
      default: return escape;
    }
  });
}

function extractJavaStringExpression(source) {
  const parts = [];
  let rest = source.trimStart();
  while (rest.startsWith('"')) {
    const match = /^"((?:\\.|[^"\\])*)"\s*/.exec(rest);
    if (!match) throw new Error(`unexpected Java string near: ${rest.slice(0, 40)}`);
    parts.push(javaUnescape(match[1]));
    rest = rest.slice(match[0].length);
    if (!rest.startsWith('+')) break;
    rest = rest.slice(1).trimStart();
  }
  if (!parts.length) throw new Error(`expected Java string expression near: ${source.slice(0, 40)}`);
  return parts.join('');
}

function resetScript() {
  const method = SHELL.indexOf('private boolean resetStaleClient');
  const call = SHELL.indexOf('view.evaluateJavascript(', method) + 'view.evaluateJavascript('.length;
  const end = SHELL.indexOf(', result ->', call);
  assert.ok(method >= 0 && call > 0 && end > call, 'resetStaleClient evaluateJavascript call not found');
  return extractJavaStringExpression(SHELL.slice(call, end));
}

function probeScript() {
  const method = CONFIG.indexOf('public static ScriptHandler installServiceWorkerProbe');
  const start = CONFIG.indexOf('String script = ', method) + 'String script = '.length;
  assert.ok(method >= 0 && start > 0, 'installServiceWorkerProbe script not found');
  return extractJavaStringExpression(CONFIG.slice(start));
}

function memoryStorage() {
  const items = new Map();
  return { getItem: (key) => items.get(key) ?? null, setItem: (key, value) => { items.set(key, value); } };
}

function harness({ controller = null, registrations = [], cacheKeys = [], failRegistrations = false, sessionStorage = memoryStorage() } = {}) {
  let reloads = 0;
  const unregistered = [];
  const deleted = [];
  const worker = {
    unregister: async () => { unregistered.push('worker'); return true; }
  };
  const context = {
    window: { sessionStorage },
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
    location: { reload: () => { reloads += 1; } }
  };
  vm.createContext(context);
  const runProbe = () => vm.runInContext(probeScript(), context);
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

test('probe fails closed and error page skips cleanup', () => {
  const h = harness();
  h.context.navigator = {};
  h.runProbe();
  assert.equal(h.context.window.__ompHadController, false);

  const errorPage = harness();
  errorPage.context.navigator = {};
  assert.equal(errorPage.runReset(), 'skip');
});
