import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
const cwd = '/workspace/mobile app';
const sessionPath = '/synthetic/sessions/chat.jsonl';
const code = await bundleDomFixture(`
  import { createElement as h, act } from ${JSON.stringify(require.resolve('react'))};
  import { createRoot } from ${JSON.stringify(require.resolve('react-dom/client'))};
  import { JobsPanel } from ${JSON.stringify(resolve(root, 'web/src/app/tools/JobsPanel.tsx'))};
  import { McpPanel } from ${JSON.stringify(resolve(root, 'web/src/app/tools/McpPanel.tsx'))};
  const root = createRoot(document.getElementById('root'));
  window.fixture = {
    act,
    render: (panel, props) => root.render(panel ? h(panel === 'jobs' ? JobsPanel : McpPanel, props) : null),
    unmount: () => root.unmount(),
  };
`);

const now = Date.now();
const unit = { id: 'proc:dev', label: 'App preview', kind: 'proc', state: 'running', startedAt: now - 330_000 };
const service = { id: 'mcp:remote', label: 'Other project', kind: 'mcp', state: 'ready' };
const server = { name: 'calendar', enabled: true, status: 'Connected', transport: 'http', toolCount: 1 };
const otherServer = { name: 'files', enabled: false, status: 'Disconnected', transport: 'stdio', toolCount: 0, error: 'Connection closed' };
const json = (body, status = 200) => Response.json(body, { status });
const jobs = (list) => json({ ok: true, jobs: list });
const noLogs = () => json({ ok: true, lines: [] });
const servers = (...list) => json({ ok: true, servers: list });
const output = (text) => json({ ok: true, output: text });
const refusal = () => json({ ok: false, code: 'session_owned_by_terminal', error: 'Opaque desktop lock details' });

async function fixture(t, panel, reply) {
  const dom = createDomFixture(code);
  const w = dom.window;
  w.Date.now = () => now;
  const { act, render } = w.fixture;
  const calls = [], copies = [], intervals = new Map();
  let nextTimer = 0;
  let visibilityState = 'visible';
  Object.defineProperty(w.document, 'visibilityState', { configurable: true, get: () => visibilityState });
  Object.defineProperty(w.navigator, 'clipboard', { value: { writeText: async (text) => { copies.push(text); } } });
  w.localStorage.setItem('omp-remote-token', 'synthetic-token');
  w.setInterval = (fn, ms) => { intervals.set(++nextTimer, { fn, ms }); return nextTimer; };
  w.clearInterval = (id) => { intervals.delete(id); };
  w.fetch = (input, init) => {
    const url = new URL(input, w.location.origin);
    const call = { path: url.pathname, query: Object.fromEntries(url.searchParams), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    return Promise.resolve(reply(call));
  };
  const settle = () => new Promise((done) => setImmediate(done));
  const run = (f) => act(async () => { f(); await settle(); });
  t.after(async () => {
    try { await run(w.fixture.unmount); assert.deepEqual(dom.blocked, []); } finally { dom.close(); }
  });
  const mount = (next, props = { cwd, sessionPath }) => run(() => render(next, props));
  await mount(panel);
  const button = (name) => [...w.document.querySelectorAll('button, [role="switch"]')]
    .find((control) => (control.getAttribute('aria-label') ?? control.textContent.trim()) === name);
  return {
    w, calls, copies, intervals, mount, run, button,
    text: () => w.document.getElementById('root').textContent,
    /** Opens the first job's row, where its actions and its log are. */
    open: () => run(() => w.document.querySelector('[aria-label="Jobs and services"] [data-slot="row"]').click()),
    click: (name) => run(() => { const control = button(name); assert.ok(control, `button ${name} exists`); control.click(); }),
    show: (visible) => run(() => { visibilityState = visible ? 'visible' : 'hidden'; w.document.dispatchEvent(new w.Event('visibilitychange')); }),
    tick: () => run(() => { for (const { fn } of intervals.values()) fn(); }),
  };
}

test('jobs show state, kind and age; All projects requests the wider list', async (t) => {
  const f = await fixture(t, 'jobs', (call) => jobs(call.query.all === '1' ? [unit, service] : [unit]));
  assert.equal(f.calls[0].path, '/api/omp/jobs');
  assert.equal(f.calls[0].query.cwd, cwd);
  assert.notEqual(f.calls[0].query.all, '1');
  assert.match(f.text(), /App preview.*proc.*5m ago.*running/is);
  assert.doesNotMatch(f.text(), /Other project/);
  await f.click('All projects');
  assert.equal(f.calls.at(-1).query.all, '1');
  assert.match(f.text(), /Other project.*mcp.*ready/is);
});

test('job polling is bounded, skips overlapping reads, and stops when hidden or closed', async (t) => {
  let resolveSlow;
  const slow = new Promise((done) => { resolveSlow = done; });
  let reads = 0;
  const f = await fixture(t, 'jobs', () => ++reads === 2 ? slow : jobs([unit]));
  assert.equal(f.intervals.size, 1);
  const [{ fn: stale, ms }] = f.intervals.values();
  assert.ok(ms >= 3_000 && ms <= 15_000);
  await f.tick();
  await f.tick();
  assert.equal(reads, 2, 'a slow request does not pile up');
  await f.run(() => resolveSlow(jobs([unit])));
  await f.show(false);
  assert.equal(f.intervals.size, 0);
  await f.run(stale);
  assert.equal(reads, 2);
  await f.show(true);
  assert.equal(reads, 3, 'showing the page catches up immediately');
  const [{ fn: previousVisit }] = f.intervals.values();
  await f.mount(null);
  assert.equal(f.intervals.size, 0);
  await f.run(previousVisit);
  await f.show(false);
  await f.show(true);
  assert.equal(reads, 3, 'a closed panel never polls again');
});

test('jobs distinguish empty and unavailable lists', async (t) => {
  let read = 0;
  const f = await fixture(t, 'jobs', () => ++read === 1 ? jobs([]) : json({ ok: false, error: 'omp ps is not available on this host' }, 503));
  assert.match(f.text(), /Nothing running/);
  await f.tick();
  assert.match(f.text(), /Jobs and services unavailable/);
  assert.match(f.text(), /omp ps is not available on this host/);
});

test('job logs request a bounded tail and refresh and copy exactly what is shown', async (t) => {
  let logsRead = 0;
  const f = await fixture(t, 'jobs', (call) => call.path === '/api/omp/jobs/logs'
    ? json({ ok: true, lines: [` tail ${++logsRead}`, '', 'done'] }) : jobs([unit]));
  await f.open();
  assert.deepEqual(f.calls.at(-1).query, { id: unit.id, cwd, lines: '200' });
  assert.equal(f.w.document.querySelector('pre').textContent, ' tail 1\n\ndone');
  assert.doesNotMatch(f.text(), /tail 2/);
  const trigger = f.w.document.querySelector('[data-testid="job-logs-tail"]');
  assert.ok(trigger);
  await f.run(() => trigger.click());
  const option50 = f.w.document.querySelector('[data-testid="job-logs-tail-50"]');
  assert.ok(option50);
  await f.run(() => option50.click());
  assert.equal(f.calls.at(-1).query.lines, '50');
  await f.click('Refresh logs');
  assert.equal(f.calls.at(-1).query.lines, '50');
  assert.equal(f.w.document.querySelector('pre').textContent, ' tail 3\n\ndone');
  await f.click('Copy logs');
  assert.deepEqual(f.copies, [' tail 3\n\ndone']);
});

test('Kill needs confirmation; actions show progress, then retain omp errors or refresh the list', async (t) => {
  let complete;
  const pending = new Promise((done) => { complete = done; });
  const f = await fixture(t, 'jobs', (call) => call.path.endsWith('/logs') ? noLogs() : call.method !== 'POST' ? jobs([unit]) : call.body.action === 'kill' ? pending : json({ ok: true }));
  const posts = () => f.calls.filter((call) => call.method === 'POST');
  await f.open();
  await f.click('Kill');
  assert.match(f.text(), /Kill App preview\?/);
  assert.equal(posts().length, 0);
  await f.click('Cancel');
  assert.equal(posts().length, 0);
  await f.click('Kill');
  await f.click('Kill App preview');
  assert.deepEqual(posts()[0].body, { id: unit.id, action: 'kill', cwd });
  assert.match(f.text(), /Killing App preview/);
  assert.equal(f.button('Stop').disabled, true);
  await f.run(() => complete(json({ ok: false, error: 'App preview was restarted since it was listed' }, 409)));
  assert.match(f.text(), /App preview was restarted since it was listed/);
  await f.tick();
  assert.match(f.text(), /App preview was restarted since it was listed/, 'background refresh does not erase the action error');
  await f.click('Stop');
  assert.equal(posts().at(-1).body.action, 'stop');
  assert.equal(f.calls.at(-1).method, 'GET');
  await f.click('Restart');
  assert.equal(posts().at(-1).body.action, 'restart');
  assert.equal(f.calls.at(-1).method, 'GET');
});

test('a newly started instance needs its own kill confirmation', async (t) => {
  let startedAt = unit.startedAt;
  const f = await fixture(t, 'jobs', (call) => call.path.endsWith('/logs') ? noLogs() : jobs([{ ...unit, startedAt }]));
  await f.open();
  await f.click('Kill');
  assert.ok(f.button('Kill App preview'));
  startedAt += 200_000;
  await f.tick();
  assert.equal(f.button('Kill App preview'), undefined);
  assert.equal(f.calls.some((call) => call.method === 'POST'), false);
});

test('MCP rows show status, transport, counts and errors; actions display the command output', async (t) => {
  let enabled = true;
  const f = await fixture(t, 'mcp', (call) => {
    if (call.method === 'GET') return servers({ ...server, enabled }, otherServer);
    if (call.body.action === 'disable') enabled = false;
    if (call.body.action === 'enable') enabled = true;
    return output(`omp result: ${call.body.action}`);
  });
  assert.equal(f.calls[0].path, '/api/omp/mcp');
  assert.equal(f.calls[0].query.sessionPath, sessionPath);
  assert.match(f.text(), /calendar.*Connected.*http.*1 tool/is);
  assert.match(f.text(), /files.*Disconnected.*stdio.*0 tools.*Connection closed/is);
  const calendar = () => f.w.document.querySelector('[aria-label="calendar actions"]');
  const action = (name) => f.run(() => {
    const button = [...calendar().querySelectorAll('button, [role="switch"]')].find((b) => b.getAttribute('aria-label') === name);
    assert.ok(button, `calendar action ${name} exists`);
    button.click();
  });
  for (const [label, wire] of [['Test calendar', 'test'], ['Reconnect calendar', 'reauth'], ['calendar', 'disable'], ['calendar', 'enable'], ['Reload', 'reload']]) {
    if (wire === 'reload') await f.click(label);
    else await action(label);
    const post = f.calls.filter((call) => call.method === 'POST').at(-1);
    assert.deepEqual(post.body, { sessionPath, action: wire, ...(wire === 'reload' ? {} : { name: 'calendar' }) });
    assert.match(f.text(), new RegExp(`omp result: ${wire}`));
  }
});

test('a typed MCP desktop refusal explains where to act instead of showing a misleading empty list', async (t) => {
  const f = await fixture(t, 'mcp', refusal);
  assert.match(f.text(), /Change these on your computer/);
  assert.doesNotMatch(f.text(), /Opaque desktop lock details|No MCP servers/);
  assert.equal(f.button('Reload'), undefined);
});

test('MCP stops offering changes after the terminal takes over', async (t) => {
  const f = await fixture(t, 'mcp', (call) => call.method === 'POST' ? refusal() : servers(server));
  await f.click('Test calendar');
  assert.match(f.text(), /Change these on your computer/);
  assert.equal(f.button('Test calendar'), undefined);
  assert.equal(f.button('Reload'), undefined);
});
