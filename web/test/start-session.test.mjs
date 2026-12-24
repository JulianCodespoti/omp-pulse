import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { memoryIndexedDb } from './support/memory-indexeddb.mjs';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';
import { recentProjects } from '../src/domain/recent-projects.ts';

// The real client and durable queue over a synthetic daemon: every request is
// answered in-process and recorded, nothing reaches the network.
const code = await bundleDomFixture(`
import { DaemonApi, startSession, StartSessionError } from ${JSON.stringify(resolve(root, 'web/src/runtime/rpc-client.ts'))};
import * as queue from ${JSON.stringify(resolve(root, 'web/src/runtime/offline-queue.ts'))};
// The app activates the credential's queue at pairing; the durable send only
// flushes the active namespace.
queue.setOfflineQueueNamespace(queue.offlineQueueNamespaceForCredential('synthetic-start'));
const calls = [];
let failAttachment = false, named = 0, promptAnswer, capabilities = ['receipt-session-binding-v1', 'named-chats-v1'];
DaemonApi.prototype.fetchJson = async function (path, init) {
  if (path.startsWith('/api/attachment?')) {
    calls.push({ path, body: init.body });
    if (failAttachment) throw new Error('no room');
    return { ok: true, name: new URLSearchParams(path.split('?')[1]).get('name') };
  }
  const body = init?.body ? JSON.parse(init.body) : undefined;
  calls.push({ path, body });
  if (path === '/api/version') return { protocolVersion: 1, minClientProtocolVersion: 1, capabilities };
  if (path === '/api/new') return { ok: true, sessionPath: body.sessionPath ?? '/s/new' + ++named + '.jsonl' };
  if (path === '/api/prompt') {
    await promptAnswer;
    const receipt = { commandId: body.commandId, sessionPath: body.sessionPath, state: 'accepted', createdAt: 1, updatedAt: 2 };
    return { ok: true, receipt, receiptBinding: { version: 1, requestedSessionPath: body.sessionPath, canonicalSessionPath: body.sessionPath } };
  }
  throw new Error('Unexpected synthetic route ' + path);
};
DaemonApi.prototype.dedupedFetch = DaemonApi.prototype.fetchJson;
window.fixture = {
  calls,
  failAttachments(fail) { failAttachment = fail; },
  olderComputer() { capabilities = ['receipt-session-binding-v1']; },
  /** The computer takes its time over the message; resolves when it answers. */
  holdPrompt() { let release; promptAnswer = new Promise((resolve) => { release = resolve; }); return release; },
  outbox: () => queue.pendingAll(queue.offlineQueueNamespaceForCredential('synthetic-start')).map(({ sessionPath, text }) => ({ sessionPath, text })),
  start: (options) => startSession({ token: 'synthetic-start', ...options }),
  StartSessionError,
};
`);

// Attachments persist through IndexedDB before the first POST, so the DOM
// realm gets the synthetic one the other durable-send tests use.
function fixture(t) {
  const dom = createDomFixture(`window.idb=(${memoryIndexedDb.toString()})();window.indexedDB=window.idb.indexedDB;` + code);
  t.after(() => { assert.deepEqual(dom.blocked, []); dom.close(); });
  return dom.window.fixture;
}

// Fixture values come from the DOM realm; compare their JSON, not prototypes.
const plain = (value) => JSON.parse(JSON.stringify(value));
const routes = (f) => Array.from(f.calls, (call) => call.path);
const until = async (condition) => {
  for (let i = 0; !condition(); i++) {
    assert.ok(i < 200, 'it never happened');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

test('the chat is there as soon as the phone keeps its first message, whatever the computer is doing', async (t) => {
  const f = fixture(t);
  const answer = f.holdPrompt();
  const start = { model: { provider: 'anthropic', id: 'opus' }, thinkingLevel: 'high', speed: 'fast' };
  const path = await f.start({ cwd: '/work/repo', start, prompt: 'Hello' });
  assert.equal(path, '/s/new1.jsonl');
  assert.deepEqual(plain(f.outbox()), [{ sessionPath: path, text: 'Hello' }]);
  // What it starts with goes with the name. No call for it stands between the message and the agent.
  assert.deepEqual(plain(f.calls.find((call) => call.path === '/api/new').body), { cwd: '/work/repo', start });
  await until(() => routes(f).includes('/api/prompt'));
  assert.deepEqual(routes(f), ['/api/version', '/api/new', '/api/version', '/api/prompt']);
  assert.equal(f.calls.at(-1).body.sessionPath, path);
  answer();
});

test('a chat without a message only gets a name', async (t) => {
  const f = fixture(t);
  assert.equal(await f.start({ cwd: '/work/repo', start: { thinkingLevel: 'low' } }), '/s/new1.jsonl');
  assert.deepEqual(routes(f), ['/api/version', '/api/new']);
});

test('a worktree is asked for with the chat, and a second attempt keeps the one that was made', async (t) => {
  const f = fixture(t);
  f.failAttachments(true);
  const options = { cwd: '/work/repo', worktree: true, start: {}, prompt: 'Hello', documents: [{ name: 'b.pdf' }] };
  const { sessionPath } = await f.start(options).then(() => assert.fail('nothing was kept'), (error) => error);
  assert.equal(sessionPath, '/s/new1.jsonl');
  f.failAttachments(false);
  assert.equal(await f.start({ ...options, sessionPath }), sessionPath);
  assert.deepEqual(plain(Array.from(f.calls).filter((call) => call.path === '/api/new').map((call) => call.body)), [
    { cwd: '/work/repo', start: {}, worktree: true },
    { cwd: '/work/repo', start: {}, sessionPath },
  ]);
});

test('a computer that would start an agent for every name is not asked for one', async (t) => {
  const f = fixture(t);
  f.olderComputer();
  await assert.rejects(f.start({ cwd: '/work/repo', prompt: 'Hello' }), /Update Pulse on your computer/);
  assert.deepEqual(routes(f), ['/api/version']);
});

test('attachments without text are still sent as the first message', async (t) => {
  const f = fixture(t);
  const image = { data: 'aGk=', mimeType: 'image/png' };
  await f.start({ cwd: '/work/repo', attachments: [image] });
  await until(() => routes(f).includes('/api/prompt'));
  const prompt = Array.from(f.calls).find((call) => call.path === '/api/prompt');
  assert.deepEqual(plain(prompt.body.images), [image]);
});

test('recent projects group the listing by directory, newest use first', () => {
  const rows = [
    { path: '/s/1', cwd: '/work/a', activeAt: 300, mtime: 1 },
    { path: '/s/2', cwd: '/work/b/', activeAt: 500, mtime: 1 },
    { path: '/s/3', cwd: '/work/a', activeAt: 900, mtime: 1 },
    { path: '/s/4', activeAt: 999 },
    { path: '/s/5', cwd: '/work/c', mtime: 10_000 },
  ];
  assert.deepEqual(recentProjects(rows), [
    { cwd: '/work/a', label: 'a', lastActiveAt: 900, sessionCount: 2 },
    { cwd: '/work/b/', label: 'b', lastActiveAt: 500, sessionCount: 1 },
    { cwd: '/work/c', label: 'c', lastActiveAt: 0, sessionCount: 1 },
  ]);
  assert.deepEqual(recentProjects(rows, 1).map((p) => p.cwd), ['/work/a']);
});

test('PDFs are saved with the new session and named in its first message; a failed save sends nothing', async (t) => {
  const f = fixture(t);
  await f.start({ cwd: '/work/repo', prompt: 'Check these', documents: [{ name: 'My plan.pdf' }] });
  await until(() => routes(f).includes('/api/prompt'));
  assert.equal(f.calls.at(-1).body.text, 'Check these\n\nAttached file: [My plan.pdf](local://My%20plan.pdf)');
  f.failAttachments(true);
  const sent = f.calls.length;
  await assert.rejects(f.start({ cwd: '/work/repo', prompt: 'Again', documents: [{ name: 'b.pdf' }] }),
    (error) => error instanceof f.StartSessionError && error.sessionPath === '/s/new2.jsonl');
  assert.equal(routes(f).slice(sent).includes('/api/prompt'), false);
});
