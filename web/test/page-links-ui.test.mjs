import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
const react = JSON.stringify(require.resolve('react'));
// The real Markdown, links, chips and provider; the sheet records what it was asked to open.
const stubs = [{
  name: 'file-viewer-stub',
  resolveId: (id) => id === '@/app/tools/FileViewer' ? '\0file-viewer' : null,
  load: (id) => id === '\0file-viewer'
    ? `export function FileViewer({ open, path, sessionPath }) {
         if (open) window.viewed = { path, sessionPath };
         return null;
       }`
    : null,
}, {
  name: 'page-preview-stub',
  resolveId: (id) => id === '@/app/chat/PagePreviewSheet' ? '\0page-sheet' : null,
  load: (id) => id === '\0page-sheet'
    ? `import { createElement as h } from ${react};
       export function PagePreviewSheet({ open, target, sessionPath }) {
         return open ? h('div', { 'data-testid': 'page-sheet', 'data-target': JSON.stringify(target), 'data-session': sessionPath ?? '' }) : null;
       }`
    : null,
}];
const code = await bundleDomFixture(`
import { createElement as h, act } from ${react};
import { createRoot } from ${JSON.stringify(require.resolve('react-dom/client'))};
import { Markdown, markdownReady } from ${JSON.stringify(resolve(root, 'web/src/components/markdown.tsx'))};
import { SessionResources } from ${JSON.stringify(resolve(root, 'web/src/app/parts/SessionResources.tsx'))};
import { MessageParts } from ${JSON.stringify(resolve(root, 'web/src/app/parts/MessageParts.tsx'))};
window.fixture = { act, ready: markdownReady, mount(text, session) {
  const r = createRoot(document.getElementById('root'));
  const md = h(Markdown, { onOpenPath: (p) => (window.opened ??= []).push(p) }, text);
  const row = (port,path) => {
    const value = 'http://localhost:' + port;
    return h(MessageParts, { sessionPath:path, message:{id:String(port),role:'assistant',text:value,parts:[{kind:'text',text:value}]} });
  };
  r.render(session === null ? md : h(SessionResources, { sessionPath: session },
    session === '/chat' ? h('main',null,row(3000,session),row(3001,session),row(3002,'/agent')) : md));
  return r;
} };`, stubs);

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const REPLY = 'Running at http://localhost:5173/app. Report: [the report](/tmp/report.html), API on `http://127.0.0.1:8000`, '
  + 'page out/index.html, source src/main.ts and [docs](https://example.com/guide). See [the figures](out/figures.csv).';

async function mount(t, session = '/s/session.jsonl', text = REPLY) {
  const dom = createDomFixture(code), w = dom.window, { act } = w.fixture;
  w.console.error = () => {};
  let r;
  await w.fixture.ready();
  await act(async () => { r = w.fixture.mount(text, session); });
  await act(async () => { await sleep(100); });
  t.after(async () => { try { await act(async () => r.unmount()); assert.deepEqual(dom.blocked, []); } finally { dom.close(); } });
  const q = (selector) => [...w.document.querySelectorAll(selector)];
  const openFrom = async (element) => {
    await act(async () => { element.click(); await sleep(20); });
    const sheet = w.document.querySelector('[data-testid="page-sheet"]');
    return sheet ? { target: JSON.parse(sheet.getAttribute('data-target')), session: sheet.getAttribute('data-session') } : null;
  };
  return { w, q, openFrom };
}

test('localhost URLs and HTML paths an agent sends open as page previews of its conversation', async (t) => {
  const { w, q, openFrom } = await mount(t);
  const links = q('[data-testid="page-link"]');
  assert.deepEqual(links.map((l) => l.textContent), ['http://localhost:5173/app', 'the report', 'http://127.0.0.1:8000']);
  assert.deepEqual(await openFrom(links[0]), { target: { kind: 'port', port: 5173, path: '/app', label: 'localhost:5173/app' }, session: '/s/session.jsonl' });
  assert.deepEqual((await openFrom(links[1])).target, { kind: 'file', path: '/tmp/report.html', label: 'report.html' });
  assert.deepEqual((await openFrom(links[2])).target, { kind: 'port', port: 8000, path: '/', label: 'localhost:8000' });

  // A path chip to an HTML file opens the page; any other path still opens the file viewer.
  const chips = q('[data-testid="path-chip"]');
  const page = chips.find((c) => c.textContent === 'out/index.html');
  assert.deepEqual((await openFrom(page)).target, { kind: 'file', path: 'out/index.html', label: 'index.html' });
  const source = chips.find((c) => c.textContent === 'src/main.ts');
  await openFrom(source);
  assert.equal(JSON.stringify(w.opened), '["src/main.ts"]');

  // A file beside the project opens in the file viewer; hardening it as an address wrote "[blocked]".
  assert.equal(q('button[title="out/figures.csv"]').map((b) => b.textContent).join(), 'the figures');
  assert.doesNotMatch(w.document.body.textContent, /\[blocked\]/);

  // An ordinary link to another host stays an anchor.
  assert.equal(q('a[href="https://example.com/guide"]').length, 1);
  assert.equal(q('a[href^="http://localhost"]').length, 0);
});

test('local file URLs open in the conversation file viewer without the fragment', async (t) => {
  const sessionPath = '/s/session.jsonl';
  const { w, q, openFrom } = await mount(t, sessionPath,
    '[notes](file:///home/me/notes.md) and [section](file:///tmp/report.md#summary)');
  assert.doesNotMatch(w.document.body.textContent, /\[blocked\]/);
  assert.equal(q('a[href]').length, 0);
  for (const [label, path] of [['notes', '/home/me/notes.md'], ['section', '/tmp/report.md']]) {
    const button = q(`button[title="${path}"]`)[0];
    assert.equal(button?.textContent, label);
    await openFrom(button);
    assert.deepEqual({ ...w.viewed }, { path, sessionPath });
  }
});

test('remote and malformed file URLs never become buttons or browser links', async (t) => {
  const { q } = await mount(t, '/s/session.jsonl',
    '[host](file://server/share.md) [share](file:////server/share.md) [page](file://server/a.html) '
    + '[relative](file:notes.md) [script](javascript:alert) ![image](file:///tmp/pic.png)');
  assert.equal(q('button, a[href], img[src]').length, 0);
});

test('outside a conversation the links stay as they were', async (t) => {
  const { q } = await mount(t, null);
  assert.equal(q('[data-testid="page-link"]').length, 0);
  assert.equal(q('a[href="http://localhost:5173/app"]').length, 1);
  // A file has nowhere to open here, so it is only its words.
  assert.equal(q('a[href="out/figures.csv"], button[title="out/figures.csv"]').length, 0);
});


test('rows share one preview sheet but an agent link uses its own conversation', async (t) => {
  const { q, openFrom } = await mount(t, '/chat');
  const links = q('[data-testid="page-link"]');
  assert.equal((await openFrom(links[0])).session, '/chat');
  assert.equal((await openFrom(links[1])).target.port, 3001);
  assert.equal(q('[data-testid="page-sheet"]').length, 1);
  await openFrom(links[2]);
  const agent = q('[data-testid="page-sheet"]').find(sheet => sheet.dataset.session === '/agent');
  assert.equal(JSON.parse(agent.dataset.target).port, 3002);
});
