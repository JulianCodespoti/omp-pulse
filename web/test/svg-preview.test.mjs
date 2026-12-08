import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
const react = JSON.stringify(require.resolve('react'));
const reactDom = JSON.stringify(require.resolve('react-dom/client'));

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>';

const markdownCode = await bundleDomFixture(`
import { createElement as h, act } from ${react};
import { createRoot } from ${reactDom};
import { Markdown } from ${JSON.stringify(resolve(root, 'web/src/components/markdown.tsx'))};
window.fixture = {
  act,
  render: (r, text, props) => r.render(h(Markdown, props, text)),
  mount(text, props) { const r = createRoot(document.getElementById('root')); r.render(h(Markdown, props, text)); return r; },
};
`);

const viewerCode = await bundleDomFixture(`
import { createElement as h, act } from ${react};
import { createRoot } from ${reactDom};
import { FileViewer } from ${JSON.stringify(resolve(root, 'web/src/app/tools/FileViewer.tsx'))};
import { DaemonApi } from ${JSON.stringify(resolve(root, 'web/src/runtime/rpc-client.ts'))};
let data;
DaemonApi.prototype.readFile = async () => data;
let r;
const render = (path = 'art/logo.svg') => r.render(h(FileViewer, { open: true, path, sessionPath: '/synthetic/session.jsonl', onOpenChange() {} }));
window.fixture = { act, render, setData: (x) => { data = x; }, mount() { r = createRoot(document.getElementById('root')); render(); return r; } };
`, [{
  name: 'viewer-sheet',
  resolveId: (id, importer) => importer?.endsWith('/FileViewer.tsx') && id === '@/app/ui/Sheet' ? '\0sheet' : null,
  load: (id) => id === '\0sheet'
    ? `import { createElement as h } from ${react}; export * from ${JSON.stringify(resolve(root, 'web/src/app/ui/Sheet.tsx'))}; export const BottomSheet = ({ open, headerActions, children }) => open ? h('section', {}, headerActions, children) : null;`
    : null,
}]);

/** A window whose blob URLs are counted: what was made, and what is still live. */
function blobWindow(dom) {
  const w = dom.window;
  const made = [], live = new Set();
  w.URL.createObjectURL = (blob) => { const url = `blob:synthetic/${made.length}`; made.push({ url, blob }); live.add(url); return url; };
  w.URL.revokeObjectURL = (url) => { live.delete(url); };
  w.IntersectionObserver = undefined;
  return { made, live };
}
const blobText = (blob) => blob.text();
const settle = async (act, ms = 20) => { await act(async () => { await new Promise((res) => setTimeout(res, ms)); }); };
const until = async (act, ready, tries = 60) => { for (let i = 0; i < tries && !ready(); i++) await settle(act); };

async function mountMarkdown(t, text, props, ready = '[data-testid="svg-fence"]') {
  const dom = createDomFixture(markdownCode), w = dom.window, { act } = w.fixture;
  const blobs = blobWindow(dom);
  let r;
  await act(async () => { r = w.fixture.mount(text, props); });
  if (ready) await until(act, () => w.document.querySelector(ready));
  t.after(async () => { try { await act(async () => r.unmount()); } finally { dom.close(); } });
  return { w, act, r, ...blobs, doc: w.document };
}

for (const [name, text] of [
  ['with prose around it', `Here it is:\n\n\`\`\`svg\n${SVG}\n\`\`\`\n\nDone.`],
  ['alone', `\`\`\`svg\n${SVG}\n\`\`\``],
]) {
  test(`a closed svg fence ${name} previews as an image over a blob URL and its source stays reachable`, async (t) => {
    const f = await mountMarkdown(t, text);
    const preview = '[data-testid="svg-fence-preview"] img';
    await until(f.act, () => f.doc.querySelector(preview), 20);
    const img = f.doc.querySelector(preview);
    assert.ok(img, 'preview image is shown');
    // The plain layer's picture is replaced by the rich layer's: one blob stays live, and it is this one.
    assert.deepEqual([...f.live], [img.getAttribute('src')]);
    const made = f.made.find((entry) => entry.url === img.getAttribute('src'));
    assert.equal(made.blob.type, 'image/svg+xml');
    assert.equal(await blobText(made.blob), SVG);
    assert.equal(f.doc.querySelector('[data-testid="svg-fence"] svg circle'), null, 'the markup is never inlined into the page');
    // Source: the ordinary code block with the exact text; the picture's blob is released.
    await f.act(async () => f.doc.querySelector('[data-testid="svg-fence-toggle"] [data-value="source"]').click());
    assert.equal(f.doc.querySelector('[data-testid="svg-fence"] pre code')?.textContent, SVG);
    assert.equal(f.doc.querySelector('[data-testid="svg-fence-preview"]'), null);
    assert.equal(f.live.size, 0);
    await f.act(async () => f.doc.querySelector('[data-testid="svg-fence-toggle"] [data-value="preview"]').click());
    await until(f.act, () => f.doc.querySelector(preview), 20);
    assert.equal(f.live.size, 1);
  });
}

test('unmounting the transcript releases the blob URL', async (t) => {
  const f = await mountMarkdown(t, `\`\`\`svg\n${SVG}\n\`\`\``, undefined, '[data-testid="svg-fence-preview"] img');
  assert.equal(f.live.size, 1);
  await f.act(async () => f.r.unmount());
  assert.equal(f.live.size, 0);
});

test('a malformed or truncated svg fence says so and falls back to its source, with no blob made', async (t) => {
  const broken = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="4"';
  const f = await mountMarkdown(t, `\`\`\`svg\n${broken}\n\`\`\``);
  assert.ok(f.doc.querySelector('[data-testid="svg-fence-unavailable"]'));
  assert.match(f.doc.body.textContent, /isn’t valid/);
  assert.equal(f.doc.querySelector('[data-testid="svg-fence"] pre code')?.textContent, broken);
  assert.equal(f.made.length, 0);
  assert.equal(f.doc.querySelector('img'), null);
});

test('an svg with entity declarations or an oversized source is not previewed', async (t) => {
  const bomb = '<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY a "aaaa">]><svg xmlns="http://www.w3.org/2000/svg"><text>&a;</text></svg>';
  const huge = `<svg xmlns="http://www.w3.org/2000/svg"><!--${'x'.repeat(300_000)}--></svg>`;
  for (const [source, pattern] of [[bomb, /declares entities/], [huge, /too large/]]) {
    const f = await mountMarkdown(t, `\`\`\`svg\n${source}\n\`\`\``);
    assert.match(f.doc.body.textContent, pattern);
    assert.equal(f.made.length, 0);
  }
});

test('an svg root without xmlns still previews, with the namespace added', async (t) => {
  const f = await mountMarkdown(t, '```svg\n<svg viewBox="0 0 4 4"><path d="M0 0h4v4z"/></svg>\n```');
  await until(f.act, () => f.made.length, 20);
  assert.equal(await blobText(f.made[0].blob), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"><path d="M0 0h4v4z"/></svg>');
});

test('the browser failing to draw the image falls back to the source and releases the blob', async (t) => {
  const f = await mountMarkdown(t, `\`\`\`svg\n${SVG}\n\`\`\``, undefined, '[data-testid="svg-fence-preview"] img');
  await f.act(async () => f.doc.querySelector('[data-testid="svg-fence-preview"] img').dispatchEvent(new f.w.Event('error')));
  assert.match(f.doc.body.textContent, /couldn’t be drawn/);
  assert.equal(f.doc.querySelector('[data-testid="svg-fence"] pre code')?.textContent, SVG);
  assert.equal(f.live.size, 0);
});

test('raw HTML stays literal text and other fences are unchanged around an svg fence', async (t) => {
  const f = await mountMarkdown(t, `<img src=x onerror="alert(1)">\n\n\`\`\`js\nconst x = 1;\n\`\`\`\n\n\`\`\`svg\n${SVG}\n\`\`\``);
  assert.equal(f.doc.querySelectorAll('[data-testid="svg-fence"]').length, 1);
  assert.equal([...f.doc.querySelectorAll('img')].some((img) => img.getAttribute('onerror') !== null || img.getAttribute('src') === 'x'), false);
  assert.ok(f.doc.body.textContent.includes('<img src=x onerror="alert(1)">'));
});

test('a still-open svg fence is source only while streaming, then previews once it closes', async (t) => {
  const open = `Drawing:\n\n\`\`\`svg\n${SVG.slice(0, 40)}`;
  const f = await mountMarkdown(t, open, { isAnimating: true }, null);
  for (let i = 0; i < 5; i++) await settle(f.act);
  assert.equal(f.doc.querySelector('[data-testid="svg-fence"]'), null);
  assert.equal(f.made.length, 0);
  await f.act(async () => f.w.fixture.render(f.r, `Drawing:\n\n\`\`\`svg\n${SVG}\n\`\`\`\n`, { isAnimating: true }));
  await until(f.act, () => f.doc.querySelector('[data-testid="svg-fence-preview"] img'));
  assert.equal(await blobText(f.made.at(-1).blob), SVG);
});

async function mountViewer(t, data) {
  const dom = createDomFixture(viewerCode), w = dom.window, { act } = w.fixture;
  const blobs = blobWindow(dom);
  w.fixture.setData(data);
  let r;
  await act(async () => { r = w.fixture.mount(); });
  t.after(async () => { try { await act(async () => r.unmount()); } finally { dom.close(); } });
  return { w, act, ...blobs, doc: w.document };
}
const file = (content, extra = {}) => ({ content, binary: false, truncated: false, size: content.length, ...extra });

test('an .svg file opens on its picture, and Source shows the exact text and releases the blob', async (t) => {
  const f = await mountViewer(t, file(SVG));
  const preview = '[data-testid="file-svg-preview"] img';
  await until(f.act, () => f.doc.querySelector(preview), 20);
  assert.equal(f.doc.querySelector(preview)?.getAttribute('alt'), 'logo.svg');
  assert.equal(await blobText(f.made[0].blob), SVG);
  assert.equal(f.doc.querySelector('[data-testid="file-content"]'), null);
  await f.act(async () => f.doc.querySelector('[data-testid="file-svg-toggle"] [data-value="source"]').click());
  assert.equal(f.doc.querySelector('[data-testid="file-content"]')?.textContent, SVG);
  assert.equal(f.live.size, 0);
  assert.ok(f.doc.querySelector('[data-testid="file-edit"]'), 'editing stays available');
});

test('a truncated .svg is never drawn from its prefix', async (t) => {
  const f = await mountViewer(t, file(SVG, { truncated: true, size: 2_000_000 }));
  await until(f.act, () => f.doc.querySelector('[data-testid="file-svg-unavailable"]'), 20);
  assert.ok(f.doc.querySelector('[data-testid="file-svg-unavailable"]'));
  assert.match(f.doc.body.textContent, /Only the start of this SVG was loaded/);
  assert.equal(f.doc.querySelector('[data-testid="file-content"]')?.textContent, SVG);
  assert.equal(f.made.length, 0);
});

test('a malformed .svg falls back to its text with a reason', async (t) => {
  const f = await mountViewer(t, file('<svg><g></svg>'));
  await until(f.act, () => f.doc.querySelector('[data-testid="file-svg-unavailable"]'), 20);
  assert.match(f.doc.body.textContent, /isn’t valid/);
  assert.equal(f.doc.querySelector('[data-testid="file-content"]')?.textContent, '<svg><g></svg>');
  assert.equal(f.made.length, 0);
});

test('other files are not given a preview toggle', async (t) => {
  const f = await mountViewer(t, file('plain'));
  f.w.fixture.render('notes.txt');
  await settle(f.act);
  assert.equal(f.doc.querySelector('[data-testid="file-svg-toggle"]'), null);
  assert.ok(f.doc.querySelector('[data-testid="file-content"]'));
});
