import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
const code = await bundleDomFixture(`
import { createElement as h, act } from ${JSON.stringify(require.resolve('react'))};
import { createRoot } from ${JSON.stringify(require.resolve('react-dom/client'))};
import { UnderReply } from ${JSON.stringify(resolve(root, 'web/src/app/chat/UnderReply.tsx'))};
import { HeldRows } from ${JSON.stringify(resolve(root, 'web/src/app/chat/under-reply.ts'))};
import { Opening } from ${JSON.stringify(resolve(root, 'web/src/app/chat/OpenReveal.tsx'))};
import { forgetMadeFiles } from ${JSON.stringify(resolve(root, 'web/src/app/chat/made-files-known.ts'))};
import { entriesToUiMessages } from ${JSON.stringify(resolve(root, 'web/src/domain/messages.ts'))};
import { noteDaemonReachable } from ${JSON.stringify(resolve(root, 'web/src/runtime/daemon-reachability.ts'))};
const mounted = createRoot(document.getElementById('root')), onOpen = () => {}, shown = { revealed: true, fade: false, onReveal() {} };
window.fixture = {
  act, forgetMadeFiles, entriesToUiMessages, noteDaemonReachable,
  show: (summary, more, rooms, revealed = true) => act(async () => mounted.render(h(HeldRows.Provider, { value: rooms ?? null },
   h(Opening.Provider, { value: { ...shown, revealed } },
    h(UnderReply, { session: '/home/me/.omp/chat.jsonl', summary: { startedAt: 1000, stopped: false, error: false, whole: true, turn: [summary.reply], ...summary }, settled: true, hasEarlier: true, onOpen, ...more }, h('footer')))))),
  unmount: () => act(async () => mounted.unmount()),
};
`);

/** A phone with what it kept from last time, and a computer that answers when told to. */
function phone(t, kept = {}) {
  const dom = createDomFixture(code, { standstill: true }), w = dom.window, asked = [], open = [], observers = new Set();
  for (const [key, value] of Object.entries(kept)) w.localStorage.setItem(key, value);
  // Everything is on screen until `leave`.
  w.IntersectionObserver = class {
    constructor(tell) { this.tell = tell }
    observe() { observers.add(this); this.tell([{ isIntersecting: true }]) }
    disconnect() { observers.delete(this) }
  };
  w.fetch = (url, options) => new Promise((answer, fail) => {
    const { pathname, search } = new URL(url, 'http://pulse');
    if (pathname === '/api/raw') return; // A thumbnail.
    const body = options?.body ? JSON.parse(options.body) : Object.fromEntries(new URLSearchParams(search));
    asked.push([pathname.slice(5), body.paths ?? body.calls ?? body.reply]);
    open.push({ body, answer: (value, status = 200) => answer(new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })), fail });
  });
  const after = (ms) => w.fixture.act(() => dom.clock.pass(ms));
  const f = {
    w, asked, after,
    show: async (summary, more) => { await w.fixture.show(summary, more); await after(300) },
    /** Answers the oldest question: with these files or this body, or with every file it asked about. */
    answer: async (value, status) => {
      const { body, answer } = open.shift();
      answer(value ?? { files: body.paths.map((path) => ({ path, size: 2048, mtime: 9_000_000 })) }, status);
      await after(20);
    },
    lose: async () => { open.shift().fail(new TypeError('Failed to fetch')); await after(20) },
    leave: () => w.fixture.act(async () => { for (const one of [...observers]) one.tell([{ isIntersecting: false }]) }),
    names: () => [...w.document.querySelectorAll('[data-testid="made-file"]')].map((row) => row.getAttribute('aria-label').replace('Open ', '')),
    /** Rows that take up height: files, "Show all" and the room kept. */
    rows: () => w.document.querySelectorAll('[data-testid="made-file"], [data-testid="made-files-all"], [data-testid="made-files-place"] > div').length,
    checks: () => w.document.querySelector('[data-testid="turn-checks"]')?.textContent ?? (w.document.querySelector('[data-testid="turn-checks-place"]') ? '…' : null),
  };
  t.after(async () => { await w.fixture.unmount(); dom.close() });
  return f;
}
const reply = { id: 'live-1', role: 'assistant', text: 'The chart is in `out/chart.png`.', parts: [], sourceEntryId: 'e9' };
const command = (command, more) => ({ id: 'm1', role: 'assistant', text: '', parts: [{ kind: 'tool', callId: 'c1', name: 'bash', args: { command }, state: 'ok', ...more }] });
const changed = (...names) => ({ files: names.map((path, index) => ({ path, size: 10, mtime: 9_000 - index, named: path.startsWith('named') })) });

test('a reply keeps its list while the computer saves it', async (t) => {
  const f = phone(t);
  await f.show({ reply });
  assert.deepEqual(f.names(), [], 'nothing is claimed before the computer has said so');
  await f.answer();
  assert.deepEqual(f.names(), ['chart.png']);
  let gone = 0;
  const watch = new f.w.MutationObserver(() => { if (!f.names().length) gone += 1 });
  watch.observe(f.w.document.body, { childList: true, subtree: true });
  await f.show({ reply: { ...reply, id: 'e9', slotKey: 'live-1' } });
  assert.deepEqual([f.names(), gone, f.asked.length], [['chart.png'], 0, 1]);
});

test('the next time the list is there from the start, and is asked for once more', async (t) => {
  const first = phone(t);
  await first.show({ reply, turn: [command('python report.py'), reply] });
  await first.answer();
  await first.answer(changed('out/table.csv', 'out/plan.pdf'));
  await first.show({ reply: { ...reply, id: 'e9', slotKey: 'live-1' }, turn: [command('python report.py'), reply] });
  const kept = Object.fromEntries(Object.entries(first.w.localStorage));

  const later = phone(t, kept);
  await later.show({ reply: { ...reply, id: 'e9' }, turn: [command('python report.py'), reply] });
  assert.deepEqual([later.names(), later.asked], [['chart.png', 'table.csv', 'plan.pdf'], [['file-info', ['out/chart.png', 'out/table.csv', 'out/plan.pdf']]]], 'the folder is looked through once');
  await later.answer({ files: [{ path: 'out/chart.png', size: 9, mtime: 9_500_000 }, { path: 'out/table.csv', size: 10, mtime: 9_000 }, { path: 'out/plan.pdf', size: 10, mtime: 12_000 }] });
  assert.deepEqual(later.names(), ['chart.png', 'table.csv'], 'one that another command wrote anew is no longer this reply’s');
  assert.equal(later.rows(), 3, 'and its row leaves only out of sight');
  await later.leave();
  assert.equal(later.rows(), 2);

  later.w.fixture.forgetMadeFiles();
  assert.doesNotMatch(JSON.stringify(Object.entries(later.w.localStorage)), /chart|chat\.jsonl/, 'unpairing leaves no name behind');
});

test('files a script left behind are listed, and the ones nobody named say how they were found', async (t) => {
  const f = phone(t), quiet = { ...reply, text: 'Done.' };
  await f.show({ reply: quiet, turn: [command('python report.py'), quiet] });
  assert.deepEqual(f.asked, [['changed-files', ['c1']]]);
  await f.answer(changed('named.pdf', 'out/other.png'));
  await f.leave();
  const rows = [...f.w.document.querySelectorAll('[data-testid="made-file"]')].map((row) => row.textContent);
  assert.deepEqual(rows, ['named.pdfPDF · 10 B', 'other.pngChanged by a command · out/']);
});

test('the folder is not looked through for a turn that only read and checked, nor before the reply is saved', async (t) => {
  const f = phone(t), quiet = { ...reply, text: 'Done.' };
  await f.show({ reply: quiet, turn: [command('ls -la && cargo test'), quiet] });
  assert.equal(f.rows(), 0);
  const unsaved = { ...quiet, sourceEntryId: undefined };
  await f.show({ reply: unsaved, turn: [command('python a.py'), unsaved] });
  assert.deepEqual([f.asked, f.rows()], [[], 1]);
  await f.show({ reply: quiet, turn: [command('python a.py'), quiet] });
  assert.equal(f.asked.length, 1);
});

test('the room for files is there before them and stays as high until it is out of sight', async (t) => {
  const f = phone(t), quiet = { ...reply, text: 'Done.' };
  await f.show({ reply: quiet, turn: [command('python a.py'), quiet] });
  assert.equal(f.rows(), 1);
  await f.answer(changed('a.png', 'b.png', 'c.png', 'd.png', 'e.png'));
  assert.deepEqual([f.rows(), f.names()], [1, []], 'five files in a room for one');
  assert.equal(f.w.document.querySelector('[data-testid="made-files-all"]').textContent, 'Show 5 files');
  await f.leave();
  assert.deepEqual([f.rows(), f.names()], [4, ['a.png', 'b.png', 'c.png']]);

  const none = phone(t);
  await none.show({ reply: quiet, turn: [command('python a.py'), quiet] });
  await none.answer(changed());
  assert.equal(none.rows(), 1);
  await none.leave();
  assert.equal(none.rows(), 0);
});

test('a device that may not look, and a computer out of reach, claim nothing', async (t) => {
  const f = phone(t), quiet = { ...reply, text: 'Done.' }, turn = [command('python a.py'), quiet];
  await f.show({ reply: quiet, turn });
  await f.lose();
  assert.deepEqual([f.names(), f.asked.length], [[], 1]);
  await f.w.fixture.act(async () => f.w.fixture.noteDaemonReachable());
  assert.equal(f.asked.length, 2);
  await f.answer({ ok: false, error: 'read only' }, 403);
  await f.w.fixture.act(async () => f.w.fixture.noteDaemonReachable());
  assert.deepEqual([f.names(), f.asked.length], [[], 2]);
});

test('a turn whose beginning is not on the phone is read whole before anything is said of its checks', async (t) => {
  const f = phone(t), quiet = { ...reply, text: 'Done.' };
  const turn = [command('cargo test'), quiet];
  await f.show({ reply: quiet, turn, whole: false });
  assert.equal(f.checks(), '…');
  assert.deepEqual(f.asked, [['turn-work', 'e9']]);
  const said = (id, content) => ({ type: 'message', id, timestamp: '2026-12-23T03:20:38.782Z', message: { role: 'assistant', content } });
  const call = (id, name, args) => said(`a${id}`, [{ type: 'toolCall', id, name, arguments: args }]);
  const result = (id, toolName, details, isError = false) => ({ type: 'message', id: `r${id}`, message: { role: 'toolResult', toolCallId: id, toolName, content: [], details, isError } });
  const entries = [
    { type: 'message', id: 'u1', timestamp: '2026-12-23T03:20:37.782Z', message: { role: 'user', content: 'Go' } },
    call('c0', 'bash', { command: 'cargo clippy' }), result('c0', 'bash', { exitCode: 101 }, true),
    call('c1', 'bash', { command: 'cargo test' }), result('c1', 'bash', { exitCode: 0 }), said('e9', [{ type: 'text', text: 'Done.' }]),
  ];
  await f.answer({ ok: true, whole: true, entries });
  assert.equal(f.checks(), '1 of 2 checks failed');

  const long = phone(t);
  await long.show({ reply: quiet, turn, whole: false });
  await long.answer({ ok: true, whole: false, entries: entries.slice(3) });
  await long.leave();
  assert.equal(long.checks(), null);
  // With nothing above it on the computer either, what is here is all there is.
  await long.show({ reply: quiet, turn, whole: false }, { hasEarlier: false });
  assert.equal(long.checks(), '1 check passed');
});

test('a check opens to its command and what it printed', async (t) => {
  const f = phone(t), quiet = { ...reply, text: 'All good.' };
  await f.show({ reply: quiet, turn: [command('cd web && npm test', { state: 'error', output: '3 failing', shell: { kind: 'exit', code: 1 }, startedAt: 1, endedAt: 2 }), quiet] });
  assert.equal(f.checks(), '1 check failed');
  const click = (selector) => f.w.fixture.act(async () => f.w.document.querySelector(selector).click());
  await click('[data-testid="turn-checks-toggle"]');
  assert.equal(f.w.document.querySelector('[data-testid="turn-check"]').textContent, 'npm testFailed · exit 1 · in web');
  await click('[data-testid="turn-check"] button');
  assert.match(f.w.document.querySelector('[data-testid="tool-detail"]').textContent, /3 failing/);
});

test('a turn that was stopped is not told off for running no checks', async (t) => {
  const f = phone(t), quiet = { ...reply, text: 'Done.' };
  const edit = { id: 'm2', role: 'assistant', text: '', parts: [{ kind: 'tool', callId: 'w', name: 'write', args: { path: 'src/a.rs' }, state: 'ok' }] };
  await f.show({ reply: quiet, turn: [edit, quiet] });
  assert.equal(f.checks(), 'No checks ran');
  await f.show({ reply: quiet, turn: [edit, quiet], stopped: true });
  assert.equal(f.checks(), null);
});


test('returning keeps the room for a partial turn until it has actually gone off screen', async (t) => {
  const first = phone(t), quiet = { ...reply, text: 'Done.' };
  const visit = { before: undefined, now: new Map() };
  await first.w.fixture.show({ reply: quiet, whole: false }, {}, visit);
  assert.equal(visit.now.size, 2, 'room for checks and files');
  const back = phone(t), rooms = { before: new Map(visit.now), now: new Map() };
  await back.w.fixture.show({ reply: quiet }, {}, rooms, false);
  assert.equal(back.checks(), '…');
  assert.equal(back.rows(), 1);
  await back.w.fixture.show({ reply: quiet }, {}, rooms, true);
  assert.equal(rooms.now.size, 2);
  await back.leave();
  assert.equal(back.checks(), null);
  assert.equal(back.rows(), 0);
  assert.equal(rooms.now.size, 0);
});
