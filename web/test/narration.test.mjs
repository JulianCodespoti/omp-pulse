import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
const source = path => JSON.stringify(resolve(root, 'web/src', path));
const code = await bundleDomFixture(`
import {createElement as h,act} from ${JSON.stringify(require.resolve('react'))};
import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
import {parseNarration,narrationProgress,narrationSince} from ${source('runtime/narration.ts')};
import {NarrationCard} from ${source('app/chat/Narration.tsx')};
import {useProvideWorkspaceHost} from ${source('app/tools/workspace-host.ts')};
const drafts=[];
const host={controller:{prepareEditorDraft:(path,text)=>{if(path!=='/s/a.jsonl')return false;drafts.push(text);return true}},jumpTo(){},onBranched(){}};
function Host({children}){useProvideWorkspaceHost(host);return children}
async function render(lines){
  const el=document.createElement('div');document.body.append(el);
  const r=createRoot(el);
  const narration=parseNarration(lines);
  await act(async()=>r.render(h(Host,null,h(NarrationCard,{narration}))));
  return el;
}
window.fixture={parseNarration,narrationProgress,narrationSince,render,act,drafts};
`);

const feedbackCode = await bundleDomFixture(`
import {createElement as h,act} from ${JSON.stringify(require.resolve('react'))};
import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
import {ExtensionFeedback} from ${source('app/chat/ExtensionFeedback.tsx')};
const reader={current:null};
async function renderFeedback(feedback){
  const el=document.createElement('div');document.body.append(el);
  await act(async()=>createRoot(el).render(h(ExtensionFeedback,{feedback,reader})));
  return el;
}
window.fixture={renderFeedback,open:()=>act(async()=>reader.current.open())};
`);
const brief = (o = {}) => ({
  goal: 'Make freehand transcripts readable on the phone',
  approach: 'Fold each thought into the step it introduces',
  stages: [
    { text: 'Survey transcripts', status: 'done' },
    { text: 'Build the mockup', status: 'active' },
    { text: 'Old idea', status: 'dropped' },
    { text: 'Ship it', status: 'todo' },
  ],
  now: 'Rendering a real session slice at phone width',
  state: 'working',
  needsYou: null,
  drift: null,
  decisions: [{ at: 100, chose: 'Fold thoughts into steps', over: 'Keeping thoughts as rows' }],
  checks: [{ at: 100, what: 'web typecheck', result: 'pass', detail: 'no errors' }, { at: 200, what: 'web tests', result: 'fail', detail: '1 failing' }],
  updatedAt: 200,
  ...o,
});
const payload = (b, extra = {}) => [JSON.stringify({ v: 1, project: 'omp-pulse-oss', entries: [{ at: b.updatedAt, state: b.state, now: b.now, steps: [], decided: [], checked: null, watch: null, final: false }], brief: b, final: false, session: '/s/a.jsonl', ...extra })];

test('a brief payload parses with its ledgers; an older timeline payload still parses without one', () => {
  const dom = createDomFixture(code);
  try {
    const { parseNarration, narrationProgress, narrationSince } = dom.window.fixture;
    const n = parseNarration(payload(brief()));
    assert.equal(n.brief.goal, 'Make freehand transcripts readable on the phone');
    assert.equal(n.session, '/s/a.jsonl');
    assert.deepEqual({ ...narrationProgress(n.brief), active: narrationProgress(n.brief).active.text }, { index: 1, total: 3, active: 'Build the mockup', done: 1 });
    assert.deepEqual({ ...narrationSince(n.brief, 150) }, { decisions: 0, checks: 1, failed: 1 });
    const legacy = parseNarration([JSON.stringify({ v: 1, project: 'p', entries: [{ at: 1, state: 'working', now: 'old style', steps: ['a'], decided: [], checked: null, watch: null }] })]);
    assert.equal(legacy.brief, null);
    assert.equal(legacy.entries[0].now, 'old style');
    assert.equal(parseNarration(payload(brief({ goal: '' })))?.brief, null, 'a brief without a goal is ignored, the entry still shows');
    assert.equal(parseNarration(['not json']), null);
  } finally {
    dom.close();
  }
});

test('the pill shows the stage in hand, says what is needed when the agent waits, and leaves after a clean finish', async () => {
  const dom = createDomFixture(code);
  try {
    const { render } = dom.window.fixture;
    const pill = (await render(payload(brief()))).querySelector('[data-testid="narration-card"]');
    assert.equal(pill.textContent, 'Build the mockup', 'one line: the stage, no clock, no counters');
    assert.equal(pill.querySelectorAll('[data-testid="narration-segments"] > span').length, 3, 'dropped stages are not drawn');
    assert.match(pill.getAttribute('aria-label'), /Stage 2 of 3\. Build the mockup/);
    const waiting = (await render(payload(brief({ state: 'waiting', needsYou: 'Say whether to restart the daemon now' })))).querySelector('[data-testid="narration-card"]');
    assert.equal(waiting.dataset.state, 'waiting');
    assert.equal(waiting.textContent, 'Needs youSay whether to restart the daemon now');
    const done = await render(payload(brief({ state: 'done' }), { final: true }));
    assert.equal(done.querySelector('[data-testid="narration-card"]'), null, 'a finished run hands over to the reply');
    const askedAtEnd = await render(payload(brief({ state: 'waiting', needsYou: 'Pick option 1 or 2' }), { final: true }));
    assert.ok(askedAtEnd.querySelector('[data-testid="narration-card"]'), 'a question outlives the run');
  } finally {
    dom.close();
  }
});
test('the brief lists stages, decisions with their alternative, and checks; Change prefills the composer', async () => {
  const dom = createDomFixture(code);
  try {
    const { render, act, drafts } = dom.window.fixture;
    const el = await render(payload(brief()));
    await act(async () => el.querySelector('[data-testid="narration-card"]').click());
    const sheet = dom.window.document.querySelector('[data-testid="narration-sheet"]');
    assert.ok(sheet, 'sheet opens');
    const text = sheet.textContent;
    for (const part of ['Goal', 'Make freehand transcripts readable', 'Approach', 'Build the mockup', 'Fold thoughts into steps', 'instead of keeping thoughts as rows', 'web tests', '1 failing']) assert.ok(text.includes(part), part);
    assert.equal(sheet.querySelectorAll('[data-result="fail"]').length, 1);
    const change = [...sheet.querySelectorAll('button')].find(b => b.textContent === 'Change');
    await act(async () => change.click());
    assert.deepEqual([...drafts], ['About your decision: "Fold thoughts into steps". Instead, ']);
  } finally {
    dom.close();
  }
});

test('the narrator footer line from a terminal session is not drawn as a second status', async () => {
  const dom = createDomFixture(feedbackCode);
  try {
    const el = await dom.window.fixture.renderFeedback({ notices: [], statuses: [{ key: 'plain-english', text: 'PE 2/3 Build the mockup' }, { key: 'git', text: 'main' }], widgets: [{ key: 'plain-english', lines: payload(brief()), placement: 'aboveEditor' }] });
    assert.equal(el.querySelectorAll('[data-testid="narration-card"]').length, 1);
    assert.doesNotMatch(el.textContent, /PE 2\/3/);
    assert.doesNotMatch(el.textContent, /main/);
    await dom.window.fixture.open();
    const panel = dom.window.document.querySelector('[data-testid="extension-sheet"]');
    assert.match(panel.textContent, /main/);
    assert.doesNotMatch(panel.textContent, /PE 2\/3/);
  } finally {
    dom.close();
  }
});
