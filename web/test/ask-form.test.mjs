import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
// Both owners send an ask projection. The daemon retains the original form
// and translates the sheet's answers back to the native form data.
const code = await bundleDomFixture(`
 import { createElement as h, act } from ${JSON.stringify(require.resolve('react'))};
 import { createRoot } from ${JSON.stringify(require.resolve('react-dom/client'))};
 import { ExtensionDialogSheet } from ${JSON.stringify(resolve(root, 'web/src/app/chat/ExtensionDialogSheet.tsx'))};
 import { createOmpStore } from ${JSON.stringify(resolve(root, 'web/src/runtime/omp-store.ts'))};
 import { clearExtensionDialogs, reduceExtensionDialogSnapshot } from ${JSON.stringify(resolve(root, 'web/src/runtime/extension-dialogs.ts'))};
 const store = createOmpStore(), requests = [];
 const controller = { getStore: () => store, answerExtensionDialog: (id, response, path) => new Promise((resolve, reject) => requests.push({ id, response, path, resolve, reject })) };
 const replay = requests => store.getState().setExtensionDialogs(state => reduceExtensionDialogSnapshot(state, { type: 'extension_dialog_snapshot', requests }, Date.now()));
 const opened = [];
 window.fixture = { act, requests, opened, replay, disconnect() { store.getState().setExtensionDialogs(clearExtensionDialogs); }, mount(request) {
  store.setState({ sessionPath: '/a', messages: [{ id: 'assistant', role: 'assistant', text: '', parts: [{ kind: 'tool', callId: 'active-ask', name: 'ask', state: 'running', args: {} }] }] });
  replay([request]);
  const root = createRoot(document.getElementById('root'));
  root.render(h(ExtensionDialogSheet, { controller, onOpenPath: path => opened.push(path) }));
  return () => root.unmount();
 } };
`);

const form = (...questions) => ({ id: 'f1', method: 'ask', questions });
const question = (id, caption, options, control, extra = {}) => ({
  id, question: caption, options, multi: false, form: { required: false, allowCustom: false, ...control }, ...extra,
});
const custom = 'extension-dialog-ask-custom';
const next = 'extension-dialog-next';
const submit = 'extension-dialog-submit';
const plain = value => JSON.parse(JSON.stringify(value));

async function fixture(t, request, prepare) {
  const dom = createDomFixture(code), w = dom.window, f = w.fixture;
  prepare?.(w);
  const act = fn => f.act(async () => { await fn(); });
  w.Element.prototype.getAnimations = () => [];
  w.HTMLElement.prototype.scrollIntoView = () => { };
  w.HTMLElement.prototype.scrollTo = () => { };
  let unmount;
  await act(() => { unmount = f.mount(request); });
  t.after(async () => {
    try { await act(unmount); assert.deepEqual(dom.blocked, []); }
    finally { dom.close(); }
  });
  const sel = id => `[data-testid="${id}"]`;
  const el = id => w.document.querySelector(sel(id));
  const active = id => el('ask-pages').querySelector(`[data-testid="ask-page"]:not([inert]) ${sel(id)}`);
  const click = id => act(() => el(id).click());
  const type = (node, value) => act(() => {
    const prototype = node.tagName === 'TEXTAREA' ? w.HTMLTextAreaElement.prototype : w.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(node, value);
    node.dispatchEvent(new w.Event('input', { bubbles: true }));
  });
  return { w, act, el, active, click, type, requests: f.requests, disconnect: () => act(f.disconnect), replay: requests => act(() => f.replay(requests)) };
}

test('projected form defaults are checked, allowed blanks stay blank, and text submits unchanged after review', async t => {
  const prefill = '  first line\nsecond line  ';
  const request = form(
    question('q0', 'Database?', ['Postgres', 'SQLite'], { required: true, initialOptions: [1] }, { recommended: 0 }),
    question('q1', 'Extras?', ['Auth', 'Cache'], { required: true, allowCustom: true }, { multi: true }),
    question('q2', 'Notes', [], { allowCustom: true, multiline: true, initialText: prefill }),
    question('q3', 'Ship it?', ['Ship', 'Hold'], {}),
  );
  const f = await fixture(t, request);
  const database = f.el('ask-pages').querySelectorAll('[role="radio"]');
  assert.equal(database[0].getAttribute('aria-checked'), 'false', 'recommendation does not select a value');
  assert.equal(database[1].getAttribute('aria-checked'), 'true');
  assert.equal(f.active('extension-dialog-ask-other') === null, true, 'the native select offers no Other');
  await f.click(next);
  assert.equal(f.el(next).disabled, true, 'a required checkbox group is not complete when empty');
  await f.act(() => f.active('extension-dialog-ask-option').click());
  await f.click(next);
  assert.equal(f.active(custom).tagName, 'TEXTAREA');
  assert.equal(f.active(custom).value, prefill);
  await f.click(next);
  assert.equal(f.active('extension-dialog-ask-other') === null, true, 'an optional card has only its verdicts');
  await f.click(next);
  assert.equal(f.requests.length, 0, 'nothing dispatches before Submit');
  assert.match(f.el('extension-dialog-review').textContent, /SQLite/);
  await f.click(submit);
  assert.deepEqual(plain(f.requests[0].response), {
    answers: [
      { id: 'q0', selectedOptions: ['SQLite'] },
      { id: 'q1', selectedOptions: ['Auth'] },
      { id: 'q2', selectedOptions: [], customInput: prefill },
      { id: 'q3', selectedOptions: [] },
    ]
  });
});

test('form captions remain plain text and passwords are masked in entry and review', async t => {
  const caption = 'Enter the code shown at https://example.invalid/docs <archive>';
  const f = await fixture(t, form(
    question('q0', caption, [], { required: true, allowCustom: true, secret: true }),
    question('q1', 'Comments', [], { allowCustom: true }),
  ));
  assert.match(f.el('extension-dialog-question').textContent, /<archive>/);
  assert.equal(f.el('extension-dialog-question').querySelector('a, archive') === null, true);
  const input = f.active(custom);
  assert.equal(input.type, 'password');
  await f.type(input, ' synthetic value ');
  await f.click(next);
  await f.click(next);
  assert.match(f.el('extension-dialog-review').textContent, /••••••/);
  assert.doesNotMatch(f.el('extension-dialog-review').textContent, /synthetic value/);
  await f.click(submit);
  assert.equal(f.requests[0].response.answers[0].customInput, ' synthetic value ');
});

test('closing a whole form saves it; stopping the turn sends only after confirmation', async t => {
  const f = await fixture(t, form(question('q0', 'Notes', [], { allowCustom: true, multiline: true })));
  await f.type(f.active(custom), 'kept\nnotes');
  await f.click('sheet-close');
  assert.equal(f.el('extension-dialog')?.hasAttribute('data-open') ?? false, false);
  assert.equal(f.requests.length, 0);
  await f.click('extension-dialog-reopen');
  assert.equal(f.active(custom).value, 'kept\nnotes');
  await f.click('extension-dialog-stop');
  assert.equal(f.requests.length, 0);
  await f.click('extension-dialog-stop-confirm');
  assert.deepEqual(plain(f.requests[0].response), { cancelled: true });
});

test('a definitely unsent form answer stays editable across reconnect and closes after handoff', async t => {
  const request = form(question('q0', 'Notes', [], { allowCustom: true, multiline: true, initialText: 'Default' }));
  const f = await fixture(t, request);
  await f.type(f.active(custom), ' Draft from this phone\n');
  await f.click(submit);
  await f.act(() => f.requests[0].reject(Object.assign(new Error('Desktop connection is not ready'), { status: 503, code: 'answer_retryable' })));
  assert.doesNotMatch(f.el('extension-dialog-error').textContent, /may not have arrived/);
  await f.disconnect();
  await f.replay([request]);
  assert.equal(f.active(custom).value, ' Draft from this phone\n');
  assert.equal(f.el(submit).disabled, false);
  assert.equal(f.requests.length, 1, 'reconnect never dispatches automatically');
  await f.click(submit);
  assert.deepEqual(plain(f.requests[1].response), plain(f.requests[0].response));
  await f.act(() => f.requests[1].resolve());
  await f.replay([{ ...request, pulseDelivery: 'handoff' }]);
  assert.equal(f.el('extension-dialog') === null, true, 'the complete form is gone even while ask is finishing');
  assert.equal(f.el('extension-dialog-reopen') === null, true);
  await f.replay([]);
  await f.replay([request]);
  assert.equal(f.el('extension-dialog') === null, true, 'a stale replay cannot revive the answered form');
  assert.equal(f.requests.length, 2);
});

test('an uncertain form answer is kept and cannot be dispatched again on reconnect', async t => {
  const request = form(question('q0', 'Note', [], { allowCustom: true }));
  const f = await fixture(t, request);
  await f.type(f.active(custom), 'Keep this');
  await f.click(submit);
  await f.act(() => f.requests[0].reject(Object.assign(new Error('No answer receipt'), { status: 503, code: 'answer_delivery_uncertain' })));
  await f.disconnect();
  await f.replay([request]);
  assert.equal(f.active(custom).value, 'Keep this');
  assert.match(f.el('extension-dialog-error').textContent, /may not have arrived/);
  assert.equal(f.el(submit).disabled, true);
  await f.click(submit);
  assert.equal(f.requests.length, 1);
});

const SVG = '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>';

/** Blob URLs made and still live: what the picture needed, and what it left behind. */
function blobs(w) {
  const made = [], live = new Set();
  w.URL.createObjectURL = blob => { const url = `blob:synthetic/${made.length}`; made.push({ url, blob }); live.add(url); return url; };
  w.URL.revokeObjectURL = url => { live.delete(url); };
  return { made, live };
}

test('a question picture is drawn only as an inert image and its label stays literal text', async t => {
  const label = 'Chart <b>bold</b> see https://example.invalid/a';
  let seen;
  const f = await fixture(t, form(
    question('q0', 'Which region?', ['East', 'West'], { required: true }, { blocks: [
      { type: 'svg', svg: SVG, label },
      { type: 'html', html: '<img src=x onerror=alert(1)>' },
      { type: 'svg', svg: '', label: 'empty' },
    ] }),
  ), w => { seen = blobs(w); });
  const blocks = f.el('ask-blocks');
  assert.equal(blocks.querySelectorAll('figure').length, 1, 'unknown and empty blocks are ignored');
  const image = blocks.querySelector('img');
  await f.act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  assert.equal(image.getAttribute('alt'), label);
  assert.match(image.getAttribute('src'), /^blob:synthetic\//);
  assert.equal(seen.made[0].blob.type, 'image/svg+xml');
  assert.match(await seen.made[0].blob.text(), /^<svg [^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.equal(blocks.querySelector('svg, circle, b, a, script') === null, true, 'the SVG never becomes page markup');
  assert.equal(f.el('ask-block-label').textContent, label);
  assert.equal(f.el('ask-block-label').children.length, 0, 'a label is text, not markup or a link');
  // A picture is context: answering works as before and carries nothing of it.
  await f.act(() => f.active('extension-dialog-ask-option').click());
  await f.click(submit);
  assert.deepEqual(plain(f.requests[0].response), { answers: [{ id: 'q0', selectedOptions: ['East'] }] });
});

test('a picture the browser cannot parse falls back to its label, and plain asks have no picture area', async t => {
  const f = await fixture(t, form(
    question('q0', 'Broken?', ['Yes', 'No'], {}, { blocks: [{ type: 'svg', svg: '<svg><g></svg>', label: 'Plan <i>A</i>' }] }),
    question('q1', 'Plain?', ['Yes', 'No'], {}),
  ), blobs);
  assert.equal(f.el('ask-blocks').querySelector('img') === null, true);
  assert.match(f.el('ask-svg-unavailable').textContent, /can.t be previewed/);
  assert.equal(f.el('ask-block-label').textContent, 'Plan <i>A</i>');
  assert.equal(f.el('ask-block-label').querySelector('i') === null, true);
  assert.equal(f.w.document.querySelectorAll('[data-testid="ask-blocks"]').length, 1, 'only the question with a picture has one');
});

test('a picture follows its question across a replay and is bounded to four', async t => {
  const six = Array.from({ length: 6 }, (_, index) => ({ type: 'svg', svg: SVG, label: `Picture ${index}` }));
  const request = form(question('q0', 'Which?', ['A', 'B'], {}, { blocks: six }));
  let seen;
  const f = await fixture(t, request, w => { seen = blobs(w); });
  assert.equal(f.el('ask-blocks').querySelectorAll('figure').length, 4);
  await f.disconnect();
  await f.replay([request]);
  assert.equal(f.el('ask-blocks').querySelectorAll('figure').length, 4);
  assert.equal(seen.live.size <= 4, true, 'blob URLs are released when the pictures go');
});

test('a permission says so, names its call and opens the plan without answering', async t => {
  const f = await fixture(t, {
    id: 'p1', method: 'select', title: 'Approve plan "Ship it"?', options: ['Approve and execute', 'Refine plan'],
    approval: true, toolCallId: 'active-ask', planFilePath: '/a/local/PLAN.md',
  });
  const sheet = f.el('extension-dialog');
  assert.match(sheet.textContent, /Review plan/);
  assert.equal(f.el('extension-dialog-source').textContent, 'Ask');
  await f.click('extension-dialog-open-plan');
  assert.deepEqual(plain(f.w.fixture.opened), ['local://PLAN.md']);
  assert.equal(f.requests.length, 0, 'reading the plan is not an answer');
  await f.replay([{
    id: 'p2', method: 'select', title: 'Allow tool: bash\nCommand: echo `date`\nls', approval: true,
    options: ['Approve Directory: src', 'Always Approve Directory: src', 'Approve Once', 'Deny'],
  }]);
  assert.match(f.el('extension-dialog').textContent, /Permission needed.*Allow tool: bash/);
  assert.equal(f.el('extension-dialog-command').textContent, 'echo `date`\nls');
  assert.deepEqual([...f.w.document.querySelectorAll('[data-testid="extension-dialog-option"]')].map(el => el.textContent),
    ['Approve Once', 'Approve Directory: src', 'Always Approve Directory: srcEvery time from now on', 'Deny']);
  assert.equal(f.el('extension-dialog-skip'), null, 'Deny is the one refusal');
  assert.equal(f.el('extension-dialog-open-plan'), null);
});
