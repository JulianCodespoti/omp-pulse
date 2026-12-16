import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';
const require = createRequire(resolve(root, 'web/package.json'));
const code = await bundleDomFixture(`
import {createElement as h,act} from ${JSON.stringify(require.resolve('react'))};
import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
import {TerminalTab,appendLiveOutput} from ${JSON.stringify(resolve(root, 'web/src/app/tools/TerminalTab.tsx'))};
import {useProvideWorkspaceHost} from ${JSON.stringify(resolve(root, 'web/src/app/tools/workspace-host.ts'))};
import {DaemonApi,OwnershipError} from ${JSON.stringify(resolve(root, 'web/src/runtime/rpc-client.ts'))};
import {clearAllDrafts} from ${JSON.stringify(resolve(root, 'web/src/app/composer/use-draft.ts'))};
window.clearOfflineDrafts=clearAllDrafts;
const calls=[],aborts=[];DaemonApi.prototype.bash=(...args)=>new Promise((resolve,reject)=>calls.push({args,resolve,reject}));
// Default: the daemon cannot confirm the cancel, so Stop only stops waiting.
const abort={mode:'reject'};DaemonApi.prototype.abortBash=(...args)=>{aborts.push(args);return abort.mode==='resolve'?Promise.resolve():Promise.reject(new Error('Synthetic abort unavailable'))};
// Live output: the tab subscribes through the open chat's controller.
const listeners=new Set();const subscribeBashOutput=l=>{listeners.add(l);return()=>listeners.delete(l)};const emit=(id,text)=>{for(const l of listeners)l(id,text)};
const store={subscribe:()=>()=>{},getState:()=>({connection:'open'})};
const host={controller:{onBashOutput:subscribeBashOutput,getStore:()=>store},jumpTo(){},onBranched(){}};
function Hosted(props){useProvideWorkspaceHost(host);return h(TerminalTab,props)}
window.fixture={act,calls,aborts,abort,OwnershipError,emit,listeners,appendLiveOutput,mount(){const r=createRoot(document.getElementById('root'));const render=(active=true,sessionPath='/synthetic/a')=>r.render(h(Hosted,{active,sessionPath}));render();return{render,unmount:()=>r.unmount()}}};
`);
async function fixture(t) { const dom = createDomFixture(code), w = dom.window, { act, calls } = w.fixture; w.Element.prototype.getAnimations = () => []; w.localStorage.setItem('omp-bash-history', JSON.stringify(['next command'])); let r, unmounted = false; await act(async () => { r = w.fixture.mount() }); const unmount = async () => { if (!unmounted) { unmounted = true; await act(async () => r.unmount()) } }; t.after(async () => { try { await unmount(); assert.deepEqual(dom.blocked, []) } finally { dom.close() } }); const input = () => w.document.querySelector('input[aria-label="Command"]'), run = () => w.document.querySelector('[data-testid="bash-run"]'); return { w, act, calls, input, run, unmount, render: (...a) => act(async () => r.render(...a)), type: value => act(async () => { Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, 'value').set.call(input(), value); input().dispatchEvent(new w.Event('input', { bubbles: true })) }), click: () => act(async () => run().click()), finish: (i, output = 'Synthetic output') => act(async () => calls[i].resolve({ result: { output, exitCode: 0 } })), stop: () => act(async () => w.document.querySelector('button[aria-label="Stop command"]').click()) }; }
test('same-turn Run taps issue one command', async t => { const f = await fixture(t); await f.type('synthetic command'); await f.act(async () => { f.run().click(); f.run().click() }); assert.equal(f.calls.length, 1) });
test('same-turn Enter repeats issue one command', async t => { const f = await fixture(t); await f.type('synthetic command'); await f.act(async () => { for (let i = 0; i < 2; i++)f.input().dispatchEvent(new f.w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) }); assert.equal(f.calls.length, 1) });
test('old command output cannot appear after changing sessions', async t => { const f = await fixture(t); await f.type('old command'); await f.click(); await f.render(true, '/synthetic/b'); await f.type('new draft'); await f.finish(0, 'Old output'); assert.equal(f.w.document.body.textContent.includes('Old output'), false); assert.equal(f.input().value, 'new draft') });
test('hiding and showing the tab keeps the pending command and its result', async t => { const f = await fixture(t); await f.type('current command'); await f.click(); await f.render(false); await f.render(true); assert.equal(f.input().disabled, true); await f.finish(0, 'Kept output'); assert.ok(f.w.document.querySelector('[data-testid="bash-output"]').textContent.includes('Kept output')); assert.equal(f.calls.length, 1) });
test('stopping the UI wait never claims the server command stopped', async t => { const f = await fixture(t); await f.type('synthetic command'); await f.click(); await f.stop(); assert.ok(f.w.document.body.textContent.includes('may still be running')); await f.finish(0, 'Late output'); assert.equal(f.w.document.body.textContent.includes('Late output'), false); assert.equal(f.input().value, 'synthetic command'); assert.equal(f.calls.length, 1) });
test('old result cannot release a newer running command', async t => { const f = await fixture(t); await f.type('old command'); await f.click(); await f.stop(); await f.type('new command'); await f.click(); await f.finish(0, 'Old output'); assert.equal(f.input().disabled, true); await f.finish(1, 'New output'); assert.ok(f.w.document.body.textContent.includes('New output')) });
test('late error cannot overwrite a later session', async t => { const f = await fixture(t); await f.type('old command'); await f.click(); await f.render(true, '/synthetic/b'); await f.act(async () => f.calls[0].reject(new Error('Old failure'))); assert.equal(f.w.document.body.textContent.includes('Old failure'), false) });
test('current result is shown and saved in history', async t => { const f = await fixture(t); await f.type('current command'); await f.click(); await f.finish(0); assert.ok(f.w.document.body.textContent.includes('Synthetic output')); assert.equal(f.input().value, ''); assert.equal(JSON.parse(f.w.localStorage.getItem('omp-bash-history'))[0], 'current command') });
test('a newer history choice is not cleared by the preceding result', async t => { const f = await fixture(t); await f.type('current command'); await f.click(); await f.act(async () => [...f.w.document.querySelectorAll('button')].find(b => b.textContent.trim() === 'next command').click()); await f.finish(0); assert.equal(f.input().value, 'next command') });
test('unmounted completion cannot write command history', async t => { const f = await fixture(t); await f.type('old command'); await f.click(); await f.unmount(); await f.finish(0); assert.deepEqual(JSON.parse(f.w.localStorage.getItem('omp-bash-history')), ['next command']) });
for (const flags of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) test(`Enter ${JSON.stringify(flags)} cannot run a command`, async t => { const f = await fixture(t); await f.type('synthetic command'); await f.act(async () => f.input().dispatchEvent(new f.w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...flags }))); assert.equal(f.calls.length, 0) });
test('a new session can run while an old session request remains pending', async t => { const f = await fixture(t); await f.type('old command'); await f.click(); await f.render(true, '/synthetic/b'); assert.equal(f.input().disabled, false); await f.type('new command'); await f.click(); assert.deepEqual(Array.from(f.calls[1].args).slice(0, 2), ['/synthetic/b', 'new command']); await f.finish(0); assert.equal(f.input().disabled, true); await f.finish(1) });
test('current ownership refusal remains authoritative and blocks another Run', async t => { const f = await fixture(t); await f.type('synthetic command'); await f.click(); await f.act(async () => f.calls[0].reject(new f.w.fixture.OwnershipError('Run this in the desktop terminal'))); assert.equal(Boolean(f.run()), false); assert.equal(f.input().disabled, true); assert.ok(f.w.document.body.textContent.includes('desktop terminal')) });
test('current failure retains the command for explicit retry', async t => { const f = await fixture(t); await f.type('synthetic command'); await f.click(); await f.act(async () => f.calls[0].reject(new Error('Synthetic failure'))); assert.equal(f.input().value, 'synthetic command'); assert.ok(f.w.document.body.textContent.includes('Synthetic failure')); await f.click(); assert.equal(f.calls.length, 2) });
test('failed exit shows its danger chip; success shows none', async t => { const f = await fixture(t); await f.type('ok'); await f.click(); await f.finish(0, ''); const out = () => f.w.document.querySelector('[data-testid="bash-output"]'); assert.ok(out().textContent.includes('No output')); assert.equal(/Exit \d/.test(out().textContent), false); await f.type('bad'); await f.click(); await f.act(async () => f.calls[1].resolve({ result: { output: 'boom', exitCode: 2, truncated: true } })); assert.ok(out().textContent.includes('Exit 2')); assert.ok(out().textContent.includes('Output was cut short.')) });
test('Stop cancels the running command and shows it as cancelled', async t => { const f = await fixture(t); f.w.fixture.abort.mode = 'resolve'; await f.type('synthetic command'); await f.click(); await f.stop(); assert.deepEqual(Array.from(f.w.fixture.aborts[0]), ['/synthetic/a']); assert.ok(f.w.document.querySelector('button[aria-label="Stopping command"]').disabled); assert.equal(f.w.document.body.textContent.includes('may still be running'), false); await f.act(async () => f.calls[0].resolve({ result: { output: 'partial', exitCode: 130, cancelled: true } })); assert.match(f.w.document.body.textContent, /cancelled/i); assert.equal(f.w.document.querySelector('button[aria-label="Stopping command"]'), null) });
test('a running command streams its own live output, and the reply replaces it', async t => { const f = await fixture(t); await f.type('synthetic command'); await f.click(); const runId = f.calls[0].args[2].runId; assert.match(runId, /^[A-Za-z0-9_-]{1,64}$/); assert.equal(f.calls[0].args[2].excludeFromContext, undefined); const live = () => f.w.document.querySelector('[data-testid="bash-live"]'); assert.equal(live(), null); await f.act(async () => { f.w.fixture.emit(runId, 'step 1\n'); f.w.fixture.emit('someone-else', 'foreign\n'); f.w.fixture.emit(runId, 'step 2\n') }); assert.equal(live().textContent, 'step 1\nstep 2\n'); await f.finish(0, 'final output'); assert.equal(live(), null); assert.ok(f.w.document.body.textContent.includes('final output')); await f.act(async () => f.w.fixture.emit(runId, 'late\n')); assert.equal(f.w.document.body.textContent.includes('late'), false) });
test('each run has its own stream and live output is capped to the newest text', async t => { const f = await fixture(t); await f.type('first command'); await f.click(); await f.finish(0); await f.type('second command'); await f.click(); const [a, b] = [f.calls[0].args[2].runId, f.calls[1].args[2].runId]; assert.notEqual(a, b); await f.act(async () => f.w.fixture.emit(a, 'stale\n')); assert.equal(f.w.document.querySelector('[data-testid="bash-live"]'), null); await f.finish(1); await f.unmount(); assert.equal(f.w.fixture.listeners.size, 0, 'unsubscribed on unmount'); const cap = f.w.fixture.appendLiveOutput('x'.repeat(64 * 1024), 'tail'); assert.equal(cap.length, 64 * 1024); assert.ok(cap.endsWith('xtail')) });

test('arrow history restores the unsubmitted draft and never executes it in another project', async t => {
  const f = await fixture(t);
  const key = key => f.act(async () => f.input().dispatchEvent(new f.w.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
  await f.type('unfinished');
  await key('ArrowUp');
  assert.equal(f.input().value, 'next command');
  await key('ArrowDown');
  assert.equal(f.input().value, 'unfinished');
  await f.render(true, '/synthetic/b');
  assert.equal(f.input().value, '');
  await key('Enter');
  assert.equal(f.calls.length, 0);
});
test('an excluded command is kept out of context and local history', async t => {
  const f = await fixture(t);
  await f.type('outside chat');
  await f.act(async () => f.w.document.querySelector('input[type=checkbox]').click());
  await f.click();
  assert.equal(f.calls[0].args[2].excludeFromContext, true);
  await f.finish(0);
  assert.deepEqual(JSON.parse(f.w.localStorage.getItem('omp-bash-history')), ['next command']);
  assert.ok(f.w.document.querySelector('[data-testid=bash-excluded]'));
});

test('returning after the workspace trims the tab restores live output and Stop, not another Run', async t => {
  const f = await fixture(t);
  await f.type('long command'); await f.click();
  const { runId } = f.calls[0].args[2];
  await f.unmount();
  f.w.fixture.emit(runId, 'while away');
  let next;
  await f.act(async () => { next = f.w.fixture.mount() });
  try {
    assert.equal(f.input().disabled, true);
    assert.equal(f.input().value, 'long command');
    assert.equal(f.w.document.querySelector('[data-testid=bash-live]').textContent, 'while away');
    assert.equal(f.calls.length, 1);
    await f.stop();
    assert.deepEqual(Array.from(f.w.fixture.aborts[0]), ['/synthetic/a']);
    await f.finish(0);
    assert.equal(f.w.fixture.listeners.size, 0);
  } finally { await f.act(async () => next.unmount()); }
});

test('a run belongs to the chat, including a pending cancellation', async t => {
  const f = await fixture(t);
  f.w.fixture.abort.mode = 'resolve';
  await f.type('work'); await f.click(); await f.stop();
  await f.render(true, '/synthetic/b');
  assert.equal(f.input().disabled, false);
  await f.render(true, '/synthetic/a');
  assert.ok(f.w.document.querySelector('button[aria-label="Stopping command"]').disabled);
  await f.finish(0, 'final output');
  assert.match(f.w.document.body.textContent, /final output/);
  assert.equal(f.calls.length, 1);
});

test('clearing offline data removes legacy and paired history and fences a late command', async t => {
  const f = await fixture(t);
  f.w.localStorage.setItem('omp-remote-token', 'synthetic-a');
  await f.render(true, '/synthetic/b');
  assert.doesNotMatch(f.w.document.body.textContent, /next command/);
  await f.type('private command'); await f.click(); await f.finish(0);
  assert.ok(Object.values(f.w.localStorage).some(s => s.includes('private command')));
  await f.type('not saved'); await f.click();
  await f.act(async () => f.w.clearOfflineDrafts());
  await f.finish(1, 'not shown');
  assert.doesNotMatch(f.w.document.body.textContent, /private command|not shown/);
  assert.equal(f.input().value, '');
  assert.ok(!Object.keys(f.w.localStorage).some(key => key.startsWith('omp-bash-history')));
});
