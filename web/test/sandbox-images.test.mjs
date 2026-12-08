import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';
import { importBundled } from './support/bundle-module.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
const react = JSON.stringify(require.resolve('react'));
// ImagePart (fetching) has its own suite: here it records what markdown hands
// it. The viewer and toasts are recorded too, so the link's own behaviour is
// what is under test.
const stubs = [{
  name: 'sandbox-stubs',
  resolveId: (id) => ({ '@/app/parts/ImagePart': '\0image-part', '@/app/parts/ImageViewer': '\0viewer', '@/app/Notices': '\0notices' })[id] ?? null,
  load: (id) => id === '\0image-part'
    ? `import { createElement as h } from ${react};
       export function ImagePart(p) { return h('figure', { 'data-src': p.src, 'data-alt': p.alt ?? '' }); }`
    : id === '\0viewer'
      ? `import { createElement as h } from ${react};
         export const ImageViewer = ({ src, alt, mimeType, open }) => open ? h('div', { 'data-testid': 'viewer', 'data-src': src, 'data-alt': alt, 'data-mime': mimeType ?? '' }) : null;`
      : id === '\0notices'
        ? 'export const showToast = (message, tone) => { (window.toasts ??= []).push([message, tone]); };'
        : null,
}];
const source = (rich) => `
import { createElement as h, act } from ${react};
import { createRoot } from ${JSON.stringify(require.resolve('react-dom/client'))};
import { Markdown, markdownReady } from ${JSON.stringify(resolve(root, 'web/src/components/markdown.tsx'))};
import { SessionResources } from ${JSON.stringify(resolve(root, 'web/src/app/parts/SessionResources.tsx'))};
window.fixture = { act, ready: markdownReady, mount(text, session) {
  const r = createRoot(document.getElementById('root'));
  r.render(h(SessionResources, { sessionPath: session }, h(Markdown, null, text)));
  return r;
} };`;
const code = await bundleDomFixture(source(), stubs);
const failingCode = await bundleDomFixture(source(), [...stubs, {
  name: 'failing-rich', resolveId: (id) => id === 'streamdown' ? '\0streamdown' : null,
  load: (id) => id === '\0streamdown' ? 'throw new Error("Synthetic rich chunk failure");' : null,
}]);
const { isSandboxImagePath, sandboxImageName } = await importBundled('web/src/domain/sandbox-image.ts');
const images = await importBundled('web/src/components/markdown-images.ts');
const { classifyImageSrc } = await importBundled('web/src/runtime/saved-image.ts');

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const FIRST = 'sandbox:/mnt/data/overview-rooms/overview-phone-first-screen.png';
const FULL = 'sandbox:/mnt/data/overview-rooms/overview-phone-full.png';
const REPLY = `![Revised phone mockup](${FIRST}) and [Full scrolling phone mockup](${FULL}) · [Desktop mockup](sandbox:/mnt/data/overview-rooms/overview-desktop.png)`;

async function mount(t, text, { session = 'S', rich = true, status = 200 } = {}) {
  const dom = createDomFixture(rich ? code : failingCode), w = dom.window, { act } = w.fixture;
  w.console.error = () => {};
  const requests = [];
  w.localStorage.setItem('omp-remote-token', 'secret-token');
  w.fetch = async (path, options) => {
    requests.push({ path: String(path), authorization: options?.headers?.Authorization });
    return { ok: status === 200, status, blob: async () => new w.Blob(['x'], { type: 'image/png' }) };
  };
  w.URL.createObjectURL = () => 'blob:synthetic-0';
  w.URL.revokeObjectURL = () => {};
  let r;
  if (rich) {
    await w.fixture.ready();
    await act(async () => { r = w.fixture.mount(text, session); });
    await act(async () => { await sleep(100); });
  } else {
    await act(async () => { r = w.fixture.mount(text, session); });
    for (let i = 0; i < 20; i++) await act(async () => { await sleep(20); });
  }
  t.after(async () => { try { await act(async () => r.unmount()); assert.deepEqual(dom.blocked, []); } finally { dom.close(); } });
  const q = (selector) => [...w.document.querySelectorAll(selector)];
  return {
    w, act, requests, q,
    pictures: () => q('figure').map((f) => `${f.getAttribute('data-alt')}|${f.getAttribute('data-src')}`),
    links: () => q('[data-testid="sandbox-image-link"]'),
    toasts: () => w.toasts ?? [],
    viewer: () => w.document.querySelector('[data-testid="viewer"]'),
    click: (element) => act(async () => { element.click(); await sleep(10); }),
  };
}

test('only plain raster files directly under sandbox:/mnt/data/ are references', () => {
  for (const ok of [
    FIRST, 'sandbox:/mnt/data/a.PNG', 'sandbox:/mnt/data/a.jpg', 'sandbox:/mnt/data/a.JPEG', 'sandbox:/mnt/data/a.gif',
    'sandbox:/mnt/data/a.webp', 'sandbox:/mnt/data/a.avif', 'sandbox:/mnt/data/my%20shot.png', 'sandbox:/mnt/data/caf\u00e9.png',
    'sandbox:/mnt/data/a/b/c.png', 'sandbox:/mnt/data/100%25.png', 'sandbox:/mnt/data/a..b.png', 'sandbox:/mnt/data/..a/b.png',
  ]) assert.equal(isSandboxImagePath(ok), true, ok);
  for (const bad of [
    '', 'sandbox:', 'sandbox:/mnt/data/', 'sandbox:/mnt/data', 'SANDBOX:/mnt/data/a.png', 'Sandbox:/mnt/data/a.png',
    'sandbox://mnt/data/a.png', 'sandbox:///mnt/data/a.png', 'sandbox://host/mnt/data/a.png', 'sandbox:/mnt/data//a.png',
    'sandbox:/mnt/data2/a.png', 'sandbox:/mnt/datax/a.png', 'sandbox:/mnt/other/a.png', 'sandbox:/tmp/a.png', 'sandbox:mnt/data/a.png',
    ' sandbox:/mnt/data/a.png', 'sandbox:/mnt/data/a.png ', 'sandbox:/mnt/data/my shot.png',
    'sandbox:/mnt/data/../a.png', 'sandbox:/mnt/data/a/../b.png', 'sandbox:/mnt/data/./a.png', 'sandbox:/mnt/data/a/.',
    'sandbox:/mnt/data/%2e%2e/a.png', 'sandbox:/mnt/data/%2E%2E/a.png', 'sandbox:/mnt/data/.%2e/a.png', 'sandbox:/mnt/data/%2e/a.png',
    'sandbox:/mnt/data/a%2Fb.png', 'sandbox:/mnt/data/a%2fb.png', 'sandbox:/mnt/data/a%5Cb.png', 'sandbox:/mnt/data/a\\b.png',
    'sandbox:/mnt/data/%252e%252e/a.png'.replace('%252e%252e', '%'), 'sandbox:/mnt/data/a%zz.png', 'sandbox:/mnt/data/a%.png',
    'sandbox:/mnt/data/a%00.png', 'sandbox:/mnt/data/a%0a.png', 'sandbox:/mnt/data/a\n.png', 'sandbox:/mnt/data/%ff.png',
    'sandbox:/mnt/data/a.png?x=1', 'sandbox:/mnt/data/a.png#frag', 'sandbox:/mnt/data/a?.png', 'sandbox:/mnt/data/a%3F.png#',
    'sandbox:/mnt/data/a.svg', 'sandbox:/mnt/data/a.png.svg', 'sandbox:/mnt/data/a.pdf', 'sandbox:/mnt/data/a', 'sandbox:/mnt/data/png',
    'sandbox:/mnt/data/dir/', 'sandbox:/mnt/data/a.png/', `sandbox:/mnt/data/${'a'.repeat(2100)}.png`,
  ]) assert.equal(isSandboxImagePath(bad), false, JSON.stringify(bad));
  assert.equal(sandboxImageName('sandbox:/mnt/data/x/my%20shot.png'), 'my shot.png');
  assert.equal(sandboxImageName('sandbox:/mnt/data/a.svg'), null);
});

test('a sandbox reference is read from the daemon whole; anything else under that scheme stays blocked', () => {
  assert.deepEqual({ ...classifyImageSrc(FIRST) }, { kind: 'sandbox', path: FIRST });
  for (const bad of ['sandbox:/mnt/data/../a.png', 'sandbox://mnt/data/a.png', 'sandbox:/mnt/data/a.png?x=1', 'sandbox:/mnt/data/a.svg', 'SANDBOX:/mnt/data/a.png']) {
    assert.deepEqual({ ...classifyImageSrc(bad) }, { kind: 'blocked', reason: 'scheme' }, bad);
  }
  // Ordinary sources keep their route.
  assert.equal(classifyImageSrc('shots/a.png').kind, 'computer');
  assert.equal(classifyImageSrc('https://example.com/a.png').kind, 'remote');
});

test('the parser-free engine reads sandbox images and links, never an unsafe one', () => {
  assert.deepEqual(images.splitLineImages(`See [the full shot](${FULL}) and ![Alt](${FIRST}).`), [
    'See ', { href: FULL, label: 'the full shot' }, ' and ', { src: FIRST, alt: 'Alt' }, '.',
  ]);
  assert.deepEqual(images.splitLineImages('[a\\]b](sandbox:/mnt/data/a%20b.png)'), [{ href: 'sandbox:/mnt/data/a%20b.png', label: 'a]b' }]);
  for (const line of [
    '[x](sandbox:/mnt/data/../a.png)', '[x](sandbox://mnt/data/a.png)', '[x](sandbox:/mnt/data/a.svg)', '[x](sandbox:/mnt/data/a.png?q=1)',
    '`[x](sandbox:/mnt/data/a.png)`', '[x](https://example.com/a.png)', '![x](sandbox:/mnt/data/a.svg)',
  ]) assert.equal(images.splitLineImages(line), null, line);
});

test('a reply mixing a sandbox image and labelled links shows the picture and openable links, with no anchors to the scheme', async (t) => {
  const m = await mount(t, REPLY);
  assert.deepEqual(m.pictures(), [`Revised phone mockup|${FIRST}`]);
  assert.deepEqual(m.links().map((b) => b.textContent), ['Full scrolling phone mockup', 'Desktop mockup']);
  assert.equal(m.q('a').length, 0, 'a button, so nothing can navigate to the reference');
  assert.equal(m.links().every((b) => b.tagName === 'BUTTON' && !b.hasAttribute('href')), true);
  assert.doesNotMatch(m.w.document.body.textContent, /Image blocked|Link blocked|\[blocked\]|sandbox:/);
  assert.equal(m.requests.length, 0, 'nothing is read before a click');
});

test('opening a link reads the picture from the computer with the bearer token, never in the URL, then shows it in the viewer once', async (t) => {
  const m = await mount(t, REPLY);
  await m.click(m.links()[0]);
  assert.equal(m.requests.length, 1);
  const url = new URL(m.requests[0].path, 'http://x');
  assert.equal(url.pathname, '/api/image');
  assert.equal(url.searchParams.get('session'), 'S');
  assert.equal(url.searchParams.get('path'), FULL);
  assert.deepEqual([...url.searchParams.keys()].sort(), ['path', 'session']);
  assert.equal(m.requests[0].path.includes('secret-token'), false);
  assert.equal(m.requests[0].authorization, 'Bearer secret-token');
  assert.equal(m.viewer().getAttribute('data-src'), 'blob:synthetic-0');
  assert.equal(m.viewer().getAttribute('data-alt'), 'Full scrolling phone mockup');
  assert.equal(m.viewer().getAttribute('data-mime'), 'image/png');
  assert.equal(m.links()[0].getAttribute('data-link-state'), 'ready');
});

test('a picture the computer does not have is said so, honestly, and can be retried', async (t) => {
  const m = await mount(t, REPLY, { status: 404 });
  await m.click(m.links()[0]);
  assert.equal(m.viewer(), null);
  assert.equal(JSON.stringify(m.toasts()), JSON.stringify([["Sandbox image isn't available.", 'warn']]));
  assert.equal(m.links()[0].getAttribute('data-link-state'), 'unavailable');
  assert.match(m.links()[0].getAttribute('aria-label'), /Full scrolling phone mockup.*isn't available/);
  await m.click(m.links()[0]);
  assert.equal(m.requests.length, 2);
});

test('a dropped connection is not reported as a missing picture', async (t) => {
  const m = await mount(t, REPLY, { status: 502 });
  await m.click(m.links()[0]);
  assert.equal(JSON.stringify(m.toasts()), JSON.stringify([["Couldn't reach the computer. Try again.", 'warn']]));
  assert.equal(m.links()[0].getAttribute('data-link-state'), 'idle');
});

test('outside a conversation a link explains itself and asks the daemon nothing', async (t) => {
  const m = await mount(t, REPLY, { session: null });
  await m.click(m.links()[0]);
  assert.equal(m.requests.length, 0);
  assert.equal(m.toasts()[0][0], 'This image can only be shown inside its conversation.');
});

test('a link whose text is the address is labelled with the file name; a percent-encoded space is decoded for display only', async (t) => {
  const m = await mount(t, '<sandbox:/mnt/data/a%20b.png> and [sandbox:/mnt/data/c.png](sandbox:/mnt/data/c.png)');
  assert.deepEqual(m.links().map((b) => b.textContent), ['a b.png', 'c.png']);
  await m.click(m.links()[0]);
  assert.equal(new URL(m.requests[0].path, 'http://x').searchParams.get('path'), 'sandbox:/mnt/data/a%20b.png');
});

test('the reference keeps the author\'s text: nothing is re-encoded or normalised on the way to the daemon', async (t) => {
  const ref = 'sandbox:/mnt/data/caf\u00e9/100%25 done.png'.replace(' ', '%20');
  const m = await mount(t, `![Menu](${ref})\n\n[Menu link](${ref})`);
  assert.deepEqual(m.pictures(), [`Menu|${ref}`]);
  await m.click(m.links()[0]);
  assert.equal(new URL(m.requests[0].path, 'http://x').searchParams.get('path'), ref);
});

test('an <img> tag naming a sandbox picture is a picture; a tag with anything unsafe stays text', async (t) => {
  const m = await mount(t, `<img src="${FIRST}" alt="Shot" width="320">\n\n<img src="sandbox:/mnt/data/../a.png" alt="Bad">`);
  assert.deepEqual(m.pictures(), [`Shot|${FIRST}`]);
  assert.match(m.w.document.body.textContent, /<img src="sandbox:\/mnt\/data\/\.\.\/a\.png"/);
});

test('references that fail the strict gate never become a loadable image or an openable link', async (t) => {
  const bad = [
    'sandbox:/mnt/data/../secret.png', 'sandbox:/mnt/data/%2e%2e/secret.png', 'sandbox:/mnt/data/a%2Fb.png', 'sandbox://mnt/data/a.png',
    'sandbox:/mnt/data/a.png?x=1', 'sandbox:/mnt/data/a.png#top', 'sandbox:/mnt/data/a.svg', 'sandbox:/etc/a.png', 'SANDBOX:/mnt/data/a.png',
  ];
  const m = await mount(t, bad.map((ref, i) => `[link ${i}](${ref}) ![image ${i}](${ref})`).join('\n\n'));
  assert.equal(m.links().length, 0);
  // An image part that is handed one still refuses it (a tile saying so, no read).
  const kinds = m.q('figure').map((f) => classifyImageSrc(f.getAttribute('data-src')).kind);
  assert.equal(kinds.every((kind) => kind === 'blocked'), true, kinds.join());
  assert.equal(m.q('a[href^="sandbox" i], img').length, 0);
  await m.click(m.q('button')[0] ?? m.w.document.body);
  assert.equal(m.requests.length, 0);
});

test('ordinary links are untouched: they stay anchors that open in their own context', async (t) => {
  const m = await mount(t, 'See [docs](https://example.com/guide) and [spec](https://example.com/shot.png).');
  const anchors = m.q('a');
  assert.equal(anchors.map((a) => a.getAttribute('href')).join(' '), 'https://example.com/guide https://example.com/shot.png');
  assert.equal(anchors.map((a) => `${a.getAttribute('target')}/${a.getAttribute('rel')}`).join(' '), '_blank/noopener noreferrer _blank/noopener noreferrer');
  assert.equal(m.links().length, 0);
});

test('while the rich layer is pending the plain paint shows labels only; if it fails the plain paint is final and fully working', async (t) => {
  const final = await mount(t, REPLY, { rich: false });
  assert.deepEqual(final.pictures(), [`Revised phone mockup|${FIRST}`]);
  assert.deepEqual(final.links().map((b) => b.textContent), ['Full scrolling phone mockup', 'Desktop mockup']);
  await final.click(final.links()[1]);
  assert.equal(new URL(final.requests[0].path, 'http://x').searchParams.get('path'), 'sandbox:/mnt/data/overview-rooms/overview-desktop.png');
  assert.equal(final.viewer().getAttribute('data-alt'), 'Desktop mockup');
});

test('the first plain paint names a sandbox link by its label without any control or read', async (t) => {
  const dom = createDomFixture(code), w = dom.window, { act } = w.fixture;
  let r;
  act(() => { r = w.fixture.mount(REPLY, 'S'); });
  t.after(async () => { try { await act(async () => r.unmount()); } finally { dom.close(); } });
  assert.equal(w.document.querySelectorAll('[data-testid="sandbox-image-link"], figure, a').length, 0);
  assert.match(w.document.body.textContent, /Revised phone mockup and Full scrolling phone mockup · Desktop mockup/);
  assert.doesNotMatch(w.document.body.textContent, /sandbox:|\]\(/);
});
