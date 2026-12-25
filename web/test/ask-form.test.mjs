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
  const active = id => el('ask-form').querySelector(sel(id));
  const click = id => act(() => el(id).click());
  const type = (node, value) => act(() => {
    const prototype = node.tagName === 'TEXTAREA' ? w.HTMLTextAreaElement.prototype : w.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(node, value);
    node.dispatchEvent(new w.Event('input', { bubbles: true }));
  });
  return { w, act, el, active, click, type, requests: f.requests, disconnect: () => act(f.disconnect), replay: requests => act(() => f.replay(requests)) };
}

const parts = (f, index) => f.w.document.querySelectorAll('[data-testid="extension-dialog-question"]')[index];
const within = (node, id) => node.querySelector(`[data-testid="${id}"]`);

test('projected form defaults are checked, allowed blanks stay blank, and text submits unchanged', async t => {
  const prefill = '  first line\nsecond line  ';
  const request = form(
    question('q0', 'Database?', ['Postgres', 'SQLite'], { required: true, initialOptions: [1] }, { recommended: 0 }),
    question('q1', 'Extras?', ['Auth', 'Cache'], { required: true, allowCustom: true }, { multi: true }),
    question('q2', 'Notes', [], { allowCustom: true, multiline: true, initialText: prefill }),
    question('q3', 'Ship it?', ['Ship', 'Hold'], { card: true }),
  );
  const f = await fixture(t, request);
  const database = parts(f, 0).querySelectorAll('[role="radio"]');
  assert.equal(database[0].getAttribute('aria-checked'), 'false', 'recommendation does not select a value');
  assert.equal(database[1].getAttribute('aria-checked'), 'true');
  assert.equal(within(parts(f, 0), 'extension-dialog-ask-other') === null, true, 'the native select offers no Other');
  assert.match(f.el(next).textContent, /To answer · Extras\?/, 'a required checkbox group is not complete when empty');
  await f.act(() => within(parts(f, 1), 'extension-dialog-ask-option').click());
  assert.equal(within(parts(f, 2), custom).tagName, 'TEXTAREA');
  assert.equal(within(parts(f, 2), custom).value, prefill);
  assert.equal(within(parts(f, 3), 'extension-dialog-ask-other') === null, true, 'an optional card has only its verdicts');
  assert.deepEqual([...parts(f, 3).querySelectorAll('[role="radio"]')].map(button => button.textContent), ['Hold', 'Ship'], 'no is on the left, as omp swipes it');
  await f.act(() => parts(f, 3).querySelector('[role="radio"]').click());
  await f.act(() => parts(f, 3).querySelector('[role="radio"]').click());
  assert.equal(f.el('extension-dialog-facts').textContent, '1 of 4 left blank', 'a second tap takes a verdict back');
  assert.equal(f.requests.length, 0, 'nothing dispatches before Send');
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

test('form captions remain plain text and passwords are masked', async t => {
  const caption = 'Enter the code shown at https://example.invalid/docs <archive>';
  const f = await fixture(t, form(
    question('q0', caption, [], { required: true, allowCustom: true, secret: true }),
    question('q1', 'Comments', [], { allowCustom: true }),
  ));
  assert.match(f.el('extension-dialog-question').textContent, /<archive>/);
  assert.equal(f.el('extension-dialog-question').querySelector('a, archive') === null, true);
  const input = f.el(custom);
  assert.equal(input.type, 'password');
  await f.type(input, ' synthetic value ');
  assert.doesNotMatch(f.el('extension-dialog').textContent, /synthetic value/);
  await f.click(submit);
  assert.equal(f.requests[0].response.answers[0].customInput, ' synthetic value ');
});

const words = (text, style = {}) => ({ text, ...style });
const says = (...spans) => ({ type: 'text', spans });

/** The question this sheet was rebuilt for: the phone showed "Is it on?" and its answers, and nothing else. */
test('everything the agent wrote around its questions is on the page, in its order', async t => {
  const request = { ...form(
    question('q0', 'Is it on?', [
      { label: "It's on now" },
      { label: "I can't right now", title: [words("I can't "), words('right now', { italic: true })], blocks: [says(words('Nothing is lost.'))], before: [says(words('Or:'))] },
      { label: 'Never', disabled: true },
    ], { allowCustom: true, initialOptions: [0] }, {
      recommended: 0,
      before: [
        says(words('This computer is paired, but '), words('Wireless debugging is off', { bold: true }), words('.')),
        { type: 'list', ordered: true, start: 2, items: [[says(words('Open '), words('Settings', { code: true }))], [says(words('Turn it on'))]] },
      ],
      blocks: [{ type: 'table', rows: [[{ head: true, blocks: [says(words('Plan'))] }], [{ blocks: [says(words('Small'))] }]] }, { type: 'code', lang: 'diff', text: '-old\n+new' }],
      after: [says(words('No code is needed.'))],
    }),
    question('q1', 'When?', [], { allowCustom: true, kind: 'date', placeholder: 'Any day', min: '2026-01-01' }),
  ), after: [{ type: 'missing', label: 'Floor plan' }, { type: 'image', src: 'https://example.invalid/a.png', alt: 'The switch' }, { type: 'future', text: 'From a newer computer' }] };
  const f = await fixture(t, request);
  const text = f.el('ask-form').textContent;
  let at = -1;
  for (const piece of ['Wireless debugging is off', 'Settings', 'Turn it on', 'Is it on?', 'Plan', 'Small', '-old', '+new', "It's on now", 'Recommended', 'Or:', "I can't right now", 'Nothing is lost.', 'Never', 'Not available', 'No code is needed.', 'When?', 'At least 2026-01-01', 'Floor plan', 'The switch', 'From a newer computer']) {
    const found = text.indexOf(piece, at + 1);
    assert.ok(found > at, `${piece} is missing or out of order in ${text}`);
    at = found;
  }
  assert.equal(f.el('ask-form').querySelector('strong').textContent, 'Wireless debugging is off');
  assert.equal(f.el('ask-form').querySelector('ol').start, 2);
  assert.equal(parts(f, 0).querySelectorAll('[role="radio"]')[2].disabled, true);
  assert.equal(within(parts(f, 1), custom).type, 'date');
  await f.act(() => { f.el('ask-form').querySelectorAll('[data-testid="ask-content"]').forEach(node => node.click()); });
  await f.click(submit);
  assert.deepEqual(plain(f.requests[0].response).answers[0], { id: 'q0', selectedOptions: ["I can't right now"] }, 'the words under a choice belong to it; no others answer');
});

test('an address opens where it leads: the browser, the computer\'s page, or a file', async t => {
  const f = await fixture(t, form(question('q0', 'Did it accept the PIN?', ['Yes', 'No'], {}, { before: [
    says(words('Open https://example.invalid/link, or '), words('the PIN page', { href: 'https://localhost:47990/pin' }), words(' and see '), words('out/sheet.png', { code: true }), words(' or '), words('run it.js', { code: true })),
    says(words('Never this', { href: 'javascript:alert(1)' }), words('the guide', { href: 'https://example.invalid/guide' })),
  ] })));
  const links = [...f.el('ask-form').querySelectorAll('a')];
  assert.deepEqual(links.map(link => [link.textContent, link.getAttribute('href')]), [['https://example.invalid/link', 'https://example.invalid/link'], ['the guide', 'https://example.invalid/guide']]);
  assert.ok(links.every(link => link.target === '_blank' && link.rel === 'noopener noreferrer'));
  assert.equal(f.el('page-link').textContent, 'the PIN page', 'localhost is the computer, not the phone');
  assert.ok([...f.el('ask-form').querySelectorAll('code button')].some(button => button.textContent === 'out/sheet.png'));
  assert.equal(f.el('ask-form').querySelectorAll('code button').length, 1);
});

test('a long list is searched, and one checkbox is not asked twice', async t => {
  const cities = Array.from({ length: 9 }, (_, index) => ({ label: `City ${index}`, group: index < 5 ? 'North' : 'South' }));
  const f = await fixture(t, form(
    question('q0', 'Region', cities, { select: true }),
    question('q1', 'Write tests', ['Write tests'], {}, { multi: true }),
  ));
  assert.match(f.el('ask-list').textContent, /North.*City 4.*South.*City 5/);
  await f.type(f.el('ask-list-search'), 'south');
  const rows = [...f.el('ask-list').querySelectorAll('[role="radio"]')];
  assert.deepEqual(rows.map(row => row.textContent), ['City 5', 'City 6', 'City 7', 'City 8']);
  await f.act(() => rows[1].click());
  assert.equal(f.el('ask-list-picked').textContent, 'Picked: City 6 · 9 to choose from');
  assert.equal(parts(f, 1).querySelector('.sr-only').textContent, 'Write tests');
  await f.click(submit);
  assert.deepEqual(plain(f.requests[0].response).answers, [{ id: 'q0', selectedOptions: ['City 6'] }, { id: 'q1', selectedOptions: [] }]);
});

test('a text field says nothing about lists, and an untouched deck is not sent by its first tap', async t => {
  const f = await fixture(t, form(
    question('q0', 'Fix the badge?', ['Fix', 'Ignore'], { card: true }),
    question('q1', 'Fix the query?', ['Fix', 'Ignore'], { card: true }),
    question('q2', 'Notes', [], { allowCustom: true }),
  ));
  assert.doesNotMatch(f.el('extension-dialog').textContent, /in the list/);
  assert.equal(f.el(submit) === null, true, 'nothing is judged yet');
  const next = f.el('extension-dialog').querySelector('[data-step="answer"]');
  assert.match(next.textContent, /To answer.*Fix the badge/);
  await f.act(() => next.click());
  assert.equal(f.el(submit).textContent, 'Send without answers', 'once said, it can be left open on purpose');
});

test('a refused answer says why beside Send, until it is put right', async t => {
  const f = await fixture(t, form(question('q0', 'Replicas', [], { allowCustom: true, kind: 'number', initialText: '9' })));
  await f.click(submit);
  await f.act(() => f.requests[0].reject(Object.assign(new Error('Replicas: must be at most 5.'), { status: 400 })));
  const error = f.el('extension-dialog-error');
  assert.match(error.textContent, /at most 5/);
  assert.equal(f.el('ask-form').contains(error), false, 'it is not over a long question, off the screen');
  await f.type(f.active(custom), '3');
  assert.equal(f.el('extension-dialog-error') === null, true);
  await f.click(submit);
  assert.equal(plain(f.requests[1].response).answers[0].customInput, '3');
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
  const blocks = f.el('ask-content');
  assert.equal(blocks.querySelectorAll('figure').length, 1, 'unknown and empty blocks are ignored');
  const image = blocks.querySelector('img');
  await f.act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  assert.equal(image.getAttribute('alt'), label);
  assert.match(image.getAttribute('src'), /^blob:synthetic\//);
  assert.equal(seen.made[0].blob.type, 'image/svg+xml');
  assert.match(await seen.made[0].blob.text(), /^<svg [^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.equal(blocks.querySelector('svg, circle, b, a, script') === null, true, 'the SVG never becomes page markup');
  assert.equal(f.el('ask-caption').textContent, label);
  assert.equal(f.el('ask-caption').children.length, 0, 'a label is text, not markup or a link');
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
  assert.equal(f.el('ask-form').querySelector('img') === null, true);
  assert.match(f.el('ask-svg-unavailable').textContent, /can.t be previewed/);
  assert.equal(f.el('ask-caption').textContent, 'Plan <i>A</i>');
  assert.equal(f.el('ask-caption').querySelector('i') === null, true);
  assert.equal(f.w.document.querySelectorAll('[data-testid="ask-content"]').length, 1, 'only the question with a picture has one');
});

test('pictures follow their question across a replay, and none is left out', async t => {
  const six = Array.from({ length: 6 }, (_, index) => ({ type: 'svg', svg: SVG, label: `Picture ${index}` }));
  const request = form(question('q0', 'Which?', ['A', 'B'], {}, { blocks: six }));
  let seen;
  const f = await fixture(t, request, w => { seen = blobs(w); });
  assert.equal(f.el('ask-form').querySelectorAll('figure').length, 6);
  await f.disconnect();
  await f.replay([request]);
  assert.equal(f.el('ask-form').querySelectorAll('figure').length, 6);
  assert.equal(seen.live.size <= 6, true, 'blob URLs are released when the pictures go');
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
  assert.equal(f.el('extension-dialog-skip') === null, true, 'Deny is the one refusal');
  assert.equal(f.el('extension-dialog-open-plan') === null, true);
});
