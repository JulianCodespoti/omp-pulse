import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

// Rows that stayed in the composer's queue bar after their messages were
// answered: a transcript row stamped by a slow computer clock never matched
// the phone's send time, and the daemon's receipt (settled elsewhere) used to
// say "Sending…" for messages the computer already had. Real projection and
// real bar; only the network is blocked.
const require = createRequire(resolve(root, 'web/package.json'));
const source = path => JSON.stringify(resolve(root, 'web/src', path));
const code = await bundleDomFixture(`
import {createElement as h,act} from ${JSON.stringify(require.resolve('react'))};
import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
import {QueuedMessagesBar} from ${source('app/chat/QueuedMessagesBar.tsx')};
import {projectPendingIntents} from ${source('runtime/browser-pending-presentation.ts')};
import {createOmpStore} from ${source('runtime/omp-store.ts')};
import {withLocalSendOwner} from ${source('domain/local-send-provenance.ts')};
const path='/synthetic/stuck';
const store=createOmpStore();store.setState({sessionPath:path});
const controller={getStore:()=>store};
window.fixture={act,projectPendingIntents,withLocalSendOwner,
 mount(pending){const r=createRoot(document.getElementById('root'));
  const render=next=>r.render(h(QueuedMessagesBar,{controller,pending:next}));render(pending);return {render,unmount:()=>r.unmount()};}};
`);

const path = '/synthetic/stuck';
const NOW = 1_700_000_000_000;
const entry = (id, state, extra = {}) => ({
  id, commandId: id, sessionPath: path, text: `message ${id}`, state, imageCount: 0, imageBytes: 0,
  droppedImages: false, createdAt: NOW, updatedAt: NOW, ...extra,
});
const row = (id, text, at) => ({
  id: `row-${id}`, sourceEntryId: `row-${id}`, role: 'user', text, parts: [{ kind: 'text', text }], createdAt: new Date(at),
});
const project = (w, messages, entries, clockShift) =>
  w.fixture.projectPendingIntents(messages, entries, path, 'scope', {}, { clockShift });
const pendingIds = (w, ...args) => Array.from(project(w, ...args).pending, e => e.commandId).join(',');

test('a transcript row stamped by a slow computer clock still confirms the delivered message', t => {
  const dom = createDomFixture(code); t.after(() => dom.close());
  const w = dom.window;
  const sent = entry('c1', 'running', { text: 'Continue', createdAt: NOW });
  // The computer runs five minutes behind: its row for this very send reads as
  // earlier than the phone's send time.
  const slow = row('1', 'Continue', NOW - 5 * 60_000 + 2_000);
  assert.equal(pendingIds(w, [slow], [sent], 0), 'c1', 'the raw comparison sees an older row');
  assert.equal(pendingIds(w, [slow], [sent], 5 * 60_000), '', 'shifted onto the phone clock it is the echo');
  // Same shift, but the row really is older than the send: it is somebody
  // else's, and must not claim the newer send.
  const genuinelyOlder = row('0', 'Continue', NOW - 5 * 60_000 - 10 * 60_000);
  assert.equal(pendingIds(w, [genuinelyOlder], [sent], 5 * 60_000), 'c1');
});

test('a send whose answer was lost is settled by its id, not by another message with the same words', t => {
  const dom = createDomFixture(code); t.after(() => dom.close());
  const lost = entry('lost', 'uncertain', { text: 'Continue' }), twin = row('1', 'Continue', NOW + 5_000);
  const waiting = neverArrived => Array.from(dom.window.fixture.projectPendingIntents(
    [twin], [lost], path, 'scope', {}, { neverArrived: new Set(neverArrived) }).pending, e => e.commandId).join(',');
  assert.equal(waiting([]), '', 'not asked yet: the row is most likely this message, and its words are on screen');
  assert.equal(waiting(['lost']), 'lost', 'the computer never had it: it is still here to send');
});

test('a send the computer never had does not hide behind the same words in the queue', t => {
  const dom = createDomFixture(code); t.after(() => dom.close());
  const lost = entry('lost', 'uncertain', { text: 'continue' });
  const waiting = [{ ...row('lost', 'continue', NOW), id: 'local:lost', sourceEntryId: undefined }];
  const ids = neverArrived => Array.from(dom.window.fixture.projectPendingIntents([], [lost], path, 'scope', {},
    { waiting, busy: true, neverArrived, queued: { steering: ['continue'], followUp: [], liveSteered: 0 } }).pending, e => e.commandId).join(',');
  assert.equal(ids(new Set()), '', 'until the computer has been asked, the chip may be the message');
  assert.equal(ids(new Set(['lost'])), 'lost');
});

test('a repeated prompt: the newer send is not confirmed by the older twin, even on a skewed clock', t => {
  const dom = createDomFixture(code); t.after(() => dom.close());
  const w = dom.window, shift = 120_000;
  const older = entry('old', 'completed', { text: 'Continue', createdAt: NOW - 600_000 });
  const newer = entry('new', 'running', { text: 'Continue', createdAt: NOW });
  const oldRow = row('old', 'Continue', NOW - 600_000 - shift + 1_000);
  assert.equal(pendingIds(w, [oldRow], [older, newer], shift), 'new');
  const newRow = row('new', 'Continue', NOW - shift + 1_000);
  assert.equal(pendingIds(w, [oldRow, newRow], [older, newer], shift), '');
});

test('a delivered message the transcript window has scrolled past stops waiting for a row that cannot be there', t => {
  // A long turn: the messages sent during it are hundreds of rows above the loaded window, so no row can ever
  // match them. They stayed in the bar as "Queued" and "Delivered" for as long as the turn ran.
  const dom = createDomFixture(code); t.after(() => dom.close());
  const w = dom.window;
  const sent = [
    entry('a', 'running', { text: 'First', createdAt: NOW }),
    entry('b', 'accepted', { text: 'Second', createdAt: NOW + 60_000 }),
    entry('c', 'received', { text: 'Third', createdAt: NOW + 11 * 60_000 }),
  ];
  const loaded = [row('w', 'Something the agent said later', NOW + 10 * 60_000)];
  const queue = { steering: [], followUp: [], liveSteered: null };
  const ids = (messages, queued) => Array.from(w.fixture.projectPendingIntents(messages, sent, path, 'scope', {}, { queued }).pending, e => e.commandId).join(',');
  assert.equal(ids(loaded, queue), 'c', 'the two sent before the window began are consumed; the one sent after it is still waiting for its row');
  assert.equal(ids(loaded, undefined), 'a,b,c', 'without a queue snapshot nothing is assumed');
  assert.equal(ids([], queue), 'a,b,c', 'with nothing loaded there is nothing to judge by');
  // What omp still holds in its own queue is shown by the queue rows, never as delivered.
  const held = { steering: [], followUp: ['Second'], liveSteered: null };
  assert.equal(ids(loaded, held), 'c', 'a message omp is holding stays out of the outbox rows too');
});

test('a message that went on in a copy of the chat no longer waits in the original', t => {
  const dom = createDomFixture(code); t.after(() => dom.close());
  const sent = [entry('a', 'accepted'), entry('b', 'received'), entry('c', 'running'), entry('d', 'completed'),
    entry('e', 'failed', { receipt: { code: 'agent_aborted' } }), entry('f', 'failed', { error: 'No model' }), entry('g', 'uncertain')];
  const ids = movedOn => Array.from(dom.window.fixture.projectPendingIntents(
    [], sent, path, 'scope', {}, { movedOn }).pending, e => e.commandId).join(',');
  assert.equal(ids(false), 'a,b,c,e,f,g');
  assert.equal(ids(true), 'a,f,g', 'what omp has not taken yet, and what never reached it, still stands here');
});

test('a message omp is at work on does not wait in the bar while its row is below the window', t => {
  const dom = createDomFixture(code); t.after(() => dom.close());
  const sent = [entry('a', 'accepted'), entry('b', 'running'), entry('c', 'uncertain')];
  const ids = (hasLater, entries = sent, steering) => Array.from(dom.window.fixture.projectPendingIntents(
    [row('w', 'Something from an hour ago', NOW - 3_600_000)], entries, path, 'scope', {},
    { hasLater, queued: steering && { steering, followUp: [], liveSteered: 0 } }).pending, e => e.commandId).join(',');
  assert.equal(ids(false), 'a,b,c');
  assert.equal(ids(true), 'a,c');
  // One that omp takes on the way stays `received` until the turn ends; its queue says when it was taken.
  const steered = [entry('d', 'received'), entry('e', 'received')];
  assert.equal(ids(true, steered), 'd,e', 'with no word of the queue it may still be in it');
  assert.equal(ids(true, steered, ['message e']), '', 'd has its row further down, and e its chip');
});

test('a taken follow-up does not consume the only receipt for an unconfirmed send', t => {
  const dom = createDomFixture(code); t.after(() => dom.close());
  const sent = entry('own', 'running', { text: 'Continue' });
  const queue = { steering: [], followUp: ['Continue'], liveSteered: 0, followUpIds: ['taken-older'] };
  const ids = queued => Array.from(dom.window.fixture.projectPendingIntents(
    [], [sent], path, 'scope', {}, { queued },
  ).pending, e => e.commandId).join(',');
  assert.equal(ids(queue), 'own');
  assert.equal(ids({ ...queue, followUpIds: ['held-current'] }), '');
});

async function mountBar(t, entries) {
  const dom = createDomFixture(code), w = dom.window, f = w.fixture;
  w.Element.prototype.getAnimations = () => [];
  let mounted;
  await f.act(async () => { mounted = f.mount(entries); });
  t.after(async () => { try { await f.act(async () => mounted.unmount()); assert.deepEqual(dom.blocked, []); } finally { dom.close(); } });
  const doc = w.document;
  return {
    w, f,
    rows: () => [...doc.querySelectorAll('[data-testid="queued-message"]')],
    labels: () => [...doc.querySelectorAll('[data-testid="queued-message"] [role="status"]')].map(s => s.textContent),
    summary: () => doc.querySelector('[data-testid="queued-delivered-summary"]'),
    text: () => doc.querySelector('[data-testid="queued-messages"]')?.textContent ?? '',
    click: element => f.act(async () => { element.click(); }),
  };
}

test('a message the computer already has never says Sending…', async t => {
  const busy = { receipt: { code: 'agents_busy', error: 'Waiting for a free agent.' } };
  for (const [state, extra, label] of [
    ['accepted', {}, 'Queued'],
    ['received', {}, 'Queued'],
    ['running', {}, 'Delivered'],
    ['accepted', busy, 'Waiting for a free agent'],
    ['dispatching', { createdAt: Date.now() }, 'Sending…'],
  ]) {
    const f = await mountBar(t, [entry('c1', state, extra)]);
    assert.deepEqual(f.labels(), [label], state);
    assert.equal(f.summary(), null, 'one row is not worth a summary');
  }
});

test('delivered messages without a transcript row collapse to one expandable line', async t => {
  const delivered = ['accepted', 'received', 'running', 'running'].map((state, index) =>
    entry(`d${index}`, state, { createdAt: NOW + index }));
  const failed = entry('f1', 'failed', { createdAt: NOW + 10, error: 'agent_rejected: nope' });
  const f = await mountBar(t, [...delivered, failed]);
  assert.equal(f.summary().textContent, '4 messages delivered');
  // The summary and the one failed row: two lines, not five.
  assert.equal(f.rows().length, 1);
  assert.equal(f.rows()[0].getAttribute('data-command-id'), 'f1', 'actionable rows are never folded away');
  assert.equal(f.summary().querySelector('button').getAttribute('aria-expanded'), 'false');
  await f.click(f.summary().querySelector('button'));
  assert.equal(f.summary().querySelector('button').getAttribute('aria-expanded'), 'true');
  assert.equal(f.rows().length, 5);
  assert.deepEqual(f.labels().slice(0, 4), ['Queued', 'Queued', 'Delivered', 'Delivered']);
  await f.click(f.summary().querySelector('button'));
  assert.equal(f.rows().length, 1);
});

test('a held send keeps its own row beside the delivered summary', async t => {
  const held = entry('h1', 'accepted', { createdAt: NOW + 5, receipt: { code: 'agents_busy', error: 'Waiting' } });
  const delivered = [entry('d0', 'running'), entry('d1', 'received', { createdAt: NOW + 1 })];
  const f = await mountBar(t, [...delivered, held]);
  assert.equal(f.summary().textContent, '2 messages delivered');
  assert.deepEqual(f.labels(), ['Waiting for a free agent']);
});

test('a message goes from the bar only on word of the queue that is newer than the message', t => {
  const dom = createDomFixture(code); t.after(() => dom.close());
  const sent = entry('c1', 'received'), later = row('9', 'Said later', NOW + 60_000), queued = { steering: [], followUp: [], liveSteered: 0 };
  const pending = queueHeardAt => Array.from(dom.window.fixture.projectPendingIntents(
    [later], [sent], path, 'scope', {}, { queued, queueHeardAt, hasEarlier: true }).pending, e => e.commandId).join(',');
  assert.equal(pending(NOW - 1), 'c1', 'the queue was empty before the message got there');
  assert.equal(pending(NOW + 1), '');
});

test('a command handed to a desktop goes once it has run, whatever it left in the chat', t => {
  const dom = createDomFixture(code); t.after(() => dom.close());
  const sent = entry('c1', 'forwarded', { text: '/note' }), later = row('9', 'Said later', NOW + 60_000);
  const { projectPendingIntents, withLocalSendOwner } = dom.window.fixture, controller = {};
  const waiting = [withLocalSendOwner({ id: 'local:c1', role: 'user', text: '/note', parts: [], createdAt: new Date(NOW) }, sent, 'scope', controller, () => true)];
  const shown = busy => Array.from(projectPendingIntents([later, ...waiting], [sent], path, 'scope', controller, { waiting, busy }).messages, m => m.id).join(',');
  assert.equal(shown(true), 'row-9,local:c1', 'a turn runs, and nothing says that omp is past it');
  assert.equal(shown(false), 'row-9');
});
