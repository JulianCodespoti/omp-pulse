import test from 'node:test';
import assert from 'node:assert/strict';
import { bundleDomFixture, createDomFixture } from './support/react-dom.mjs';

const code = await bundleDomFixture(`
  import { offlineReply } from '@/runtime/offline-reply';
  import { pageOf } from '@/runtime/transcript-record';
  import { nativeOutboxRequest, nativeSaveAttempt } from '@/runtime/native-outbox';
  import { validatePromptResponse, retainedReceiptBinding } from '@/runtime/command-receipt';
  import { act, createElement } from 'react';
  import { createRoot } from 'react-dom/client';
  import { useDraft } from '@/app/composer/use-draft';
  let revision, actions;
  function Editor({ path }) { actions = useDraft(path, () => revision); return null; }
  const root = createRoot(document.getElementById('root'));
  window.lab = { offlineReply, pageOf, nativeOutboxRequest, nativeSaveAttempt, validatePromptResponse, retainedReceiptBinding,
    open: (path) => act(() => root.render(createElement(Editor, { path, key: path }))),
    line: stamp => revision = stamp, write: text => act(() => actions.setText(text)),
    reading: () => [actions.text, actions.after()] };
`);
const path = '/tmp/a.jsonl', revision = '0123456789abcdef';
const fixture = t => {
  const dom = createDomFixture(code);
  t.after(() => dom.close());
  return dom.window;
};

test('the offline reply answers the page, not a newer listing or a hole', t => {
  const { offlineReply, pageOf } = fixture(t).lab;
  const saved = [{sourceEntryId:'a'}];
  const { lines } = pageOf([{type:'message',id:'a',replyRevision:revision}], {rows:saved,orphanResults:[]}, {from:null,to:50});
  const state = { offline:true, sessionPath:path, transcript:{saved,lines,unsaved:[]}, sessions:[{path,revision:'new'}] };
  assert.equal(offlineReply(state,path), revision);
  assert.equal(offlineReply(state,'other'), 'unknown');
  assert.equal(offlineReply({...state, agentWorking:true},path),'unknown');
  for (const patch of [{behind:true},{live:{}},{below:1},{lines:[]},{unsaved:[{}]}])
    assert.equal(offlineReply({...state, transcript:{...state.transcript,...patch}}, path), 'unknown');
  assert.equal(offlineReply({...state,offline:false},path),undefined);
});

test('reconnecting and reopening before Send do not change what the draft answers', async t => {
  const { open, line, write, reading } = fixture(t).lab;
  await open(path);
  line(revision);
  await write('Check this');
  line(undefined);
  await open('other');
  assert.deepEqual([...reading()], ['', undefined]);
  await open(path);
  assert.deepEqual([...reading()], ['Check this', revision]);
  await write('Check this first');
  assert.deepEqual([...reading()], ['Check this first', revision]);
  await write('');
  await write('New task');
  await open('other');
  await open(path);
  assert.deepEqual([...reading()], ['New task', undefined]);
});

test('the installed shell keeps the condition and reports the real canonical path', async t => {
  const w = fixture(t);
  const { nativeOutboxRequest: ask, nativeSaveAttempt, validatePromptResponse, retainedReceiptBinding } = w.lab;
  const commandId = nativeSaveAttempt('ns', path, 'original', `after1-${revision}-`);
  assert.equal(nativeSaveAttempt('ns', path, 'original', 'after1-unknown-'),commandId);
  const row = { commandId, sessionPath:path, text:'my text', state:'saved' };
  const binding = { version:1, requestedSessionPath:path+'#unchanged', canonicalSessionPath:'/canonical.jsonl' };
  const receipt = {commandId,sessionPath:binding.canonicalSessionPath,state:'failed',code:'chat_changed',createdAt:1,updatedAt:2};
  const reply = { ok:true,receiptBinding:binding,receipt };
  assert.equal(validatePromptResponse(reply,row).receiptBinding.requestedSessionPath,path);
  for (const requestedSessionPath of [path, 'other.jsonl#unchanged']) {
    assert.throws(() => validatePromptResponse({...reply,receiptBinding:{...binding,requestedSessionPath}},row));
  }
  let stored;
  w.OmpOutbox = { postMessage(data) {
    const { op, id, command, expected } = JSON.parse(data);
    if (command) { assert.equal(command.sessionPath, path+'#unchanged'); stored=command; }
    if (expected) assert.equal(expected.sessionPath, stored.sessionPath);
    const value = op === 'list' ? [stored] : op === 'edit_begin' ? {entry:stored} : stored;
    this.onmessage({ data:JSON.stringify({ id, ok:true, value }) });
  }};
  assert.equal((await ask('enqueue','ns',{command:row})).sessionPath, path);
  assert.equal((await ask('edit_begin','ns',{expected:row})).entry.sessionPath,path);
  Object.assign(stored, {receipt,receiptBinding:binding,state:'failed'});
  for (const entry of [await ask('get','ns',{commandId}),...(await ask('list','ns'))]) {
    assert.equal(entry.sessionPath, path);
    assert.equal(retainedReceiptBinding(entry).canonicalSessionPath,binding.canonicalSessionPath);
    await ask('remove','ns',{expected:entry});
  }
});
