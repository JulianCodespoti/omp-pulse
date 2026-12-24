import test from 'node:test';
import assert from 'node:assert/strict';
import { importBundled } from './support/bundle-module.mjs';

const { withWaitingChats } = await importBundled('web/src/app/sessions/waiting-chats.ts');
const NAMED = Date.parse('2026-12-24T10:00:00Z');
const NEW = '/s/-/2026-12-24T10-00-00-000Z_0a.jsonl', OLD = '/s/-/2026-12-01T10-00-00-000Z_0b.jsonl';
const sent = (sessionPath, text, state = 'saved') => ({ commandId: text, sessionPath, text, state, createdAt: NAMED + 60_000 });

test('a new chat whose message waits is listed under its words', () => {
  const empty = { path: NEW, title: 'Untitled session', cwd: '/w' };
  for (const state of ['saved', 'accepted', 'uncertain', 'failed']) {
    assert.deepEqual(withWaitingChats([empty], [sent(NEW, 'Fix the build\nplease', state)]), [{ ...empty, title: 'Fix the build' }], state);
  }
  // The computer has not heard of it: written without a connection.
  assert.deepEqual(withWaitingChats([], [sent(NEW, 'Fix the build')]), [{ path: NEW, title: 'Fix the build', activeAt: NAMED + 60_000 }]);
});

test('other chats keep their title, and one that is not loaded is not made up', () => {
  const titled = { path: OLD, title: 'The build' };
  assert.deepEqual(withWaitingChats([titled], [sent(OLD, 'And the tests')]), [titled]);
  assert.deepEqual(withWaitingChats([], [sent(OLD, 'And the tests')]), []);
  const list = [{ path: NEW, title: 'Untitled session' }];
  assert.equal(withWaitingChats(list, [sent(NEW, 'Done', 'completed')]), list);
});
