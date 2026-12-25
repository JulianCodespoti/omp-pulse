import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
// Synthetic shapes from tagged OMP results and RPC events (18.10.4–19.1.0).
const code = await bundleDomFixture(`
 import {createElement as h,Fragment,act} from ${JSON.stringify(require.resolve('react'))};
 import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
 import {entriesToTranscript,applyToolResults,mergeToolParts,parseToolImages,parseShellOutcome} from ${JSON.stringify(resolve(root, 'web/src/domain/messages.ts'))};
 import {createOmpStore} from ${JSON.stringify(resolve(root, 'web/src/runtime/omp-store.ts'))};
 import {tellChat} from ${JSON.stringify(resolve(root, 'web/test/support/transcript.mjs'))};
 import {OmpSessionController} from ${JSON.stringify(resolve(root, 'web/src/runtime/omp-session-controller.ts'))};
 import {ToolPart} from ${JSON.stringify(resolve(root, 'web/src/app/parts/ToolPart.tsx'))};
 import {ToolDetail} from ${JSON.stringify(resolve(root, 'web/src/app/parts/ToolSheet.tsx'))};
 import {WorkFold} from ${JSON.stringify(resolve(root, 'web/src/app/parts/WorkFold.tsx'))};
 import {TodoBoard} from ${JSON.stringify(resolve(root, 'web/src/app/parts/tools/TodoTool.tsx'))};
 import {summarizeRun} from ${JSON.stringify(resolve(root, 'web/src/app/parts/run-summary.ts'))};
 import {TasksTab} from ${JSON.stringify(resolve(root, 'web/src/app/tools/TasksTab.tsx'))};
 import {Notices} from ${JSON.stringify(resolve(root, 'web/src/app/Notices.tsx'))};
 import {useProvideWorkspaceHost} from ${JSON.stringify(resolve(root, 'web/src/app/tools/workspace-host.ts'))};
 const controllers=[];
 const path='/synthetic/results';
 function startController(entries){
  const store=createOmpStore();store.getState().beginSession(path);tellChat(store).save(entriesToTranscript(entries).messages);
  const c=new OmpSessionController(store,'synthetic-result-token','http://synthetic.invalid');c.upkeep.stopOfflineTicker();c.chat.path=path;controllers.push(c);
  return c;
 }
 window.fixture={act,entriesToTranscript,applyToolResults,mergeToolParts,parseToolImages,parseShellOutcome,summarizeRun,
  live(entries,events){const c=startController(entries),store=c.getStore();
   for(const event of events)c.live.reduceToolExecution(event);return [...store.getState().messages,...(store.getState().streamingMessage?[store.getState().streamingMessage]:[])];},
  workspace(entries){
   const c=startController(entries),host={controller:c,jumpTo(){},onBranched(){}};
   function HostedPlan(){useProvideWorkspaceHost(host);return h(Fragment,null,h(Notices),h(TasksTab,{sessionPath:path,active:false,focused:false}));}
   const r=createRoot(document.getElementById('root'));r.render(h(HostedPlan));
   return { seed:()=>c.owner.seedQueuedMessages(c.chat.generation,path), frame:(event,sessionState)=>c.frames.handleFrame({type:'event',event,sessionState},c.chat.generation,path), unmount:()=>r.unmount() };
  },
  mount(messages,mode){const r=createRoot(document.getElementById('root'));const part=messages[0].parts.find(p=>p.kind==='tool');
   if(mode==='current'){const store=createOmpStore();store.getState().beginSession('/synthetic/results');tellChat(store).save(messages);
    const host={controller:{getStore:()=>store},jumpTo(){},onBranched(){}};
    function HostedPlan(){useProvideWorkspaceHost(host);return h(TasksTab,{sessionPath:'/synthetic/results',active:false,focused:false});}
    r.render(h(HostedPlan));}
   else r.render(mode==='run'?h(WorkFold,{messages,live:false,toolsLive:false}):mode==='board'?h(TodoBoard,{phases:part.todo})
    :mode==='detail'?h(ToolDetail,{part,live:part.state==='running'})
    :mode==='rail'?h(WorkFold,{messages,live:true,toolsLive:false}):h(ToolPart,{part,live:false}));return r;},
  dispose(){for(const c of controllers)c.dispose();}
 };
`, [{
  // The question itself is read by the daemon (POST /api/ask/read).
  name: 'fixture-daemon', resolveId: (id, importer) => importer?.replaceAll('\\', '/').endsWith('/tools/AskTool.tsx') && id.endsWith('/runtime/rpc-client') ? '\0daemon' : null,
  load: id => id === '\0daemon' ? `export class DaemonApi { async readAsk() { return { questions: [{ id: 'q0', question: 'Which release?', multi: false, options: [{ label: 'Now' }, { label: 'Later' }], before: [{ type: 'text', spans: [{ text: 'The build is ready.' }] }] }] }; } }` : null,
}, { name: 'fixture-import-meta', options(options) { return { ...options, transform: { ...options.transform, define: { ...options.transform?.define, 'import.meta': '{}' } } } } }]);

const call = (name, id = 'call') => ({ type: 'message', id: 'assistant-' + id, timestamp: '2026-10-25T10:00:00Z', message: { role: 'assistant', content: [{ type: 'toolCall', id, name, arguments: { command: 'fixture command' } }] } });
const result = (name, details, output = 'Recorded output', id = 'call', isError = false) => ({ type: 'message', id: 'result-' + id, timestamp: '2026-10-25T10:00:01Z', message: { role: 'toolResult', toolCallId: id, toolName: name, details, isError, content: [{ type: 'text', text: output }] } });
async function fixture(t, entries, mode = 'row', events) {
  const dom = createDomFixture(code), w = dom.window, f = w.fixture; w.Element.prototype.getAnimations = () => [];
  const messages = events ? f.live(entries, events) : f.entriesToTranscript(entries).messages;
  let mounted; await f.act(async () => { mounted = f.mount(messages, mode) });
  t.after(async () => { try { await f.act(async () => mounted.unmount()); f.dispose(); assert.deepEqual(dom.blocked, []) } finally { dom.close() } });
  return { w, f, messages, text: () => w.document.body.textContent, async open() { await f.act(async () => w.document.querySelector('[data-testid="tool-row"]').click()) } };
}
const png = 'iVBORw0KGgo=';
for (const live of [false, true]) test(`generated image slots stay with every originating call (${live ? 'live' : 'history'})`, async t => {
  const details = { imageCount: 2, images: [{ data: png, mimeType: 'image/png' }, { data: '', mimeType: 'image/webp' }] };
  const entries = [call('generate_image', 'one'), result('generate_image', details, 'Generated first', 'one'), call('generate_image', 'two'), result('generate_image', details, 'Generated second', 'two')];
  const events = live ? ['one', 'two'].map(id => ({ type: 'tool_execution_end', toolCallId: id, toolName: 'generate_image', result: { content: [{ type: 'text', text: 'Generated ' + id }], details }, isError: false })) : undefined;
  const f = await fixture(t, live ? entries.filter(e => e.message.role === 'assistant') : entries, 'run', events);
  assert.equal(f.w.document.querySelectorAll('[data-testid="run-photo"]').length, 4);
  assert.equal(f.w.document.querySelectorAll('button[aria-label^="Open image"]').length, 2);
  assert.equal(f.w.document.querySelectorAll('[data-testid="image-tile"]').length, 2);
  const summary = f.f.summarizeRun(f.messages); assert.deepEqual(Array.from(summary.photos, p => p.callId), ['one', 'one', 'two', 'two']);
  assert.equal(f.text().includes(png), false);
});

test('orphan generated results attach across pages and retain unavailable slots through assistant completion', async t => {
  const f = await fixture(t, [call('generate_image')]);
  const transcript = f.f.entriesToTranscript([result('generate_image', { images: [{ data: 'blob:sha256:abcdef123456', mimeType: 'image/png' }, null] })]);
  const applied = f.f.applyToolResults(f.messages, transcript.orphanResults);
  assert.equal(applied.unmatched.length, 0); assert.equal(applied.messages[0].parts[0].images.length, 2);
  assert.equal(applied.messages[0].parts[0].images[1].src, null);
  const merged = f.f.mergeToolParts(f.f.entriesToTranscript([call('generate_image')]).messages[0], applied.messages[0]);
  assert.equal(merged.parts[0].images[0].src, 'blob:sha256:abcdef123456'); assert.equal(merged.parts[0].images[1].src, null);
});

test('live inline image retention is bounded without dropping failed image positions', async t => {
  const f = await fixture(t, [call('generate_image')]);
  const images = f.f.parseToolImages('generate_image', [], { images: [{ data: 'x'.repeat(8 * 1024 * 1024 + 1) }, { data: png, mimeType: 'image/png' }] });
  assert.equal(images.length, 2); assert.equal(images[0].src, null); assert.equal(images[1].src, `data:image/png;base64,${png}`);
});

for (const mode of ['board', 'row', 'current']) for (const live of [false, true]) test(`legacy blocked todos are pending in ${live ? 'live' : 'recorded'} ${mode}`, async t => {
  const phases = [{ name: 'Ship', tasks: [{ content: 'Release', status: 'blocked', blocker: 'Waiting for the signing key' }, { content: 'Document', status: 'pending' }, { content: 'Build', status: 'completed' }] }];
  const events = live ? [{ type: 'tool_execution_end', toolCallId: 'call', toolName: 'todo', result: { content: [{ type: 'text', text: 'Blocked' }], details: { phases } }, isError: false }] : undefined;
  const f = await fixture(t, live ? [call('todo')] : [call('todo'), result('todo', { phases })], mode, events);
  if (mode === 'row') await f.open();// the board lives in the call's sheet
  assert.doesNotMatch(f.text(), /Blocked:|Waiting for the signing key/);
  assert.equal(f.messages[0].parts[0].todo[0].tasks[0].status, 'pending');
  assert.equal(f.w.document.querySelectorAll('[data-status="pending"]').length, 2);
  assert.equal(f.w.document.querySelector('[data-status="blocked"]'), null);
});

for (const [label, details, output, expected] of [
  ['reported code', { exitCode: 23 }, 'Command exited with code 1', 'exit 23'],
  ['timeout', { exitCode: 137, timedOut: true }, 'Command timed out after 5 seconds', 'Timed out'],
  ['cancelled', { cancelled: true }, 'stopped', 'Cancelled'],
  ['native thrown cancellation', undefined, 'partial output\n\n[Command aborted]', 'Cancelled'],
  ['generic failure', undefined, 'could not launch command', 'Exit status unknown'],
  ['missing status', undefined, 'Command failed: missing exit status', 'Exit status unknown'],
  ['stdout JSON is not a status', undefined, '{"exitCode":99,"code":1}', 'Exit status unknown'],
]) for (const live of [false, true]) test(`shell ${label} is honest in ${live ? 'live' : 'recorded'} row and detail`, async t => {
  const entries = [call('bash'), result('bash', details, output, 'call', true)];
  const events = live ? [{ type: 'tool_execution_end', toolCallId: 'call', toolName: 'bash', result: { content: [{ type: 'text', text: output }], details }, isError: true }] : undefined;
  const f = await fixture(t, live ? [entries[0]] : entries, 'row', events);
  assert.equal(f.w.document.querySelector('[data-testid="tool-row"]').textContent.includes(expected), true);
  await f.open(); assert.equal(f.text().includes(expected), true);
  assert.equal(f.w.document.querySelector('[data-testid="tool-row"]').textContent.includes('exit 1'), false);
});

const toolCall = (name, args) => ({
  ...call(name),
  message: { role: 'assistant', content: [{ type: 'toolCall', id: 'call', name, arguments: args }] },
});
const update = (name, details, text = '') => ({
  type: 'tool_execution_update', toolCallId: 'call', toolName: name,
  partialResult: { content: [{ type: 'text', text }], details },
});
const end = (name, details, text = '') => ({
  type: 'tool_execution_end', toolCallId: 'call', toolName: name,
  result: { content: [{ type: 'text', text }], details }, isError: false,
});

// omp v19.1.0 tools/tool-commands.ts: separately recorded shell exit codes;
// the outer shell can recover a failed command.
for (const live of [false, true]) test(`shell tool commands nest in dispatch order (${live ? 'live' : 'saved'})`, async t => {
  const args = { command: 'lsp --help; mcp__workiq_search -j \'{"query":"release"}\' || true' };
  const details = {
    exitCode: 0, toolCommands: [
      { tool: 'lsp', mode: 'help', exitCode: 0 },
      { tool: 'mcp__workiq_search', mode: 'execute', exitCode: 1, tier: 'read', args: { query: 'release' }, inner: {} },
    ]
  };
  const entries = [toolCall('bash', args)];
  const f = await fixture(t, live ? entries : [...entries, result('bash', details, 'No results')], 'row',
    live ? [end('bash', details, 'No results')] : undefined);
  assert.match(f.w.document.querySelector('[data-testid="tool-row"]').textContent, /2 tool commands/);
  await f.open();
  const rows = Array.from(f.w.document.querySelectorAll('[data-testid="bash-tool-command"]'));
  assert.equal(rows.length, 2);
  assert.match(rows[0].textContent, /LSP.*Help.*exit 0/s);
  assert.match(rows[1].textContent, /workiq search.*exit 1/s);
  assert.match(f.text(), /No results/);
});

const buildRun = {
  id: 631274, workflowName: 'Build', branch: 'main', status: 'in_progress',
  jobs: [{
    id: 846338, name: 'Linux', status: 'in_progress', durationSeconds: 72, steps: [
      { number: 1, name: 'Checkout', status: 'completed', conclusion: 'success', durationSeconds: 0 },
      { number: 2, name: 'Compile', status: 'in_progress', durationSeconds: 70 },
      { number: 3, name: 'Upload', status: 'queued' },
    ]
  }],
};
const runWatch = { mode: 'run', state: 'watching', repo: 'owner/project', pollCount: 8, run: buildRun, failedLogs: [] };

function assertWorkflowProgress(f) {
  const job = f.w.document.querySelector('[data-testid="workflow-job"]');
  assert.match(job.querySelector('summary').textContent, /Linux.*1 of 3.*In progress.*1m 12s/s);
  assert.equal(job.open, false);
  job.open = true;
  const steps = Array.from(job.querySelectorAll('[data-testid="workflow-step"]'), row => row.textContent);
  assert.equal(steps.length, 3);
  assert.match(steps[0], /Checkout.*Passed.*0s/s);
  assert.match(steps[1], /Compile.*In progress.*1m 10s/s);
  assert.match(steps[2], /Upload.*Queued/s);
  assert.doesNotMatch(steps[2], /\d+s/);
}

test('GitHub Actions progress expands live steps and keeps both runs on reopen', async t => {
  const live = await fixture(t, [toolCall('github', { op: 'run_watch', run: 631274 })], 'detail',
    [update('github', { watch: runWatch })]);
  assertWorkflowProgress(live);
  const lintRun = {
    id: 631275, workflowName: 'Lint', status: 'completed', conclusion: 'success', jobs: [
      { id: 846339, name: 'Style', conclusion: 'success', steps: [{ number: 1, name: 'Lint', conclusion: 'success' }] },
    ]
  };
  const watch = { ...runWatch, mode: 'commit', state: 'completed', run: undefined, runs: [buildRun, lintRun] };
  const saved = await fixture(t, [toolCall('github', { op: 'run_watch', commit: 'abcdef1' }),
  result('github', { watch }, 'All workflows reported')], 'detail');
  assertWorkflowProgress(saved);
  assert.equal(saved.w.document.querySelectorAll('[data-testid="workflow-job"]').length, 2);
  assert.match(saved.text(), /Style|Lint/);
});

test('a GitHub watch invoked through bash can report live steps without claiming it exited', async t => {
  const f = await fixture(t, [toolCall('bash', { command: 'github run_watch --run 631274' })], 'detail', [
    update('bash', {
      toolCommands: [{
        tool: 'github', mode: 'execute', exitCode: 0,
        args: { op: 'run_watch', run: 631274 }, inner: { watch: runWatch }
      }]
    }),
  ]);
  const command = f.w.document.querySelector('[data-testid="bash-tool-command"]');
  assert.ok(command.querySelector('[data-testid="workflow-watch"]'));
  assert.doesNotMatch(command.textContent, /exit 0/);
  assertWorkflowProgress(f);
});

test('an older GitHub watch with job summaries but no steps keeps its recorded output', async t => {
  // v18.18's buildRunWatchDetails returned jobs, but not their steps.
  const watch = { ...runWatch, run: { ...buildRun, jobs: [{ id: 846338, name: 'Linux', status: 'completed', conclusion: 'success' }] } };
  const f = await fixture(t, [toolCall('github', { op: 'run_watch', run: 631274 }),
  result('github', { watch }, 'Linux passed')], 'detail');
  assert.match(f.w.document.body.textContent, /Linux passed/);
  assert.equal(f.w.document.querySelector('[data-testid="workflow-watch"]'), null);
});

const stagedTasks = [
  { name: 'NorthStar', agent: 'task', steps: ['Build the parser.\nKeep errors actionable.', 'Run focused checks.'], solutionSpace: 'narrow' },
  { name: 'SouthStar', agent: 'reviewer', steps: ['Read the docs.', 'Report omissions.'], solutionSpace: 'narrow' },
];

for (const [shape, args] of [['flat', stagedTasks[0]], ['batch', { context: 'Prepare for release', tasks: stagedTasks }]]) {
  test(`${shape} task cards keep their agent names and stage numbering`, async t => {
    const f = await fixture(t, [toolCall('task', args), result('task', { totalDurationMs: 2000, results: [] }, 'Work completed')], 'row');
    assert.match(f.text(), /NorthStar/);
    await f.open();
    const rows = Array.from(f.w.document.querySelectorAll('[data-testid="delegated-task"]'), row => row.textContent);
    assert.equal(rows.length, shape === 'flat' ? 1 : 2);
    assert.match(rows[0], /NorthStar/);
    if (shape === 'batch') assert.match(rows[1], /SouthStar.*reviewer/s);
    const stages = Array.from(f.w.document.querySelectorAll('[data-testid="delegated-stage"]'), row => row.textContent);
    assert.match(stages[0], /Step 1.*Build the parser.*Keep errors actionable/s);
    assert.match(stages[1], /Step 2.*Run focused checks/s);
    if (shape === 'batch') assert.match(stages[2], /Step 1.*Read the docs/s);
  });
}

test('task work step rows use the stable flat agent handle', async t => {
  const f = await fixture(t, [toolCall('task', stagedTasks[0])], 'rail');
  await f.f.act(async () => f.w.document.querySelector('[data-testid="turn-work-title"]').click());
  assert.match(f.w.document.querySelector('[data-testid="tool-row"]').textContent, /NorthStar/);
});

for (const live of [false, true]) test(`ask answers distinguish a deadline from a person's submission (${live ? 'live' : 'saved'})`, async t => {
  const entries = [toolCall('ask', { html: '<form><input name="release" value="Later"></form>', timeout: 20 })];
  const details = { timedOut: true, answers: [{ name: 'release', question: 'Release now?', answer: 'Later' }] };
  const text = 'User submitted:\n{\n  "release": "Later"\n}';
  const f = await fixture(t, live ? entries : [...entries, result('ask', details, text)], 'row',
    live ? [end('ask', details, text)] : undefined);
  assert.match(f.w.document.querySelector('[data-testid="tool-row"]').textContent, /Auto-submitted/);
  await f.open();
  assert.match(f.text(), /Later/);
  assert.match(f.w.document.querySelector('[data-testid="ask-timeout"]').textContent, /deadline/i);
});

test('an answered question reads as it was asked, with the answer marked, and never as HTML', async t => {
  const html = '<form><p>The build is ready.</p><fieldset><legend>Which release?</legend><label><input type=radio name=r value=now> Now</label><label><input type=radio name=r value=later> Later</label></fieldset></form>';
  const answered = answer => fixture(t, [toolCall('ask', { html }), result('ask', { answers: [{ name: 'r', question: 'Which release?', answer }] }, 'User answers:\n{ "r": "x" }')], 'row');
  const f = await answered('Later');
  assert.match(f.w.document.querySelector('[data-testid="tool-row"]').textContent, /Asked.*Which release\?.*Later/);
  await f.open();
  const record = f.w.document.querySelector('[data-testid="ask-record"]');
  assert.match(record.textContent, /The build is ready\..*Which release\?.*Now.*Later \(your answer\)/);
  assert.doesNotMatch(f.text(), /<form>|<fieldset>|User answers/);
  const g = await answered('Other: after the holidays');
  await g.open();
  assert.match(g.w.document.querySelector('[data-testid="ask-said"]').textContent, /after the holidays$/);
});

test('a deadline that could not submit answers does not claim it did', async t => {
  const f = await fixture(t, [toolCall('ask', { html: '<form><input name="release" required></form>' }),
  result('ask', { timedOut: true, answers: [] }, 'The form timed out without an answer.')], 'detail');
  assert.match(f.w.document.querySelector('[data-testid="ask-timeout"]').textContent, /without submitting/i);
  assert.doesNotMatch(f.text(), /Auto-submitted/);
});

const authority = (kind, bindingEpoch, revision) => ({
  daemonInstanceId: 'fixture-daemon', bindingEpoch, revision, owner: { kind, pid: kind === 'bridge' ? 42 : 21 },
  turn: 'idle', confidence: 'confirmed', connection: 'connected', observedAt: Date.now(), activity: null,
  capabilities: { control: true, read: true, settings: true },
});

async function workspace(t, entries) {
  const dom = createDomFixture(code), w = dom.window, f = w.fixture;
  w.Element.prototype.getAnimations = () => [];
  let surface;
  const act = fn => f.act(async () => { await fn(); });
  await act(() => { surface = f.workspace(entries); });
  t.after(async () => { try { await act(surface.unmount); f.dispose(); assert.deepEqual(dom.blocked, []); } finally { dom.close(); } });
  return { w, act, ...surface, plan: () => w.document.querySelector('[data-testid="todo-list"]')?.textContent ?? '' };
}

test('child snapshots and desktop pushes override saved todos without accepting a stale writer', async t => {
  const saved = [{ name: 'Plan', tasks: [{ content: 'Old transcript task', status: 'pending' }] }];
  const child = [{ name: 'Plan', tasks: [{ content: 'Live child task', status: 'in_progress' }] }];
  const desktop = [{ name: 'Plan', tasks: [{ content: 'Desktop task', status: 'pending' }] }];
  const f = await workspace(t, [call('todo'), result('todo', { op: 'init', phases: saved })]);
  assert.match(f.plan(), /Old transcript task/);
  await f.act(() => f.frame({ type: 'fixture' }, authority('child', 1, 1)));
  const answer = data => ({ status: 200, ok: true, json: async () => ({ ok: true, data }) });
  f.w.fetch = async () => answer({ todoPhases: child });
  await f.act(f.seed);
  assert.match(f.plan(), /Live child task/);
  assert.doesNotMatch(f.plan(), /Old transcript task/);

  const stale = Promise.withResolvers();
  f.w.fetch = () => stale.promise;
  let oldPeek;
  await f.act(() => { oldPeek = f.seed(); });
  await f.act(() => f.frame({ type: 'todo_update', todoPhases: desktop }, authority('bridge', 2, 2)));
  await f.act(async () => { stale.resolve(answer({ todoPhases: child })); await oldPeek; });
  assert.match(f.plan(), /Desktop task/);
  assert.doesNotMatch(f.plan(), /Live child task/);
  // A desktop which has not advertised durable edits is read-only, even
  // though it can already push the current board.
  assert.equal(f.w.document.querySelector('[data-testid="todo-select"]'), null);
  f.w.fetch = async () => answer({ todoPhases: desktop, todoEditingSupported: true });
  await f.act(f.seed);
  assert.ok(f.w.document.querySelector('[data-testid="todo-select"]'));
  await f.act(() => f.frame(end('todo', { op: 'view', phases: saved }), authority('bridge', 2, 2)));
  assert.match(f.plan(), /Desktop task/);
  await f.act(() => f.frame({ type: 'todo_update', todoPhases: [] }, authority('bridge', 2, 3)));
  assert.equal(f.plan(), '');
});

test('RPC and desktop auto-parallel notices surface as toasts, not tool-mount noise', async t => {
  const f = await workspace(t, []);
  const toast = () => [...f.w.document.querySelectorAll('[data-slot="toast"]')].map(row => [row.dataset.tone, row.textContent.trim()]);
  await f.act(() => f.frame({ type: 'notice', level: 'info', source: 'toolCommands', message: 'Tool commands: added 2 tools' }, authority('child', 1, 1)));
  assert.deepEqual(toast(), []);
  await f.act(() => f.frame({ type: 'notice', level: 'info', source: 'task', message: 'Auto-parallel: consider splitting the job.' }, authority('child', 1, 1)));
  assert.deepEqual(toast(), [['info', 'Auto-parallel: consider splitting the job.']]);
  await f.act(() => f.frame({ type: 'notice', level: 'info', source: 'task', message: 'Auto-parallel: consider a second agent.' }, authority('bridge', 2, 2)));
  assert.ok(toast().some(([tone, text]) => tone === 'info' && text === 'Auto-parallel: consider a second agent.'));
});
