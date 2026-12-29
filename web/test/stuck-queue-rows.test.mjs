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
import {OutgoingMessages} from ${source('app/chat/OutgoingMessages.tsx')};
import {projectPendingIntents} from ${source('runtime/browser-pending-presentation.ts')};
import {createOmpStore} from ${source('runtime/omp-store.ts')};
import {withLocalSendOwner} from ${source('domain/local-send-provenance.ts')};
const path='/synthetic/stuck';
const store=createOmpStore();store.setState({sessionPath:path});
const controller={getStore:()=>store};
window.fixture={act,projectPendingIntents,withLocalSendOwner,store,
 mount(pending){const r=createRoot(document.getElementById('root'));
  const onOutboxChange=value=>{window.fixture.outbox=value};
  const render=next=>r.render(h(OutgoingMessages,{controller,pending:next,onOutboxChange}));render(pending);return {render,unmount:()=>r.unmount()};}};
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

test('a bound but unconfirmed receipt cannot disappear behind an identical send from another phone', t => {
  const dom = createDomFixture(code); t.after(() => dom.close());
  const lost = entry('lost', 'uncertain', {
    text: 'Continue',
    receipt: { commandId: 'lost', sessionPath: path, state: 'uncertain', createdAt: NOW, updatedAt: NOW + 100 },
    receiptBinding: { version: 1, requestedSessionPath: path, canonicalSessionPath: path },
  });
  const twin = row('second', 'Continue', NOW + 5_000);
  const waiting = [{ ...row('lost', 'Continue', NOW), id: 'local:lost', sourceEntryId: undefined }];
  const ids = (messages, view = {}, intent = lost) => Array.from(dom.window.fixture.projectPendingIntents(
    messages, [intent], path, 'scope', {}, view).pending, e => e.commandId);
  assert.deepEqual(ids([twin]), ['lost'], 'after the app restarts');
  assert.deepEqual(ids([{ ...twin, slotKey: 'local:lost' }]), ['lost'], 'the transcript matched on words first');
  assert.deepEqual(ids([], { waiting, busy: true, queued: { steering: ['Continue'], followUp: [], liveSteered: 0 } }), ['lost']);
  const delivered = { ...lost, state: 'forwarded', receipt: { ...lost.receipt, state: 'forwarded' } };
  assert.deepEqual(ids([twin], {}, delivered), [], 'a receipt for that id does settle it');
});

for (const state of ['saved', 'dispatching']) test(`a ${state} send keeps its status when the other phone used the same words`, t => {
  const dom = createDomFixture(code); t.after(() => dom.close());
  const local = entry('first', state, { text: 'Continue' });
  const shown = { ...row('other', local.text, NOW + 200), slotKey: 'local:first' };
  // Nothing saved has left the phone; for a POST in flight the GET can beat it.
  const neverArrived = new Set(state === 'saved' ? [] : ['first']);
  const ids = (messages, view = {}, intent = local) => Array.from(dom.window.fixture.projectPendingIntents(
    messages, [intent], path, 'scope', {}, { ...view, neverArrived }).pending, e => e.commandId);
  const queued = { steering: [], followUp: ['Continue'], liveSteered: 0 };
  const waiting = [{ ...shown, id: 'local:first', sourceEntryId: undefined }];
  assert.deepEqual({ savedRow: ids([shown]), queueChip: ids([], { waiting, busy: true, queued }) },
    { savedRow: ['first'], queueChip: ['first'] });
  const later = { ...local, state: 'received', receipt: { createdAt: NOW, updatedAt: NOW + 200 } };
  assert.deepEqual(ids([shown], {}, later), [], 'a late answer for the right command wins');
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

for (const [how, state, reason] of [['its agent died', 'completed', 'agent_interrupted'], ['the daemon was started again', 'forwarded', 'agent_accepted_outcome_untracked']])
  test(`a message that waited in omp’s queue as ${how} goes back to the bar`, t => {
    const dom = createDomFixture(code); t.after(() => dom.close());
    const { projectPendingIntents, withLocalSendOwner } = dom.window.fixture, controller = {};
    const sent = entry('c1', state, { receipt: { code: reason, createdAt: NOW, updatedAt: NOW + 5_000 } });
    const echo = withLocalSendOwner({ ...row('c1', sent.text, NOW), id: 'local:c1', sourceEntryId: undefined }, sent, 'scope', controller, () => true);
    const shown = (saved, view = {}) => {
      const { messages, pending } = projectPendingIntents([...saved, ...view.waiting ?? []], [sent], path, 'scope', controller, view);
      return [...messages.map(message => message.id), ...pending.map(waits => `bar:${waits.commandId}`)].join(',');
    };
    const before = row('1', 'Before', NOW - 60_000), after = row('9', 'Said to the next agent', NOW + 60_000);
    assert.equal(shown([before], { waiting: [echo] }), 'row-1,bar:c1', 'not among the chat’s messages, as it is none');
    assert.equal(shown([before]), 'row-1,bar:c1', 'nor lost when the app was started again');
    assert.equal(shown([before, { ...row('2', sent.text, NOW + 1_000), startedAt: NOW }]), 'row-1,row-2', 'the agent had got to it');
    assert.equal(shown([before], { isStale: true }), 'row-1', 'an old copy of the chat, or rows that end further up, cannot say');
    assert.equal(shown([before, after], { isStale: true }), 'row-1,row-9,bar:c1', 'unless they go on past it');
    assert.equal(shown([before], { hasLater: true }), 'row-1,bar:c1', 'the reader is further up, and the rest has been read');
    const hidden = [{ ...row('2', sent.text, NOW + 1_000), startedAt: NOW }];
    assert.equal(shown([before], { left: hidden }), 'row-1', 'the agent had got to it, in a turn the chat has gone back from, or further down');
  });

for (const [state, reason] of [['completed', 'agent_interrupted'], ['forwarded', 'agent_accepted_outcome_untracked']])
  test(`a command that an agent was slow to start on is not said to be interrupted: ${reason}`, t => {
    const dom = createDomFixture(code); t.after(() => dom.close());
    const receipt = { code: reason, createdAt: NOW, updatedAt: NOW + 9_000 };
    const sent = [entry('c1', state, { text: '/note', receipt }), entry('c2', state, { text: '/todo', createdAt: NOW + 1, receipt })];
    const pending = (...saved) => Array.from(dom.window.fixture.projectPendingIntents(
      [row('1', 'Before', NOW - 60_000), ...saved], sent, path, 'scope', {}).pending, waits => waits.commandId).join(',');
    const first = row('2', 'Written out', NOW + 6_000), second = row('3', 'The other', NOW + 8_000);
    assert.equal(pending(first, second), '', 'sent again, they would run twice');
    assert.equal(pending(first), 'c1', 'one message is one command');
    assert.equal(pending(row('4', 'Said to the next agent', NOW + 60_000)), 'c1,c2');
  });

for (const state of ['dispatching', 'uncertain'])
  test(`an expanded template answered before confirmation stays out of the transcript: ${state}`, t => {
    const dom = createDomFixture(code); t.after(() => dom.close());
    const { projectPendingIntents, withLocalSendOwner } = dom.window.fixture, controller = {};
    const shift = 300_000, at = NOW - shift, text = '/lens Jasper';
    const shown = (intent, when, role = 'user') => {
      const echo = withLocalSendOwner({ ...row('one', intent.text, NOW), id: 'local:one', sourceEntryId: undefined }, intent, 'scope', controller, () => true);
      const prompt = { ...row('p', 'Reply with exactly: lensJasper', when), role, startedAt: when };
      const answer = { ...row('a', 'lensJasper', at + 900), role: 'assistant' };
      const { messages, pending } = projectPendingIntents([prompt, answer, echo], [intent], path, 'scope', controller,
        { waiting: [echo], clockShift: shift, isIdle: true });
      return [...messages.map(m => m.id), ...pending.map(e => `bar:${e.commandId}`)].join(',');
    };
    const sent = entry('one', state, { text });
    assert.equal(shown(sent, at + 30), 'row-p,row-a,bar:one', 'keep its own status until the computer answers');
    assert.equal(shown(sent, at - 1_000), 'row-p,row-a,bar:one', 'clock drift at the boundary');
    assert.equal(shown(sent, at - 1_001), 'row-p,row-a,local:one', 'too old to be the command');
    assert.equal(shown(sent, at + 30, 'assistant'), 'row-p,row-a,local:one', 'a reply alone is not an expansion');
    assert.equal(shown({ ...sent, state: 'saved' }, at + 30), 'row-p,row-a,local:one', 'not sent yet');
    assert.equal(shown({ ...sent, text: 'Another question' }, at + 30), 'row-p,row-a,local:one');
    const receipt = { createdAt: at + 10, updatedAt: at + 900 };
    assert.equal(shown({ ...sent, state: 'completed', receipt }, at + 30), 'row-p,row-a', 'one saved row after confirmation');
  });

test('a command held for want of a free agent is known by its row once omp has it', t => {
  const dom = createDomFixture(code); t.after(() => dom.close());
  const { projectPendingIntents, withLocalSendOwner } = dom.window.fixture, controller = {};
  const shown = (sent, ...saved) => {
    const waiting = [withLocalSendOwner({ id: 'local:c1', role: 'user', text: '/note', parts: [], createdAt: new Date(NOW) }, sent, 'scope', controller, () => true)];
    const { messages, pending } = projectPendingIntents([...saved, ...waiting], [sent], path, 'scope', controller, { waiting, busy: true });
    return [...messages.map(message => message.id), ...pending.map(waits => `bar:${waits.commandId}`)].join(',');
  };
  const typed = row('1', 'Typed there', NOW + 45_000), written = row('2', 'Written out', NOW + 89_000);
  const held = entry('c1', 'accepted', { text: '/note', receipt: { code: 'agents_busy', createdAt: NOW, updatedAt: NOW + 10 } });
  assert.equal(shown(held, typed), 'row-1,bar:c1');
  assert.equal(shown(entry('c1', 'running', { text: '/note', receipt: { createdAt: NOW, updatedAt: NOW + 90_000 } }), typed, written), 'row-1,row-2');
});

test('a message handed to a desktop waits in the bar while a turn runs', t => {
  const dom = createDomFixture(code); t.after(() => dom.close());
  const { projectPendingIntents, withLocalSendOwner } = dom.window.fixture, controller = {}, sent = entry('c1', 'forwarded', { receipt: { createdAt: NOW, updatedAt: NOW } });
  const waiting = [withLocalSendOwner({ ...row('c1', sent.text, NOW), id: 'local:c1', sourceEntryId: undefined }, sent, 'scope', controller, () => true)];
  const pending = busy => projectPendingIntents(waiting, [sent], path, 'scope', controller, { waiting, busy }).pending.length;
  assert.equal(pending(true), 1, 'not under the reply that is being written');
  assert.equal(pending(false), 0);
});

for (const state of ['received', 'forwarded'])
  test(`a quick reply cannot push a waiting prompt below its answer: ${state}`, t => {
    const dom = createDomFixture(code); t.after(() => dom.close());
    const { projectPendingIntents, withLocalSendOwner } = dom.window.fixture, controller = {};
    // The phone is five minutes ahead. The computer saw the send and started
    // the reply 620 ms later. The gap cost us word of it taking the prompt.
    const clockShift = 300_000, at = NOW - clockShift;
    const sent = entry('c1', state, { receipt: { createdAt: at + 10, updatedAt: at + 10 } });
    const echo = withLocalSendOwner({ ...row('c1', sent.text, NOW), id: 'local:c1', sourceEntryId: undefined }, sent, 'scope', controller, () => true);
    const answer = { ...row('reply', 'Done', at + 630), startedAt: at + 630, role: 'assistant' };
    const shown = (rows, view = {}, waiting = [echo]) => {
      const { messages, pending } = projectPendingIntents([...rows, ...waiting], [sent], path, 'scope', controller,
        { waiting, clockShift, hasEarlier: false, isIdle: true, ...view });
      return [...messages.map(message => message.id), ...pending.map(item => `bar:${item.commandId}`)].join(',');
    };
    assert.equal(shown([answer]), 'row-reply,bar:c1', 'keep a place for it until the file catches up');
    assert.equal(shown([{ ...answer, sourceEntryId: undefined }]), 'row-reply,bar:c1', 'the stream finished before the file arrived');
    assert.equal(shown([{ ...answer, startedAt: at - 5 }]), 'row-reply,local:c1', 'the previous reply started before this send');
    assert.equal(shown([answer], { hasEarlier: true, isIdle: false }), 'row-reply,bar:c1', 'the queue may still hold it');
    assert.equal(shown([answer], { hasEarlier: true }), 'row-reply', 'reading up to just below this send cannot revive its bubble');
    assert.equal(shown([row('mine', sent.text, at + 10), answer], {}, []), 'row-mine,row-reply');
  });

test('a desktop template still waits while the next page and its queue update are on the way', t => {
  const dom = createDomFixture(code); t.after(() => dom.close());
  const { projectPendingIntents, withLocalSendOwner } = dom.window.fixture, controller = {};
  // The desktop only acknowledges forwarding. The queue snapshot can still predate the handoff, even
  // if the phone sent the command long ago and the history window now ends above the newest rows.
  const shift = 30_000, at = NOW + 15_000;
  const sent = entry('c1', 'forwarded', { text: '/review it', receipt: { createdAt: at, updatedAt: at + 20 } });
  const echo = withLocalSendOwner({ ...row('c1', sent.text, NOW), id: 'local:c1', sourceEntryId: undefined }, sent, 'scope', controller, () => true);
  const expanded = 'Look over it with care';
  const shown = (when, followUp, left = []) => {
    const queued = followUp && { steering: [], followUp, liveSteered: 0 };
    const { messages, pending } = projectPendingIntents([echo], [sent], path, 'scope', controller, {
      queued, queueHeardAt: when + shift, clockShift: shift, waiting: [echo], left, busy: true, hasLater: true, isStale: true,
    });
    return [...messages.map(m => m.id), ...pending.map(e => `bar:${e.text}`), ...(followUp ?? [])];
  };
  assert.deepEqual(shown(at - 100, ['First']), ['bar:/review it', 'First']);
  assert.deepEqual(shown(at, []), ['bar:/review it'], 'the snapshot need not include a send in that millisecond');
  assert.deepEqual(shown(at + 50), ['bar:/review it'], 'nothing heard from the queue yet');
  assert.deepEqual(shown(at + 50, [expanded]), [expanded], 'one chip, no local twin');
  assert.deepEqual(shown(at + 90, []), [], 'a later queue confirms it has moved on');
  assert.deepEqual(shown(at - 100, [], [row('2', expanded, at + 10)]), [], 'already written further down');
});

async function mountBar(t, entries) {
  const dom = createDomFixture(code, { standstill: true }), w = dom.window, f = w.fixture;
  w.Element.prototype.getAnimations = () => [];
  w.HTMLElement.prototype.scrollIntoView = () => {};
  const observers = new Set();
  w.IntersectionObserver = class {
    constructor(cb) { this.cb = cb; }
    observe() { observers.add(this.cb); this.cb([{ isIntersecting: true }]); }
    disconnect() { observers.delete(this.cb); }
  };
  let mounted;
  await f.act(async () => { mounted = f.mount(entries); });
  t.after(async () => { try { await f.act(async () => mounted.unmount()); assert.deepEqual(dom.blocked, []); } finally { dom.close(); } });
  const doc = w.document;
  return {
    w, f,
    visible: isIntersecting => { for (const cb of observers) cb([{ isIntersecting }]); },
    pass: ms => f.act(() => dom.clock.pass(ms)),
    render: next => f.act(async () => mounted.render(next)),
    remount: next => f.act(async () => { mounted.unmount(); mounted = f.mount(next); }),
    rows: () => [...doc.querySelectorAll('[data-testid="queued-message"]')],
    labels: () => [...doc.querySelectorAll('[data-testid="queued-message"] [role="status"]')].map(s => s.textContent),
    summary: () => doc.querySelector('[data-testid="queued-delivered-summary"]'),
    text: () => doc.querySelector('[data-testid="queued-messages"]')?.textContent ?? '',
    click: element => f.act(async () => { element.click(); }),
  };
}

test('a retained send beside an identical queue chip shows the words once and keeps the status', async t => {
  const bar = await mountBar(t, [entry('own', 'dispatching', { text: 'Continue', createdAt: Date.now() })]);
  await bar.f.act(async () => bar.f.store.getState().setQueuedMessages({ steering: [], followUp: ['Continue'], liveSteered: 0 }));
  const [local, other] = bar.rows();
  assert.match(other.textContent, /Continue/);
  assert.match(local.textContent, /Sending/);
  const details = local.querySelector('details');
  assert.equal(details?.open, false);
  assert.match(details.textContent, /Continue/);
  await bar.click(details.querySelector('summary'));
  assert.equal(details.open, true);
});

test('a message the computer already has never says Sending…', async t => {
  const busy = { receipt: { code: 'agents_busy', error: 'Waiting for a free agent.' } };
  for (const [state, extra, label] of [
    ['accepted', {}, 'Queued'],
    ['received', {}, 'Queued'],
    ['running', {}, 'Delivered'],
    ['forwarded', {}, 'Queued'],
    ['accepted', busy, 'Waiting for an agent'],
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
  assert.equal(f.summary().textContent, '4 delivered');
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

for (const [state, reason] of [['completed', 'agent_interrupted'], ['forwarded', 'agent_accepted_outcome_untracked']])
  test(`an interruption before the first row held still has its words: ${reason}`, async t => {
    const dom = createDomFixture(code); t.after(() => dom.close());
    const receipt = { code: reason, createdAt: NOW, updatedAt: NOW + 400 };
    const sent = entry('mine', state, { text: '/review 1', receipt });
    const after = row('new', 'A later prompt', NOW + 30_000);
    const show = (messages, extra = {}) => dom.window.fixture.projectPendingIntents(messages, [sent], path, 'scope', {}, {
      hasEarlier: true, isIdle: true, clockShift: 300_000, ...extra,
    }).pending;
    const earlier = show([after]);
    assert.equal(earlier.length, 1, 'a new page cannot tell whether the previous agent got to it');
    const f = await mountBar(t, earlier), summary = f.w.document.querySelector('[data-testid="queued-earlier-summary"] button');
    assert.match(summary.textContent, /1 interrupted send to check/);
    assert.equal(f.rows().length, 0, 'do not present an older, possibly delivered command as unsent');
    await f.click(summary);
    assert.match(f.text(), /\/review 1/);
    assert.match(f.text(), /Check earlier messages before sending this again/);
    assert.doesNotMatch(f.text(), /stopped before it got to this|Try again|Send now/);
    assert.ok(f.rows()[0].querySelector('button[aria-label="Edit"]'));
    assert.ok(f.rows()[0].querySelector('button[aria-label="Discard message"]'));
    await f.click(summary);
    assert.equal(f.rows().length, 0);
    const expanded = row('old', 'Written out by the agent', NOW + 100);
    assert.equal(show([expanded, after]).length, 0, 'reading back proves it ran');
    assert.equal(show([after], { left: [expanded] }).length, 0, 'a tree move hid its row');
    assert.equal(show([after], { movedOn: true }).length, 0, 'the copy owns this send');
    assert.equal(show([after], { isStale: true }).length, 1, 'an old page that still goes past the interruption');
    assert.equal(Reflect.has(sent, 'beforeWindow'), false, 'the view did not edit the outbox');
  });

test('a new prompt after an interruption is not proof of a send from the previous process', t => {
  const dom = createDomFixture(code); t.after(() => dom.close());
  const receipt = { code: 'agent_interrupted', createdAt: NOW, updatedAt: NOW + 100 };
  for (const text of ['Continue', '/review 1']) {
    const sent = entry('mine', 'completed', { text, receipt });
    const after = row('other', text.startsWith('/') ? 'Unrelated' : text, NOW + 1_500);
    assert.equal(pendingIds(dom.window, [after], [sent], 0), 'mine', text);
  }
});

test('a message the agent never got to can be edited or discarded', async t => {
  const lost = entry('c1', 'completed', { receipt: { code: 'agent_interrupted', createdAt: NOW, updatedAt: NOW } });
  const f = await mountBar(t, [lost]);
  assert.deepEqual(f.labels(), ['Interrupted']);
  const buttons = [...f.rows()[0].querySelectorAll('button')].map(button => button.getAttribute('aria-label') ?? button.textContent);
  for (const name of [/^Edit/, /^Discard/]) assert.ok(buttons.some(label => name.test(label)), `${name} in ${buttons}`);
  assert.ok(!buttons.some(label => /^(Try again|Send now)/.test(label)), 'its command is spent');
});

test('a held send keeps its own row beside the delivered summary', async t => {
  const held = entry('h1', 'accepted', { createdAt: NOW + 5, receipt: { code: 'agents_busy', error: 'Waiting' } });
  const delivered = [entry('d0', 'running'), entry('d1', 'received', { createdAt: NOW + 1 })];
  const f = await mountBar(t, [...delivered, held]);
  assert.equal(f.summary().textContent, '2 delivered');
  assert.deepEqual(f.labels(), ['Waiting for an agent']);
});

test('a message goes from the bar only on word of the queue that is newer than the message', t => {
  const dom = createDomFixture(code); t.after(() => dom.close());
  const sent = entry('c1', 'received'), later = row('9', 'Said later', NOW + 60_000), queued = { steering: [], followUp: [], liveSteered: 0 };
  const pending = queueHeardAt => Array.from(dom.window.fixture.projectPendingIntents(
    [later], [sent], path, 'scope', {}, { queued, queueHeardAt, hasEarlier: true }).pending, e => e.commandId).join(',');
  assert.equal(pending(NOW - 1), 'c1', 'the queue was empty before the message got there');
  assert.equal(pending(NOW + 1), '');
});

test('a message sent before every row held goes once nothing runs, whatever is known of the queue', t => {
  const dom = createDomFixture(code); t.after(() => dom.close());
  const { projectPendingIntents, withLocalSendOwner } = dom.window.fixture, controller = {};
  const sent = entry('c1', 'forwarded'), later = row('9', 'Said later', NOW + 60_000);
  const waiting = [withLocalSendOwner({ ...row('c1', sent.text, NOW), id: 'local:c1', sourceEntryId: undefined }, sent, 'scope', controller, () => true)];
  const shown = view => projectPendingIntents([later, ...waiting], [sent], path, 'scope', controller, { waiting, ...view }).messages.map(message => message.id).join(',');
  assert.equal(shown({}), 'row-9,local:c1', 'a turn may run, and it can wait in the queue');
  assert.equal(shown({ isIdle: true }), 'row-9', 'its row is further up, with its answer');
  assert.equal(shown({ isIdle: true, hasEarlier: false }), 'row-9,local:c1', 'nothing is further up: it is still to come');
});

test('a command handed to a desktop goes once it has run, whatever it left in the chat', t => {
  const dom = createDomFixture(code); t.after(() => dom.close());
  const sent = entry('c1', 'forwarded', { text: '/note', receipt: { createdAt: NOW, updatedAt: NOW } }), later = { ...row('9', 'Said later', NOW + 60_000), role: 'assistant' };
  const { projectPendingIntents, withLocalSendOwner } = dom.window.fixture, controller = {};
  const waiting = [withLocalSendOwner({ id: 'local:c1', role: 'user', text: '/note', parts: [], createdAt: new Date(NOW) }, sent, 'scope', controller, () => true)];
  const shown = (busy, last = later, view) => {
    const { messages, pending } = projectPendingIntents([last, ...waiting], [sent], path, 'scope', controller, { waiting, busy, ...view });
    return [...messages.map(message => message.id), ...pending.map(waits => `bar:${waits.commandId}`)].join(',');
  };
  assert.equal(shown(true), 'row-9,bar:c1', 'a turn runs, and nothing says that omp is past it');
  assert.equal(shown(true, row('9', 'Written out', NOW + 1)), 'row-9', 'in other words, made as omp got the command');
  assert.equal(shown(true, row('9', 'Typed there', NOW + 60_000)), 'row-9,bar:c1', 'somebody else’s');
  const queued = { steering: ['Written out'], followUp: [], liveSteered: 0 };
  assert.equal(shown(true, later, { queued, queueHeardAt: NOW + 1 }), 'row-9', 'omp’s queue holds it, written out');
  assert.equal(shown(false), 'row-9,local:c1', 'nothing runs, and it can be about to');
  const without = { queued: { steering: [], followUp: [], liveSteered: 0 }, queueHeardAt: NOW + 1, hasEarlier: false };
  assert.equal(shown(false, later, without), 'row-9', 'omp’s queue is without it');
  assert.equal(shown(false, later, { ...without, isStale: true }), 'row-9,local:c1', 'what it left may be among what has not been read');
  assert.equal(shown(false, { ...later, createdAt: new Date(NOW - 1) }, without), 'row-9,local:c1', 'the chat has gained nothing since omp had it');
});

test('only the acknowledged send that was taken back leaves the bar, even after a crash', t => {
  const dom = createDomFixture(code); t.after(() => dom.close());
  const pending = (entries, withdrawnCommandIds) => Array.from(dom.window.fixture.projectPendingIntents(
    [], entries, path, 'scope', {}, { busy: true, queued: { steering: [], followUp: [], liveSteered: 0, withdrawnCommandIds } }).pending, e => e.commandId);
  const same = (id, state, code) => entry(id, state, { text: 'Again', receipt: { state, code, createdAt: NOW, updatedAt: NOW } });
  const got = [same('b', 'received'), same('a', 'received')];
  assert.deepEqual(pending(got, []), ['a', 'b']);
  assert.deepEqual(pending(got, ['b']), ['a']);
  assert.deepEqual(pending([same('b', 'completed', 'queued_message_removed'), same('a', 'completed', 'agent_interrupted')]), ['a']);
  for (const state of ['saved', 'uncertain', 'failed', 'dispatching']) assert.deepEqual(pending([same('b', state)], ['b']), ['b']);
});

const refused = entry('director', 'completed', { receipt: { code: 'agent_refused', createdAt: NOW, updatedAt: NOW + 500 } });
const dismissButton = row => row.querySelector('button[aria-label="Dismiss notification"]');

test('a refusal without a bubble stays in history once the next prompt is on file, unlike a delivery failure', t => {
  const dom = createDomFixture(code); t.after(() => dom.close());
  const sent = [refused, entry('lost', 'failed')];
  const before = row('earlier', 'Before', NOW - 1000), next = row('later', 'Next question', NOW + 5000);
  assert.equal(pendingIds(dom.window, [before], sent, 0), 'director,lost');
  assert.equal(pendingIds(dom.window, [before, next], sent, 0), 'lost');
  assert.equal(pendingIds(dom.window, [next], sent, 0), 'lost');
});

test('dismissal survives remount, but does not hide a later failure, another command or another chat', async t => {
  const first = entry('first', 'received'), second = entry('second', 'failed', { text: first.text });
  const bar = await mountBar(t, [first, second]);
  await bar.click(dismissButton(bar.rows()[0]));
  assert.equal(bar.f.outbox.count, 2);
  await bar.remount([{ ...first, updatedAt: NOW + 200 }, second]);
  assert.deepEqual(bar.rows().map(r => r.dataset.commandId), ['second']);
  await bar.f.act(async () => bar.f.store.setState({ sessionPath: '/another' }));
  assert.equal(bar.rows().length, 2);
  await bar.f.act(async () => bar.f.store.setState({ sessionPath: path }));
  assert.equal(bar.rows().length, 1);
  await bar.render([{ ...first, state: 'failed' }, second]);
  assert.deepEqual(bar.labels(), ['Not sent', 'Not sent']);
  assert.equal(bar.f.outbox.count, 2);
});

test('a completed refusal clears first, an unsent message can still be recovered from Outbox', async t => {
  const failed = entry('lost', 'failed');
  const bar = await mountBar(t, [refused, failed]);
  assert.deepEqual(bar.labels(), ['Refused', 'Not sent']);
  await bar.pass(9000);
  await bar.render([{ ...refused }, failed]); // receipt refresh, not a new timer
  await bar.pass(1000);
  assert.deepEqual(bar.labels(), ['Not sent']);
  await bar.pass(35000);
  assert.equal(bar.rows().length, 0);
  await bar.remount([refused, failed]);
  assert.equal(bar.rows().length, 0);
  await bar.render([failed]); // the transcript got the refused turn
  assert.equal(bar.f.outbox.count, 1);
  await bar.f.act(async () => bar.f.outbox.show());
  assert.equal(bar.rows().length, 0, 'Outbox does not put dismissed messages back in the conversation');
  const item = bar.w.document.querySelector('[data-testid="outbox-entry"]');
  assert.match(item.textContent, /Not sent/);
  assert.ok(item.querySelector('[aria-label="Edit"]'));
  await bar.render([]);
  assert.equal(bar.f.outbox, null);
});

test('a summary hides only its own sends and cannot hide the next delivery', async t => {
  const group = [entry('1', 'running'), entry('2', 'received'), entry('3', 'uncertain')];
  const bar = await mountBar(t, group);
  await bar.click(dismissButton(bar.summary()));
  assert.deepEqual(bar.labels(), ['Not confirmed']);
  await bar.render([...group, entry('4', 'received')]);
  assert.deepEqual(bar.labels(), ['Not confirmed', 'Queued']);
  await bar.pass(10000);
  assert.deepEqual(bar.labels(), ['Not confirmed']);
  assert.equal(bar.f.outbox.count, 4);
});

test('swipe in either direction hides one queue item, never edits, promotes or removes it', async t => {
  const bar = await mountBar(t, []);
  const queue = { steering: [], followUp: ['same', 'same'], followUpIds: ['a', 'b'], liveSteered: 0 };
  await bar.f.act(async () => bar.f.store.getState().setQueuedMessages(queue));
  const drag = (x, y, end = 'pointerup') => bar.f.act(async () => {
    const target = bar.rows()[0];
    target.setPointerCapture = () => {};
    for (const type of ['pointerdown', 'pointermove', end]) {
      target.dispatchEvent(new bar.w.PointerEvent(type, {
        pointerId: 1, isPrimary: true, bubbles: true, clientX: type === 'pointerdown' ? 0 : x, clientY: type === 'pointerdown' ? 0 : y,
      }));
    }
  });
  await drag(30, 0); await drag(60, 90); await drag(-80, 0, 'pointercancel');
  assert.equal(bar.rows().length, 2);
  await drag(-60, 5);
  assert.equal(bar.rows().length, 1);
  await drag(65, 5);
  assert.equal(bar.rows().length, 0);
  assert.equal(bar.f.outbox.count, 2);
  assert.deepEqual(bar.f.store.getState().queuedMessages, queue);
  await bar.f.act(async () => bar.f.store.getState().setQueuedMessages({ steering: [], followUp: [], liveSteered: 0 }));
  assert.equal(bar.f.outbox, null);
});

test('a notice received in the background gets its full reading time on return', async t => {
  const bar = await mountBar(t, []);
  const visibility = hidden => bar.f.act(async () => {
    Object.defineProperty(bar.w.document, 'hidden', { value: hidden, configurable: true });
    bar.w.document.dispatchEvent(new bar.w.Event('visibilitychange'));
  });
  await visibility(true);
  await bar.render([refused]);
  await bar.pass(60000);
  await visibility(false);
  await bar.pass(9999);
  assert.deepEqual(bar.labels(), ['Refused']);
  await bar.pass(1);
  assert.equal(bar.rows().length, 0);
});

test('a queue frame without IDs never persists text or hides another send with the same words', async t => {
  const bar = await mountBar(t, []);
  const update = followUp => bar.f.act(async () => bar.f.store.getState().setQueuedMessages({ steering: [], followUp, liveSteered: 0 }));
  await update(['private text']);
  await bar.click(dismissButton(bar.rows()[0]));
  assert.equal(bar.rows().length, 0);
  assert.doesNotMatch(JSON.stringify(bar.w.localStorage), /private text/);
  await update([]);
  await update(['private text']);
  assert.equal(bar.rows().length, 1);
});

test('opening a receipt pauses expiry without making a request or removing the send', async t => {
  const bar = await mountBar(t, [entry('recover', 'failed')]);
  const preview = bar.rows()[0], details = preview.querySelector('details');
  assert.equal(details.open, false);
  await bar.click(details.querySelector('summary'));
  assert.equal(details.open, true);
  assert.ok(details.querySelector('button[aria-label="Edit"]'));
  details.dispatchEvent(new bar.w.Event('toggle'));
  await bar.pass(60000);
  assert.equal(bar.rows().length, 1);
  await bar.click(details.querySelector('summary'));
  details.dispatchEvent(new bar.w.Event('toggle'));
  await bar.pass(45000);
  assert.equal(bar.rows().length, 0);
  assert.equal(bar.f.outbox.count, 1);
});

test('a reader looking at an earlier turn does not miss a refusal', async t => {
  const bar = await mountBar(t, [refused]);
  bar.visible(false);
  await bar.pass(60000);
  assert.deepEqual(bar.labels(), ['Refused']);
  bar.visible(true);
  await bar.pass(10000);
  assert.equal(bar.rows().length, 0);
});
