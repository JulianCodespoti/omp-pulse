import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { importBundled } from './support/bundle-module.mjs';

const { PromptTiming } = await importBundled('web/src/runtime/prompt-timing.ts');

test('one model read per scope with independent cancellation; predictions use the native word contract', async t => {
  const vite = await createServer({ root: new URL('..', import.meta.url).pathname, configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    resolve: { alias: { '@': new URL('../src', import.meta.url).pathname } }, logLevel: 'error' });
  t.after(() => vite.close());
  const { DaemonApi } = await vite.ssrLoadModule('/src/runtime/rpc-client.ts');
  const calls = [];
  const {promise, resolve} = Promise.withResolvers();
  t.mock.method(DaemonApi.prototype, 'fetchJson', async (_path, init) => {
    const { command, params } = JSON.parse(init.body);
    calls.push({command, params, signal: init.signal});
    if (command === 'get_available_models') return promise;
    return {ok:true, data:{suffix:'ing'}};
  });
  const api = new DaemonApi('fixture');
  const cancel = new AbortController();
  const one = api.getAvailableModels('chat', cancel.signal);
  const others = Array.from({length:4}, () => new DaemonApi('fixture').getAvailableModels('chat'));
  assert.equal(calls.length, 1);
  cancel.abort();
  await assert.rejects(one, {name:'AbortError'});
  assert.equal(calls[0].signal.aborted, false);
  const independent = [api.getAvailableModels('chat', undefined, true), api.getAvailableModels('other'),
    new DaemonApi('other').getAvailableModels('chat'), new DaemonApi('fixture', 'http://fixture.invalid').getAvailableModels('chat')];
  assert.equal(calls.length, 5);
  assert.equal(calls[1].params.cacheOnly, true);
  resolve({ok:true, data:[{id:'model'}]});
  for (const rows of await Promise.all([...others,...independent])) assert.equal(rows[0].id, 'model');
  await api.getAvailableModels('chat');
  assert.equal(calls.length, 6, 'a settled read is not cached');
  assert.equal((await api.predictWord('chat','test',4)).suggestion, 'ing');
  await api.predictWordFeedback('chat','test',4,true,'ing');
  assert.deepEqual(calls.at(-1).params, {text:'test',cursor:4,accepted:true,suggestion:'ing'});
});

test('phone timings allow text before a validated receipt but exclude failed, hidden and unrelated sends', () => {
  const timing = new PromptTiming();
  globalThis.document = {visibilityState:'visible'};
  const names = () => performance.getEntriesByType('measure').map(e => e.name).filter(n => n.startsWith('pulse.send.')).sort();
  try {
    timing.start('a', performance.now());
    timing.text('other', ' ');
    timing.text('r', 'text');
    timing.rendered('other');
    timing.receipt('b', true);
    assert.deepEqual(names(), []);
    timing.receipt('a', true);
    assert.deepEqual(names(), ['pulse.send.ack','pulse.send.text']);
    timing.rendered('r');
    timing.rendered('r');
    timing.start('b', performance.now());
    timing.receipt('b', false);
    timing.start('c', performance.now());
    document.visibilityState = 'hidden';
    timing.receipt('c', true);
    assert.deepEqual(names(), ['pulse.send.ack','pulse.send.commit','pulse.send.text']);
  } finally {
    delete globalThis.document;
    for (const n of names()) performance.clearMeasures(n);
  }
});
