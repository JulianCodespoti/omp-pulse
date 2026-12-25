import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
const react = JSON.stringify(require.resolve('react'));
const sheetPath = JSON.stringify(resolve(root, 'web/src/app/ui/Sheet.tsx'));
const code = await bundleDomFixture(`
import { createElement as h, act } from ${react};
import { createRoot } from ${JSON.stringify(require.resolve('react-dom/client'))};
import { AdvisorRow, ControlsUnavailable, PrewalkPage, parseSpendingCaps, useConversationControls } from ${JSON.stringify(resolve(root, 'web/src/app/chat/ConversationControls.tsx'))};
import { CompactPanel } from ${JSON.stringify(resolve(root, 'web/src/app/chat/CompactSheet.tsx'))};
import { DaemonApi } from ${JSON.stringify(resolve(root, 'web/src/runtime/rpc-client.ts'))};
const status = { advisor: { enabled: false, status: 'Advisor is disabled.' }, prewalk: null, cacheWarming: 'idle' };
const texts = [];
DaemonApi.prototype.getConversationControls = async () => {
  if (window.fixture.outdated) throw Object.assign(new Error('Restart omp there to use these controls.'), { code:'desktop_extension_outdated' });
  return { ...status };
};
DaemonApi.prototype.getAvailableModels = async () => [{ provider:'p', id:'tiny', name:'Tiny' }];
DaemonApi.prototype.getRecentModels = async () => [];
// The prewalk page also shows the omp defaults; none are needed here.
DaemonApi.prototype.fetchJson = async () => ({ ok:true, settings:[] });
DaemonApi.prototype.runCommand = async (path, text) => {
  texts.push(text);
  if (text === '/advisor on') {
    status.advisor = { enabled:true, status:'Advisor setting is enabled, but no model is assigned.' };
    return { output:'Advisor setting enabled, but no model is assigned.', agentInvoked:false };
  }
  if (text === '/advisor off') {
    status.advisor = { enabled:false, status:'Advisor is disabled.' };
    return { output:'Advisor disabled.', agentInvoked:false };
  }
  if (text === '/prewalk off') {
    status.prewalk = null;
    return { output:'Prewalk off: canceled.', agentInvoked:false };
  }
  if (text !== '/prewalk p/tiny') throw new Error('unexpected command ' + text);
  status.prewalk = { target:'p/tiny' };
  return { output:'Prewalk on: switching to p/tiny at the next edit/write.', agentInvoked:false };
};
window.fixture = { act, texts, parseSpendingCaps, mountCompact(controls, onRun, draft) {
  const root = createRoot(document.getElementById('root'));
  root.render(h(CompactPanel, { controls, disabled:false, onRun, draft, onSetAuto() {} }));
  return () => root.unmount();
}, mount(page = true) {
  const root = createRoot(document.getElementById('root'));
  function Controls() {
    const state = useConversationControls('/test/one.jsonl', false);
    // The sheet's index shows the advisor row and the note; the prewalk page is its own view.
    return h('div', null, h(AdvisorRow, { state, sessionPath:'/test/one.jsonl' }), page ? h(PrewalkPage, { state, sessionPath:'/test/one.jsonl' }) : h(ControlsUnavailable, { state }));
  }
  root.render(h(Controls));
  return () => root.unmount();
}};
`, [{
  name: 'conversation-controls-sheet-inline',
  resolveId: (id, importer) => id.endsWith('/ui/Sheet') && /\/(ConversationControls|ModelPicker)\.tsx$/.test(importer ?? '') ? '\0cc-sheet' : null,
  load: (id) => id === '\0cc-sheet' ? `
    import { createElement as h } from ${react};
    export * from ${sheetPath};
    export const BottomSheet = ({ open, testId, title, subHeader, children, footer }) => open ? h('section', { 'data-testid': testId, 'aria-label': title }, subHeader, children, footer) : null;
  ` : null,
}]);

test('spending caps accept decimal USD, a blank, and Warn equal to Stop', () => {
  const dom = createDomFixture(code);
  try {
    const parse = dom.window.fixture.parseSpendingCaps;
    assert.equal(JSON.stringify(parse(' .25 ', '2.50')), '{"ok":true,"caps":{"warnCost":0.25,"maxCost":2.5}}');
    assert.equal(JSON.stringify(parse('', '1.20')), '{"ok":true,"caps":{"warnCost":null,"maxCost":1.2}}');
    assert.equal(parse('0.01', '0.01').ok, true);
    for (const invalid of ['0', '-1', '1e2', '$2', 'NaN', 'Infinity', '1,000', '0xFF']) assert.equal(parse(invalid, '100').ok, false, invalid);
    assert.match(parse('3', '2').error, /can’t be higher/);
  } finally { dom.close(); }
});

test('advisor and prewalk switches show acknowledged owner state and pick target via ModelPicker', async t => {
  const dom = createDomFixture(code);
  const w = dom.window, { act, texts, mount } = w.fixture;
  let unmount;
  await act(async () => { unmount = mount(); });
  t.after(async () => { try { await act(async () => unmount()); assert.deepEqual(dom.blocked, []); } finally { dom.close(); } });
  const switchFor = (id) => w.document.querySelector('#' + id);
  const checked = (id) => switchFor(id).checked;
  assert.equal(checked('session-advisor'), false);
  await act(async () => switchFor('session-advisor').click());
  assert.equal(checked('session-advisor'), true);
  assert.match(w.document.body.textContent, /no model is assigned/);
  await act(async () => switchFor('session-advisor').click());
  assert.equal(checked('session-advisor'), false);
  // Uses shared ModelPicker instead of raw <select> + "Load model catalogue"
  assert.equal(w.document.querySelector('select'), null);
  await act(async () => w.document.querySelector('[data-testid="prewalk-target"]').click());
  await act(async () => w.document.querySelector('[data-testid="model-item"][data-model="p/tiny"]').click());
  await act(async () => switchFor('session-prewalk').click());
  assert.equal(checked('session-prewalk'), true);
  assert.match(w.document.body.textContent, /Switch model after planningTo Tiny/);
  await act(async () => switchFor('session-prewalk').click());
  assert.equal(checked('session-prewalk'), false);
  assert.deepEqual(Array.from(texts), ['/advisor on', '/advisor off', '/prewalk p/tiny', '/prewalk off']);
});

test('the picker keeps focus for summaries but never sends it with Snapcompact or Shake', async t => {
  const dom = createDomFixture(code);
  const w = dom.window, { act, mountCompact } = w.fixture;
  const calls = [];
  let unmount;
  await act(async () => { unmount = mountCompact({ styles: true, shake: true, imageInput: true, enabled: null, busy: false }, (choice) => calls.push(choice), { style: 'auto', focus: 'Keep constraints' }); });
  t.after(async () => { try { await act(async () => unmount()); } finally { dom.close(); } });
  const style = async (value) => {
    await act(async () => w.document.querySelector('[data-testid="compact-style"]').click());
    await act(async () => w.document.querySelector(`[data-testid="compact-style-${value}"]`).click());
  };
  const focus = () => w.document.querySelector('[data-testid="compact-focus"]');
  const click = (name) => act(async () => [...w.document.querySelectorAll('button')].find(b => b.textContent === name).click());
  for (const value of ['auto', 'remote', 'handoff', 'soft']) {
    await style(value);
    assert.equal(focus().value, 'Keep constraints');
  }
  await click('Compact');
  await style('snapcompact');
  assert.equal(focus(), null);
  await click('Compact');
  await style('shake');
  assert.equal(focus(), null);
  await act(async () => w.document.querySelector('[data-testid="compact-shake"]').click());
  await act(async () => w.document.querySelector('[data-testid="compact-shake-images"]').click());
  await click('Shake');
  assert.equal(JSON.stringify(calls), JSON.stringify([{ style: 'soft', focus: 'Keep constraints' }, { style: 'snapcompact' }, { style: 'shake', shake: 'images' }]));
});

test('Snapcompact remains blocked on a text-only model, and an old desktop only offers Auto', async t => {
  const dom = createDomFixture(code);
  const w = dom.window, { act, mountCompact } = w.fixture;
  const calls = [];
  let unmount;
  await act(async () => { unmount = mountCompact({ styles: true, shake: true, imageInput: false, enabled: null, busy: false }, (choice) => calls.push(choice), { style: 'snapcompact' }); });
  t.after(async () => { try { await act(async () => unmount()); } finally { dom.close(); } });
  let button = [...w.document.querySelectorAll('button')].find(b => b.textContent === 'Compact');
  assert.equal(button.disabled, true);
  await act(async () => button.click());
  assert.equal(calls.length, 0);
  await act(async () => { unmount(); unmount = mountCompact({ styles: false, shake: false, desktop: true, imageInput: null, enabled: null, busy: false }, () => { }); });
  await act(async () => w.document.querySelector('[data-testid="compact-style"]').click());
  assert.deepEqual(Array.from(w.document.querySelectorAll('[data-testid^="compact-style-"]'), (el) => el.getAttribute('data-value')), ['auto']);
  assert.match(w.document.body.textContent, /Update the desktop extension to choose a style/);
});

test('an outdated desktop extension hides the controls behind one note and offers no Retry', async t => {
  const dom = createDomFixture(code);
  const w = dom.window, { act, mount } = w.fixture;
  w.fixture.outdated = true;
  let unmount;
  await act(async () => { unmount = mount(false); });
  t.after(async () => { try { await act(async () => unmount()); assert.deepEqual(dom.blocked, []); } finally { dom.close(); } });
  assert.equal(w.document.querySelector('#session-advisor'), null);
  assert.equal(w.document.querySelectorAll('[data-testid="controls-outdated"]').length, 1);
  assert.match(w.document.body.textContent, /Restart omp on your computer/);
  assert.equal([...w.document.querySelectorAll('button')].some(b => b.textContent === 'Retry'), false);
});
