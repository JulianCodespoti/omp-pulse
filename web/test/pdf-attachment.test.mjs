import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';
import { memoryIndexedDb } from './support/memory-indexeddb.mjs';

// The real Composer, draft and attachment owner; only the upload is synthetic.
const require = createRequire(resolve(root, 'web/package.json'));
const code = await bundleDomFixture(`
import { createElement as h, act } from ${JSON.stringify(require.resolve('react'))};
import { createRoot } from ${JSON.stringify(require.resolve('react-dom/client'))};
import { Composer } from ${JSON.stringify(resolve(root, 'web/src/app/composer/Composer.tsx'))};
import { DaemonApi } from ${JSON.stringify(resolve(root, 'web/src/runtime/rpc-client.ts'))};
const uploads = [], sent = [];
DaemonApi.prototype.getPromptConfig = async () => ({ magicKeywords: [] });
DaemonApi.prototype.attachDocument = (path, file, signal) => new Promise((resolve, reject) => uploads.push({
  path, signal, finish: () => resolve({ name: file.name, text: 'Attached file: [' + file.name + '](local://' + file.name + ')' }), fail: reject }));
window.fixture = { act, uploads, sent, mount() {
  const r = createRoot(document.getElementById('root'));
  const commands = [{ name: 'session', description: 'Session', source: 'builtin', shape: 'drill' }];
  const render = path => r.render(h(Composer, { key: path, sessionPath: path, busy: false, commands,
    onSend: async (text, images, target, onSaved) => { sent.push({ text, target }); await onSaved(); }, onStop() {} }));
  return { render, unmount: () => r.unmount() };
} };
`);

async function fixture(t) {
  const dom = createDomFixture(`window.indexedDB=(${memoryIndexedDb.toString()})().indexedDB;` + code), w = dom.window, f = w.fixture;
  Object.assign(w, { Headers, TextEncoder, TextDecoder });
  const settle = () => f.act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
  let mounted;
  const open = async path => { await f.act(async () => mounted.render(path)); await settle(); };
  await f.act(async () => { mounted = f.mount(); });
  await open('/a.jsonl');
  t.after(async () => { await f.act(async () => mounted.unmount()); dom.close(); });
  const q = selector => w.document.querySelector(selector);
  return {
    f, w, q, open, settle,
    rows: () => [...w.document.querySelectorAll('[data-testid="compact-reference-row"]')].map(row => row.textContent),
    input: () => q('[data-testid="composer-input"]'),
    send: () => q('[aria-label="Send"], [aria-label="Adding file"]'),
    async pick(name, type = 'application/pdf') {
      const input = q('input[type=file]:not([accept])');
      Object.defineProperty(input, 'files', { configurable: true, value: [new w.File(['%PDF-1.7'], name, { type })] });
      await f.act(async () => input.dispatchEvent(new w.Event('change', { bubbles: true })));
    },
    async type(text) {
      const input = q('[data-testid="composer-input"]');
      Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, 'value').set.call(input, text);
      await f.act(async () => input.dispatchEvent(new w.Event('input', { bubbles: true })));
    },
    key: key => f.act(async () => q('[data-testid="composer-input"]').dispatchEvent(new w.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))),
  };
}

test('a PDF is named in the message it was attached to, and nothing sends before it arrives', async t => {
  const s = await fixture(t);
  await s.type('Check this');
  await s.pick('plan.pdf');
  assert.equal(s.send().disabled, true);
  await s.key('Enter');
  assert.equal(s.f.sent.length, 0);
  await s.f.act(async () => s.f.uploads[0].finish()); await s.settle();
  assert.deepEqual(s.rows(), ['plan.pdf']);
  assert.equal(s.input().value, 'Check this', 'the address stays out of the text field');
  await s.f.act(async () => s.send().click()); await s.settle();
  assert.equal(s.f.sent[0].text, 'Check this\n\nAttached file: [plan.pdf](local://plan.pdf)');
});

test('a complete command typed during the upload waits too', async t => {
  const s = await fixture(t);
  await s.pick('plan.pdf');
  await s.type('/session');
  await s.key('Enter'); await s.settle();
  assert.equal(s.f.sent.length, 0);
});

test('leaving the chat during the upload puts the file in that chat’s draft, not the open one', async t => {
  const s = await fixture(t);
  await s.type('For chat A');
  await s.pick('plan.pdf');
  await s.open('/b.jsonl');
  await s.f.act(async () => s.f.uploads[0].finish()); await s.settle();
  assert.equal(s.input().value, '');
  assert.deepEqual(s.rows(), []);
  await s.open('/a.jsonl');
  assert.match(s.input().value, /Attached file: \[plan\.pdf\]/);
  assert.match(s.input().value, /For chat A/);
});

test('cancelling aborts the upload and a failure says which file, keeping the draft', async t => {
  const s = await fixture(t);
  await s.type('Keep me');
  await s.pick('one.pdf');
  await s.f.act(async () => s.q('[data-testid="attachment-cancel"]').click());
  assert.equal(s.f.uploads[0].signal.aborted, true);
  await s.f.act(async () => s.f.uploads[0].fail(new Error('aborted'))); await s.settle();
  assert.equal(s.q('[data-testid="composer-error"]'), null);
  await s.pick('two.pdf');
  await s.f.act(async () => s.f.uploads[1].fail(new Error('no room'))); await s.settle();
  assert.match(s.q('[data-testid="composer-error"]').textContent, /two\.pdf/);
  assert.equal(s.input().value, 'Keep me');
  assert.equal(s.send().disabled, false);
});
