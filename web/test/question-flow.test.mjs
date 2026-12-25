import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';
const require = createRequire(resolve(root, 'web/package.json'));
const code = await bundleDomFixture(`
 import {createElement as h,act} from ${JSON.stringify(require.resolve('react'))};
 import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
 import {ExtensionDialogSheet} from ${JSON.stringify(resolve(root, 'web/src/app/chat/ExtensionDialogSheet.tsx'))};
 import {createOmpStore} from ${JSON.stringify(resolve(root, 'web/src/runtime/omp-store.ts'))};
 import {reduceExtensionUiRequest,reduceExtensionDialogSnapshot,EMPTY_EXTENSION_DIALOGS} from ${JSON.stringify(resolve(root, 'web/src/runtime/extension-dialogs.ts'))};
 const store=createOmpStore(),requests=[];
 const controller={getStore:()=>store,answerExtensionDialog:(id,response,path)=>new Promise((resolve,reject)=>requests.push({id,response,path,resolve,reject}))};
 let mountedRoot;
 const snapshot=requests=>store.getState().setExtensionDialogs(state=>reduceExtensionDialogSnapshot(state,{type:'extension_dialog_snapshot',requests},Date.now()));
 window.fixture={act,requests,store,snapshot,show:(path,request)=>store.setState({sessionPath:path,extensionDialogs:reduceExtensionUiRequest(EMPTY_EXTENSION_DIALOGS,request,0)}),replaceController:()=>mountedRoot.render(h(ExtensionDialogSheet,{controller:{...controller}})),mount(){mountedRoot=createRoot(document.getElementById('root'));mountedRoot.render(h(ExtensionDialogSheet,{controller}));return ()=>mountedRoot.unmount()}};
`);
const ask = (extra = {}) => ({ id: 'ask', method: 'ask', questions: [{ id: 'q', question: 'Optional extras?', multi: true, options: [{ label: 'Auth', description: 'Sign in', preview: 'Example:\n  signIn(user)\n'.repeat(20) }, { label: 'Cache' }] }], ...extra });
async function fixture(t, request = ask()) {
 const dom = createDomFixture(code), w = dom.window, { act, requests, store } = w.fixture; let unmount;
 w.Element.prototype.getAnimations = () => []; w.Element.prototype.scrollIntoView = () => { };
 await act(async () => { w.fixture.show('/a', request); unmount = w.fixture.mount() });
 t.after(async () => { try { await act(async () => unmount()); assert.deepEqual(dom.blocked, []) } finally { dom.close() } });
 const el = id => w.document.querySelector(`[data-testid="${id}"]`);
 return { w, act, requests, store, el, click: id => act(async () => el(id).click()), show: (path, request) => act(async () => w.fixture.show(path, request)), type: (id, value) => act(async () => { const input = el(id); Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, 'value').set.call(input, value); input.dispatchEvent(new w.Event('input', { bubbles: true })) }) };
}
test('multi-select can deliberately submit none; toggling the last choice off remains valid', async t => {
 const f = await fixture(t); assert.equal(f.el('extension-dialog-submit').disabled, false);
 await f.click('extension-dialog-ask-option'); await f.click('extension-dialog-ask-option');
 assert.equal(f.el('extension-dialog-ask-option').getAttribute('aria-checked'), 'false');
 await f.act(async () => { f.el('extension-dialog-submit').click(); f.el('extension-dialog-submit').click() });
 assert.equal(f.requests.length, 1); assert.equal(JSON.stringify(f.requests[0].response), JSON.stringify({ answers: [{ id: 'q', selectedOptions: [] }] }));
});
test('single-choice still requires one choice or custom text', async t => {
 const f = await fixture(t, ask({ questions: [{ ...ask().questions[0], multi: false }] })); assert.equal(f.el('extension-dialog-submit') === null, true);
 assert.equal(f.el('extension-dialog-next').dataset.step, 'answer'); assert.equal(f.el('extension-dialog-next').textContent, 'Choose an answer');
 await f.click('extension-dialog-next'); assert.equal(f.requests.length, 0); assert.equal(f.el('extension-dialog-submit') === null, true, 'being reminded of it does not answer it');
 await f.click('extension-dialog-ask-other'); await f.type('extension-dialog-ask-custom', 'Other'); assert.equal(f.el('extension-dialog-submit').disabled, false);
});
test('a question left open is asked for once, and can then be sent open', async t => {
 const f = await fixture(t, ask({ questions: [{ id: 'q', question: 'Did it work?', multi: false, options: [{ label: 'Yes' }, { label: 'No' }], form: { required: false, allowCustom: true } }] }));
 assert.equal(f.el('extension-dialog-submit') === null, true);
 await f.click('extension-dialog-next'); assert.equal(f.requests.length, 0);
 assert.equal(f.el('extension-dialog-submit').textContent.trim(), 'Send without an answer');
 await f.click('extension-dialog-ask-option'); assert.equal(f.el('extension-dialog-submit').textContent.trim(), 'Send answer');
});
test('in a long question the words that ask stand out, and name it on the button', async t => {
 const lead = 'I found seven projects. Deleting one is permanent, and one of them, "Play Console 2.0", may be linked to apps you have published.';
 const f = await fixture(t, ask({ questions: [{ id: 'q', question: lead + ' How should I proceed?', multi: false, options: [{ label: 'Keep all' }] }] }));
 const [before, key] = f.w.document.querySelectorAll('[data-ask-title] > p');
 assert.equal(before.textContent.trim(), lead); assert.equal(key.textContent, 'How should I proceed?'); assert.match(key.className, /font-semibold/);
});
test('tapping the picked answer keeps it: the recommended one comes picked', async t => {
 const f = await fixture(t, ask({ questions: [{ id: 'q', question: 'Is it on?', multi: false, recommended: 0, options: [{ label: 'Yes' }, { label: 'No' }], form: { required: false, allowCustom: true, initialOptions: [0] } }] }));
 assert.match(f.el('extension-dialog-ask-option').textContent, /Recommended/);
 await f.click('extension-dialog-ask-option'); await f.click('extension-dialog-submit');
 assert.equal(JSON.stringify(f.requests[0].response), JSON.stringify({ answers: [{ id: 'q', selectedOptions: ['Yes'] }] }));
});
test('opening supplied preview neither selects nor submits and works while sending', async t => {
 const f = await fixture(t); const details = f.el('extension-option-preview');
 await f.act(async () => details.querySelector('summary').click()); assert.equal(details.open, true); assert.ok(details.textContent.includes('signIn(user)'));
 assert.equal(f.el('extension-dialog-ask-option').getAttribute('aria-checked'), 'false'); assert.equal(f.requests.length, 0);
 await f.click('extension-dialog-submit'); await f.act(async () => details.querySelector('summary').click()); assert.equal(details.open, false); assert.equal(f.requests.length, 1);
});
test('ask cancellation is a quiet, confirmed Stop turn; declining an unrelated input only skips it', async t => {
 const f = await fixture(t); assert.equal(f.el('extension-dialog-stop').textContent.trim(), 'Stop turn'); assert.equal(f.el('extension-dialog-skip') === null, true);
 await f.click('extension-dialog-stop'); assert.equal(f.requests.length, 0, 'the first tap only asks');
 await f.click('extension-dialog-stop-confirm'); assert.equal(f.requests[0].response.cancelled, true);
 await f.show('/a', { id: 'input', method: 'input', title: 'Extension prompt' }); assert.equal(f.el('extension-dialog-skip').textContent.trim(), 'Skip question'); assert.equal(f.el('extension-dialog-stop') === null, true);
});
const askRunning = [{ id: 'u', role: 'user', text: 'go', parts: [] }, { id: 'a', role: 'assistant', text: '', parts: [{ kind: 'tool', callId: 'c', name: 'ask', args: {}, state: 'running' }] }];
test('a select raised by a running ask form needs a confirmed Stop turn; without one it says Skip question', async t => {
 const select = { id: 's', method: 'select', title: 'Pick one', options: ['A', 'B'] };
 const f = await fixture(t, select); assert.equal(f.el('extension-dialog-skip').textContent.trim(), 'Skip question'); assert.equal(f.el('extension-dialog-stop') === null, true);
 // omp ends the message carrying the call only later: the running ask is still in streamingMessage.
 await f.act(async () => f.store.setState({ messages: askRunning.slice(0, 1), streamingMessage: askRunning[1] }));
 assert.equal(f.el('extension-dialog-stop').textContent.trim(), 'Stop turn');
 await f.act(async () => f.store.setState({ messages: askRunning, streamingMessage: null }));
 assert.equal(f.el('extension-dialog-stop').textContent.trim(), 'Stop turn'); assert.equal(f.el('extension-dialog-skip') === null, true);
 await f.click('extension-dialog-stop'); assert.equal(f.requests.length, 0, 'the first tap only asks');
 await f.click('extension-dialog-stop-confirm'); assert.equal(f.requests[0].response.cancelled, true);
});
test('a checkbox select shows host ticks and a separate action sends the exact glyph-prefixed label', async t => {
 const done = '\uF00C Done selecting';
 const f = await fixture(t, { id: 'c', method: 'select', title: 'Which?', options: ['Auth', 'Cache', 'Other (type your own)', done], selectionMarker: 'checkbox', checkedIndices: [1], markableCount: 2 });
 const boxes = [...f.w.document.querySelectorAll('[data-testid="extension-dialog-option"]')];
 assert.deepEqual(boxes.map(b => b.getAttribute('role')), ['checkbox', 'checkbox']);
 assert.deepEqual(boxes.map(b => b.getAttribute('aria-checked')), ['false', 'true']);
 const actions = [...f.w.document.querySelectorAll('[data-testid="extension-dialog-action"]')];
 assert.deepEqual(actions.map(a => a.textContent.trim()), ['Other (type your own)', 'Done selecting']);
 await f.act(async () => boxes[0].click()); assert.equal(f.requests[0].response.value, 'Auth');
 await f.act(async () => f.requests[0].resolve());
 await f.show('/a', { id: 'c2', method: 'select', title: 'Which?', options: ['Auth', done], selectionMarker: 'checkbox', checkedIndices: [], markableCount: 1 });
 await f.act(async () => f.w.document.querySelector('[data-testid="extension-dialog-action"]').click()); assert.equal(f.requests.at(-1).response.value, done);
});

test('a hinted select row scrolls into view and takes focus without choosing or sending it', async t => {
 const f = await fixture(t, { id: 'plain', method: 'select', title: 'Pick one', options: ['A', 'B'] });
 const scrolled = [];
 f.w.Element.prototype.scrollIntoView = function() { scrolled.push(this); };
 await f.show('/a', { id: 'hinted', method: 'select', title: 'Pick one', options: ['A', 'B'], initialIndex: 1 });
 await f.act(async () => new Promise(resolve => f.w.requestAnimationFrame(resolve)));
 const buttons = [...f.w.document.querySelectorAll('[data-testid="extension-dialog-option"]')];
 assert.equal(f.w.document.activeElement, buttons[1]);
 assert.equal(scrolled.at(-1), buttons[1]);
 assert.equal(f.requests.length, 0);
 await f.act(async () => buttons[0].click());
 assert.equal(f.requests[0].response.value, 'A');
});
test('a blank input may be left blank explicitly; Enter on a blank box does nothing', async t => {
 const f = await fixture(t, { id: 'i', method: 'input', title: 'Optional note' });
 const send = f.el('extension-dialog-send'); assert.equal(send.textContent.trim(), 'Leave blank'); assert.equal(send.disabled, false);
 await f.act(async () => f.el('extension-dialog-input').dispatchEvent(new f.w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))); assert.equal(f.requests.length, 0);
 await f.click('extension-dialog-send'); assert.equal(f.requests[0].response.value, '');
 const g = await fixture(t, { id: 'i2', method: 'input', title: 'Note' }); await g.type('extension-dialog-input', 'Hello'); assert.equal(g.el('extension-dialog-send').textContent.trim(), 'Send');
});
test('a secret input is masked and still sends what was typed', async t => {
 const f = await fixture(t, { id: 'k', method: 'input', title: 'API key', secret: true });
 assert.equal(f.el('extension-dialog-input').getAttribute('type'), 'password');
 await f.type('extension-dialog-input', 'sk-123'); await f.click('extension-dialog-send'); assert.equal(f.requests[0].response.value, 'sk-123');
 const g = await fixture(t, { id: 'n', method: 'input', title: 'Name' }); assert.equal(g.el('extension-dialog-input').getAttribute('type'), 'text');
});
test('hide/reopen and session round-trip keep the draft; stale failure cannot alter another owner', async t => {
 const request = { id: 'reused', method: 'input', title: 'Type an answer' }, f = await fixture(t, request); await f.type('extension-dialog-input', 'Keep this');
 await f.click('sheet-close'); await f.act(async () => f.w.dispatchEvent(new f.w.Event('extension-dialog:show'))); assert.equal(f.el('extension-dialog-input').value, 'Keep this');
 await f.click('extension-dialog-send'); await f.show('/b', request); await f.type('extension-dialog-input', 'Other owner');
 await f.act(async () => f.requests[0].reject(Object.assign(new Error('refused old answer'), { status: 400 })));
 assert.equal(f.el('extension-dialog-input').value, 'Other owner'); assert.equal(f.el('extension-dialog-error') === null, true);
 await f.show('/a', request); assert.equal(f.el('extension-dialog-input').value, 'Keep this'); assert.match(f.el('extension-dialog-error').textContent, /refused old answer/i); assert.equal(f.el('extension-dialog-send').disabled, false);
});
test('uncertain send preserves the draft but never enables duplicate dispatch', async t => {
 const f = await fixture(t, { id: 'input', method: 'input', title: 'Answer' }); await f.type('extension-dialog-input', 'Exact draft'); await f.click('extension-dialog-send');
 await f.act(async () => f.requests[0].reject(new Error('Network lost'))); assert.equal(f.el('extension-dialog-input').value, 'Exact draft'); assert.equal(f.el('extension-dialog-send').disabled, true);
 await f.click('sheet-close'); await f.act(async () => f.w.dispatchEvent(new f.w.Event('extension-dialog:show'))); await f.click('extension-dialog-send'); assert.equal(f.requests.length, 1);
});
test('a handed-off answer closes the sheet, leaves no waiting pill and cannot be submitted twice', async t => {
 const f = await fixture(t, { id: 'native', method: 'input', title: 'Answer' }); await f.type('extension-dialog-input', 'Sent once'); await f.click('extension-dialog-send');
 await f.act(async () => f.requests[0].resolve({ ok: true })); assert.equal(f.store.getState().extensionDialogs.pending.length, 1, 'omp has not closed it yet');
 assert.equal(f.el('extension-dialog') === null, true); assert.equal(f.el('extension-dialog-reopen') === null, true);
 await f.act(async () => f.w.dispatchEvent(new f.w.Event('extension-dialog:show'))); assert.equal(f.el('extension-dialog') === null, true); assert.equal(f.requests.length, 1);
});
test('mid-form the sheet stays on the field just answered, never an earlier one, and drops when the ask ends', async t => {
 const f = await fixture(t, { id: 'f1', method: 'select', title: 'Which database?', options: ['SQLite', 'Postgres'] });
 await f.act(async () => f.store.setState({ messages: askRunning }));
 await f.act(async () => f.w.document.querySelector('[data-testid="extension-dialog-option"]').click()); await f.act(async () => f.requests[0].resolve({ ok: true }));
 await f.act(async () => f.store.getState().setExtensionDialogs(state => ({ ...state, pending: [...state.pending, { id: 'f2', method: 'input', title: 'Notes', expiresAt: null }] })));
 await f.click('extension-dialog-send'); await f.act(async () => f.requests[1].resolve({ ok: true }));
 // Both fields are handed off; omp is still finishing the ask.
 assert.match(f.el('extension-dialog').textContent, /Notes/); assert.doesNotMatch(f.el('extension-dialog').textContent, /Which database/);
 assert.match(f.el('extension-dialog').textContent, /Answer sent\./);
 await f.act(async () => f.store.setState({ messages: [askRunning[0], { ...askRunning[1], parts: [{ ...askRunning[1].parts[0], state: 'ok' }] }] }));
 assert.equal(f.el('extension-dialog') === null, true);
});
test('a retained handoff does not block a different unsent extension dialog', async t => {
 const f = await fixture(t, { id: 'first', method: 'input', title: 'First' }); await f.type('extension-dialog-input', 'First answer'); await f.click('extension-dialog-send'); await f.act(async () => f.requests[0].resolve({ ok: true }));
 await f.act(async () => f.store.getState().setExtensionDialogs(state => ({ ...state, pending: [...state.pending, { id: 'next', method: 'input', title: 'Next', expiresAt: null }] })));
 assert.equal(f.el('extension-dialog-input').value, ''); assert.equal(f.el('extension-dialog-input').disabled, false); await f.type('extension-dialog-input', 'Second answer'); await f.click('extension-dialog-send'); assert.equal(f.requests.length, 2); assert.equal(f.requests[1].id, 'next');
});
test('replacing credentials clears retained native drafts and fences old completion', async t => {
 const f = await fixture(t, { id: 'same', method: 'input', title: 'Answer' }); await f.type('extension-dialog-input', 'Private old draft'); await f.click('extension-dialog-send');
 await f.act(async () => f.w.fixture.replaceController()); assert.equal(f.el('extension-dialog-input').value, ''); assert.equal(f.el('extension-dialog-input').disabled, false); await f.type('extension-dialog-input', 'New owner draft'); assert.equal(f.el('extension-dialog-send').disabled, false);
 await f.act(async () => f.requests[0].resolve({ ok: true })); assert.equal(f.el('extension-dialog-input').value, 'New owner draft'); assert.equal(f.el('extension-dialog-send').disabled, false);
});
test('native retained editors are bounded without evicting drafts; exact closure releases capacity', async t => {
 const request = { id: 'retained', method: 'input', title: 'Answer' }, f = await fixture(t, request);
 for (let i = 0; i < 64; i++) { await f.show('/owner/' + i, request); await f.type('extension-dialog-input', 'Draft ' + i); }
 await f.show('/overflow', request); assert.ok(f.el('extension-dialog-capacity')); assert.equal(f.el('extension-dialog-input').disabled, true);
 await f.show('/owner/0', request); assert.equal(f.el('extension-dialog-input').value, 'Draft 0'); assert.equal(f.el('extension-dialog-input').disabled, false);
 await f.act(async () => f.store.getState().setExtensionDialogs(() => ({ pending: [], closed: ['retained'] })));
 await f.show('/overflow', request); assert.equal(f.el('extension-dialog-capacity') === null, true); assert.equal(f.el('extension-dialog-input').disabled, false); await f.type('extension-dialog-input', 'New draft');
 await f.show('/owner/63', request); assert.equal(f.el('extension-dialog-input').value, 'Draft 63');
});
test('native authoritative closure prevents an old completion recreating a retired attempt', async t => {
 const request = { id: 'reused', method: 'input', title: 'Answer' }, f = await fixture(t, request); await f.type('extension-dialog-input', 'Old draft'); await f.click('extension-dialog-send');
 await f.act(async () => f.store.getState().setExtensionDialogs(() => ({ pending: [], closed: ['reused'] })));
 await f.show('/a', request); assert.equal(f.el('extension-dialog-input').value, ''); await f.type('extension-dialog-input', 'Replacement draft');
 await f.act(async () => f.requests[0].reject(Object.assign(new Error('Old refusal'), { status: 400 })));
 assert.equal(f.el('extension-dialog-input').value, 'Replacement draft'); assert.equal(f.el('extension-dialog-error') === null, true); assert.equal(f.el('extension-dialog-send').disabled, false);
});

test('same-socket snapshots keep exact ask drafts and handoffs until authoritative closure', async t => {
 const request = ask(), f = await fixture(t, request);
 await f.click('extension-dialog-ask-option');
 await f.click('extension-dialog-ask-other'); await f.type('extension-dialog-ask-custom', '  Keep this answer\nexactly  ');
 await f.act(async () => f.w.fixture.snapshot([request]));
 assert.equal(f.el('extension-dialog-ask-option').getAttribute('aria-checked'), 'true');
 // Input controls normalise line breaks, but snapshot replacement must not alter the retained value.
 const retained = f.el('extension-dialog-ask-custom').value;
 assert.equal(retained.includes('Keep this answer'), true);
 await f.click('extension-dialog-submit');
 await f.act(async () => f.requests[0].resolve({ ok: true }));
 await f.act(async () => f.w.fixture.snapshot([{ ...request, pulseDelivery: 'handoff' }]));
 assert.equal(f.el('extension-dialog') === null, true, 'a handed-off ask is answered; the sheet is gone');
 await f.act(async () => f.w.fixture.snapshot([]));
 assert.equal(f.el('extension-dialog') === null, true);
 assert.equal(f.store.getState().extensionDialogs.closed.includes('ask'), true);
 assert.equal(f.requests.length, 1);
});

test('several questions stand on one page, and are sent together with one tap', async t => {
 const one = { id: 'db', question: 'Database?', multi: false, options: [{ label: 'SQLite' }, { label: 'Postgres' }] };
 const two = { id: 'extras', question: 'Extras?', multi: true, options: [{ label: 'Auth' }] };
 const f = await fixture(t, ask({ questions: [one, two] }));
 assert.equal(f.w.document.querySelectorAll('[data-testid="extension-dialog-question"]').length, 2);
 assert.match(f.el('extension-dialog-next').textContent, /To answer · Database\?/, 'the button names the one that is open');
 await f.click('extension-dialog-ask-option');
 assert.equal(f.el('extension-dialog-submit').textContent.trim(), 'Send answers');
 assert.equal(f.el('extension-dialog-facts').textContent, '1 of 2 left blank');
 await f.click('extension-dialog-submit');
 assert.equal(JSON.stringify(f.requests[0].response), JSON.stringify({ answers: [{ id: 'db', selectedOptions: ['SQLite'] }, { id: 'extras', selectedOptions: [] }] }));
});
test('what is still below the fold is read before anything is sent', async t => {
 // A page of 1000px with the second question at 700, in a window of 300 that jsdom does not lay out.
 const long = [{ id: 'one', question: 'First?', top: 20, bottom: 200 }, { id: 'two', question: 'Second?', top: 700, bottom: 900 }];
 const f = await fixture(t, ask({ id: 'long', questions: long.map(q => ({ id: q.id, question: q.question, multi: false, options: [{ label: 'Yes' }], form: { required: false, allowCustom: false, initialOptions: [0] } })) }));
 assert.ok(f.el('extension-dialog-submit'), 'without a layout there is nothing to scroll to');
 const scroller = f.el('ask-form').closest('[data-slot="scroll-area-viewport"]');
 let top = 0;
 Object.defineProperties(scroller, { scrollTop: { get: () => top }, scrollHeight: { value: 1000 }, clientHeight: { value: 300 } });
 const box = (from, to) => ({ top: from, bottom: to, height: to - from });
 scroller.getBoundingClientRect = () => box(0, 300);
 scroller.scrollTo = ({ top: to }) => { top = to; scroller.dispatchEvent(new f.w.Event('scroll')); };
 for (const { id, top: from, bottom } of long) for (const part of f.w.document.querySelectorAll(`[data-ask-question="${id}"], [data-ask-question="${id}"] *`)) part.getBoundingClientRect = () => box(from - top, bottom - top);
 await f.act(async () => scroller.dispatchEvent(new f.w.Event('scroll')));
 assert.equal(f.el('extension-dialog-submit') === null, true);
 assert.equal(f.el('extension-dialog-next').dataset.step, 'read'); assert.equal(f.el('extension-dialog-next').textContent.trim(), 'Second?');
 await f.click('extension-dialog-next'); assert.equal(top, 240, 'never further than what was on the screen');
 await f.click('extension-dialog-next'); await f.click('extension-dialog-next');
 assert.equal(top, 688, 'the question stands at the top');
 assert.equal(f.el('extension-dialog-next') === null, true); assert.equal(f.requests.length, 0);
 await f.act(async () => scroller.scrollTo({ top: 0 }));
 assert.ok(f.el('extension-dialog-next'), 'a glance is not having read it');
 await f.act(async () => scroller.scrollTo({ top: 700 })); await f.act(async () => new Promise(done => setTimeout(done, 800)));
 await f.act(async () => scroller.scrollTo({ top: 0 }));
 assert.ok(f.el('extension-dialog-submit'), 'read once, the way back up does not undo it');
});
test('opening Other replaces a single-choice pick instead of hiding it', async t => {
 const f = await fixture(t, ask({ questions: [{ id: 'q', question: 'Pick?', multi: false, options: [{ label: 'A' }, { label: 'B' }] }] }));
 await f.click('extension-dialog-ask-option');
 assert.equal(f.el('extension-dialog-ask-option').getAttribute('aria-checked'), 'true');
 await f.click('extension-dialog-ask-other');
 assert.equal(f.el('extension-dialog-ask-option').getAttribute('aria-checked'), 'false');
 assert.equal(f.el('extension-dialog-submit') === null, true, 'no hidden pick may be submitted');
 await f.type('extension-dialog-ask-custom', 'Mine');
 await f.click('extension-dialog-submit');
 assert.equal(JSON.stringify(f.requests[0].response), JSON.stringify({ answers: [{ id: 'q', selectedOptions: [], customInput: 'Mine' }] }));
});
test('an answer counts only when the finger came down on that same button of the same question', async t => {
 const confirm = (id, title) => ({ id, method: 'confirm', title });
 const f = await fixture(t, confirm('one', 'Delete the branch?'));
 const composer = f.w.document.createElement('textarea'); f.w.document.body.append(composer);
 const finger = (type, on) => { const event = new f.w.Event(type, { bubbles: true, cancelable: true }); event.touches = type === 'touchend' ? [] : [{ clientX: 100, clientY: 700, target: on }]; f.w.document.elementFromPoint = () => on; on.dispatchEvent(event) };
 // The browser clicks what is there when the finger lifts, or a button right beside it.
 const lift = (on, under, given = under) => f.act(async () => { finger('touchend', on); f.w.document.elementFromPoint = () => under; given.dispatchEvent(new f.w.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })) });
 const down = on => f.act(async () => finger('touchstart', on));
 await down(composer); await lift(composer, f.el('extension-dialog-yes'));
 assert.equal(f.requests.length, 0, 'the sheet came up under a thumb on the composer');
 const no = f.el('extension-dialog-no'); await down(no); await lift(no, f.el('extension-dialog-yes'));
 assert.equal(f.requests.length, 0, 'the buttons moved under the finger');
 const yes = f.el('extension-dialog-yes'); await down(yes); await f.show('/a', confirm('two', 'Push to main?'));
 await lift(yes, f.el('extension-dialog-yes'));
 assert.equal(f.requests.length, 0, 'the question was answered on the computer, and the next one had taken its place');
 // Beside the button there is only the sheet, which stays for the next question. Within reach of the finger is this one's.
 const sheet = () => f.el('extension-dialog-yes').closest('[data-sheet-panel]');
 const downBeside = () => f.act(async () => { const yes = f.el('extension-dialog-yes'), on = sheet(); const event = new f.w.Event('touchstart', { bubbles: true }); event.touches = [{ clientX: 100, clientY: 700 }]; f.w.document.elementFromPoint = (x, y) => (y < 700 ? yes : on); on.dispatchEvent(event) });
 await downBeside(); await f.show('/a', confirm('three', 'Tag it?')); await lift(sheet(), sheet(), f.el('extension-dialog-yes'));
 assert.equal(f.requests.length, 0, 'the next question\'s button was not there when the finger came down');
 await f.show('/a', confirm('two', 'Push to main?')); await downBeside(); await lift(sheet(), sheet(), f.el('extension-dialog-yes'));
 assert.equal(JSON.stringify(f.requests.map(r => [r.id, r.response])), JSON.stringify([['two', { confirmed: true }]]), 'right beside the button is on it');
 await f.show('/a', confirm('three', 'Tag it?')); await f.click('extension-dialog-no');
 assert.equal(JSON.stringify(f.requests.at(-1).response), JSON.stringify({ confirmed: false }), 'a key or a screen reader needs no finger');
});
