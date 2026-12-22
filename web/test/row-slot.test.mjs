import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rolldown } from '../node_modules/rolldown/dist/index.mjs';

// A row that is swapped for the message replacing it (a sent prompt's optimistic echo for the
// saved entry, a streamed reply's live copy for the persisted one) must keep its React key and
// its entrance state. Otherwise the swap remounts the row and the entrance animation plays
// again: on a phone, the sent bubble flashed, vanished and faded back in, twice.
const root = fileURLToPath(new URL('../../', import.meta.url));
const source = ['src/domain/messages.ts', 'src/runtime/omp-store.ts', 'test/support/transcript.mjs'].map(name => `export * from ${JSON.stringify(resolve(root, 'web', name))};`).join('\n');
const build = await rolldown({ input: 'slot-fixture', platform: 'node', plugins: [{
  name: 'slot-fixture', resolveId: id => (id === 'slot-fixture' ? '\0slot-fixture' : null),
  load: id => (id === '\0slot-fixture' ? source : null),
}] });
let actual;
try {
  const generated = await build.generate({ format: 'esm', codeSplitting: false });
  actual = await import(`data:text/javascript;base64,${Buffer.from(generated.output[0].code).toString('base64')}`);
} finally { await build.close(); }
const { createOmpStore, slotOf, tellChat } = actual;

const user = (id, text, extra = {}) => ({ id, role: 'user', text, parts: [{ kind: 'text', text }], ...extra });
const reply = (id, text, responseKey) => ({ id, role: 'assistant', text, parts: [{ kind: 'text', text }], responseKey });
const store = () => { const s = createOmpStore(); s.getState().beginSession('/synthetic/slot'); return s; };

test('the saved copy of a sent prompt takes the echo\'s row, and keeps it through later refreshes', () => {
  const s = store();
  tellChat(s).send(user('local:cmd-1', 'Run the build', { createdAt: new Date() }));
  const echoSlot = slotOf(s.getState().messages[0]);
  tellChat(s).save([user('entry-7', 'Run the build', { sourceEntryId: 'entry-7' })]);
  const [saved] = s.getState().messages;
  assert.equal(s.getState().messages.length, 1, 'the echo is replaced, not duplicated');
  assert.equal(saved.id, 'entry-7');
  assert.equal(slotOf(saved), echoSlot, 'same row identity as the echo it replaced');
  // A history refresh hands over a fresh object for the same entry: the row must not change identity again.
  tellChat(s).save([user('entry-7', 'Run the build', { sourceEntryId: 'entry-7' })]);
  assert.equal(slotOf(s.getState().messages[0]), echoSlot);
});

test('a persisted reply takes the live copy\'s row; a message that replaced nothing keeps its own id', () => {
  const s = store();
  tellChat(s).finish(reply('live:r1', 'Working on it', 'resp-1'));
  tellChat(s).save([reply('entry-9', 'Working on it', 'resp-1')]);
  assert.equal(s.getState().messages.length, 1);
  assert.equal(slotOf(s.getState().messages[0]), 'live:r1');
  tellChat(s).save([user('entry-10', 'Next question', { sourceEntryId: 'entry-10' })]);
  const added = s.getState().messages.find(message => message.id === 'entry-10');
  assert.equal(slotOf(added), 'entry-10');
  assert.equal(added.slotKey, undefined, 'no slot is invented for a message that took nobody\'s place');
});
