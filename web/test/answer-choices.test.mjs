import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
// The question of a chat that is not on the screen: from the chat list, from
// the card over another chat. Only the daemon is replaced.
const code = await bundleDomFixture(`
 import { createElement as h, act } from ${JSON.stringify(require.resolve('react'))};
 import { createRoot } from ${JSON.stringify(require.resolve('react-dom/client'))};
 import { AnswerSheet } from ${JSON.stringify(resolve(root, 'web/src/app/sessions/AnswerSheet.tsx'))};
 import { DaemonApi } from ${JSON.stringify(resolve(root, 'web/src/runtime/rpc-client.ts'))};
 const reads = [], answers = [], log = [];
 const wait = list => (...call) => new Promise((resolve, reject) => list.push({ call, resolve, reject }));
 DaemonApi.prototype.openAsks = wait(reads);
 DaemonApi.prototype.answerDialog = wait(answers);
 window.fixture = { act, reads, answers, log, mount() {
  const root = createRoot(document.getElementById('root'));
  const render = (session, open = true) => root.render(h(AnswerSheet, { session, open, onOpenChange: next => log.push(next ? 'open' : 'close'), onSent: () => log.push('sent'), onOpenSession: () => log.push('chat') }));
  return { render, unmount: () => root.unmount() };
 } };
`);
const session = (path = '/a', extra = {}) => ({ path, title: 'Pair the phone', pendingAsk: { id: 'call', index: 0, total: 1, question: 'Is it on?', options: [], form: true }, ...extra });
const ask = (id = 'd1', question = 'Is it on?') => ({ id, method: 'ask', questions: [{ id: 'q0', question, multi: false, options: [{ label: 'Yes' }, { label: 'No' }],
  form: { required: false, allowCustom: true }, before: [{ type: 'text', spans: [{ text: 'Wireless debugging is ' }, { text: 'off', bold: true }] }] }] });
const plain = value => JSON.parse(JSON.stringify(value));

async function fixture(t) {
  const dom = createDomFixture(code), w = dom.window, f = w.fixture;
  w.Element.prototype.getAnimations = () => [];
  const act = fn => f.act(async () => { await fn(); });
  let mounted;
  await act(() => { mounted = f.mount(); mounted.render(session()); });
  t.after(async () => { try { await act(mounted.unmount); assert.deepEqual(dom.blocked, []); } finally { dom.close(); } });
  const el = id => w.document.querySelector(`[data-testid="${id}"]`);
  return { w, act, el, reads: f.reads, answers: f.answers, log: f.log,
    render: (...args) => act(() => mounted.render(...args)),
    click: id => act(() => el(id).click()),
    answer: (index, requests, asked = null) => act(() => f.reads[index].resolve({ session: '/a', requests, asked })) };
}

test('the sheet names the chat and the question at once, then shows all of it and answers by its id', async t => {
  const f = await fixture(t);
  assert.equal(f.reads[0].call[0], '/a');
  assert.match(f.el('answer-sheet').textContent, /Pair the phone/);
  assert.match(f.el('answer-sheet').textContent, /Is it on\?/);
  await f.answer(0, [ask()]);
  assert.equal(f.el('answer-sheet')?.hasAttribute('data-open') ?? false, false, 'one sheet, the one its own chat has');
  assert.match(f.el('extension-dialog').textContent, /Pair the phone/);
  assert.match(f.el('ask-form').textContent, /Wireless debugging is off/);
  await f.click('extension-dialog-ask-option');
  await f.click('extension-dialog-submit');
  assert.deepEqual(plain(f.answers[0].call), ['/a', 'd1', { answers: [{ id: 'q0', selectedOptions: ['Yes'] }] }]);
  assert.deepEqual([...f.log], []);
  await f.act(() => f.answers[0].resolve({ ok: true }));
  assert.deepEqual([...f.log], ['sent', 'close']);
});

test('closing keeps the picks; the chat itself is one tap away', async t => {
  const f = await fixture(t);
  await f.answer(0, [ask()]);
  await f.click('extension-dialog-ask-option');
  await f.click('sheet-close');
  assert.deepEqual([...f.log], ['close']);
  await f.render(session(), false);
  assert.equal(f.el('extension-dialog')?.hasAttribute('data-open') ?? false, false);
  await f.render(session(), true);
  await f.answer(1, [ask()]);
  assert.equal(f.el('extension-dialog-ask-option').getAttribute('aria-checked'), 'true');
  await f.click('answer-open-session');
  assert.equal(f.log.at(-1), 'chat');
});

test('a refused answer stays to be corrected, and an unknown one is never sent twice', async t => {
  const f = await fixture(t);
  await f.answer(0, [ask()]);
  await f.click('extension-dialog-ask-option');
  await f.click('extension-dialog-submit');
  await f.act(() => f.answers[0].reject(Object.assign(new Error('must be at most 5'), { status: 400 })));
  assert.match(f.el('extension-dialog-error').textContent, /at most 5/);
  await f.click('extension-dialog-submit');
  await f.act(() => f.answers[1].reject(new Error('Network lost')));
  assert.match(f.el('extension-dialog-error').textContent, /may not have arrived/);
  assert.equal(f.el('extension-dialog-submit').disabled, true);
  assert.equal(f.answers.length, 2);
  assert.deepEqual([...f.log], []);
});

test('a question answered on the computer closes the sheet; another chat brings its own', async t => {
  const f = await fixture(t);
  await f.answer(0, [ask()]);
  await f.render(session('/b', { title: 'Second chat' }));
  assert.equal(f.reads[1].call[0], '/b');
  await f.answer(1, [ask('d2', 'Which one?')]);
  assert.match(f.el('ask-form').textContent, /Which one\?/);
  assert.equal(f.el('extension-dialog-ask-option').getAttribute('aria-checked'), 'false');
  await f.act(() => new Promise(done => setTimeout(done, 2100)));
  await f.answer(2, []);
  assert.deepEqual([...f.log], ['close']);
});

test('a question only its terminal can answer is still shown whole', async t => {
  const f = await fixture(t);
  await f.answer(0, [], { questions: [{ id: 'q0', question: 'Which store?', multi: false, options: [{ label: 'SQLite', description: 'One file' }], before: [{ type: 'text', spans: [{ text: 'Both work.' }] }] }] });
  const text = f.el('answer-sheet').textContent;
  for (const piece of ['answered there', 'Both work.', 'Which store?', 'SQLite', 'One file']) assert.ok(text.includes(piece), piece);
  assert.equal(f.el('extension-dialog-submit') === null, true);
  assert.ok(f.el('answer-open-session'));
});

test('a computer that cannot be reached is asked again on request', async t => {
  const f = await fixture(t);
  await f.act(() => f.reads[0].reject(new Error('Network lost')));
  const retry = [...f.w.document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Retry');
  await f.act(() => retry.click());
  await f.answer(1, []);
  assert.match(f.el('answer-gone').textContent, /Nothing is waiting/);
});
