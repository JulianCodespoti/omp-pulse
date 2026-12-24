import test from 'node:test';
import assert from 'node:assert/strict';
import { NewChatName } from '../src/runtime/new-chat-name.ts';

/** A computer that answers when told to. */
function computer() {
  const asked = [];
  let made = 0;
  const api = {
    ensureNamedChats: async () => { },
    newSession: (cwd, options) => new Promise((resolve, reject) => asked.push({
      cwd, options, fail: () => reject(new Error('offline')),
      answer: async () => { resolve({ sessionPath: options.sessionPath ?? `/s/${++made}.jsonl` }); await settled(); },
    })),
  };
  return { api, asked };
}
const settled = () => new Promise((resolve) => setImmediate(resolve));
const HIGH = { thinkingLevel: 'high' }, LOW = { thinkingLevel: 'low' };

test('a held name costs Send nothing', async () => {
  const { api, asked } = computer(), names = new NewChatName();
  names.prepare(api, '/work', HIGH);
  await settled();
  await asked[0].answer();
  assert.equal(await names.take(api, '/work', HIGH), '/s/1.jsonl');
  assert.equal(asked.length, 1);
});

test('Send right after another choice waits until the computer has that choice', async () => {
  const { api, asked } = computer(), names = new NewChatName();
  names.prepare(api, '/work', HIGH);
  await settled();
  names.prepare(api, '/work', LOW);
  const taken = names.take(api, '/work', LOW);
  await asked[0].answer();
  assert.deepEqual(asked[1].options, { start: LOW, sessionPath: '/s/1.jsonl', ready: true });
  await asked[1].answer();
  assert.equal(await taken, '/s/1.jsonl');
});

test('Send during a repeat of what the computer already knows does not wait for it', async () => {
  const { api, asked } = computer(), names = new NewChatName();
  names.prepare(api, '/work', HIGH);
  await settled();
  await asked[0].answer();
  names.prepare(api, '/work', HIGH);
  await settled();
  assert.equal(await names.take(api, '/work', HIGH), '/s/1.jsonl');
  // The computer says the name once more, and the next chat must not be written into this one.
  await asked[1].answer();
  const next = names.take(api, '/work', HIGH);
  await settled();
  assert.equal(asked[2].options.sessionPath, undefined);
  await asked[2].answer();
  assert.equal(await next, '/s/2.jsonl');
});

test('without a name, or for another folder, Send asks for itself', async () => {
  const { api, asked } = computer(), names = new NewChatName();
  names.prepare(api, '/work', HIGH);
  await settled();
  asked[0].fail();
  await settled();
  const taken = names.take(api, '/work', HIGH);
  await settled();
  assert.deepEqual(asked[1].options, { start: HIGH, sessionPath: undefined });
  asked[1].fail();
  await assert.rejects(taken, /offline/);
});

test('after a choice that may have reached the computer, Send says what counts', async () => {
  const { api, asked } = computer(), names = new NewChatName();
  names.prepare(api, '/work', HIGH);
  await settled();
  await asked[0].answer();
  names.prepare(api, '/work', LOW);
  await settled();
  // The computer heard LOW, and its answer got lost. The person goes back to HIGH.
  asked[1].fail();
  await settled();
  const taken = names.take(api, '/work', HIGH);
  await settled();
  assert.deepEqual(asked[2].options, { start: HIGH, sessionPath: '/s/1.jsonl' });
  await asked[2].answer();
  assert.equal(await taken, '/s/1.jsonl');
});

test('a chat in a folder of its own, or begun before, leaves the held name alone', async () => {
  const { api, asked } = computer(), names = new NewChatName();
  names.prepare(api, '/work', HIGH);
  await settled();
  await asked[0].answer();
  const branch = names.take(api, '/work', HIGH, { worktree: true });
  await settled();
  assert.deepEqual(asked[1].options, { start: HIGH, worktree: true });
  await asked[1].answer();
  assert.equal(await branch, '/s/2.jsonl');
  const again = names.take(api, '/work', HIGH, { sessionPath: '/s/2.jsonl', worktree: true });
  await settled();
  assert.deepEqual(asked[2].options, { start: HIGH, sessionPath: '/s/2.jsonl' });
  await asked[2].answer();
  assert.equal(await again, '/s/2.jsonl');
  assert.equal(await names.take(api, '/work', HIGH), '/s/1.jsonl');
});
