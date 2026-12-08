import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';
import { importBundled } from './support/bundle-module.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
// ImagePart (fetching, saved images) has its own suite: here it only records
// the props markdown hands it, so these tests pin what a reply is read as.
const stubImagePart = {
  name: 'stub-image-part',
  resolveId: (id) => id === '@/app/parts/ImagePart' ? '\0image-part' : null,
  load: (id) => id === '\0image-part'
    ? `import { createElement as h } from ${JSON.stringify(require.resolve('react'))};
       export function ImagePart(p) { return h('figure', { 'data-src': p.src, 'data-alt': p.alt ?? '', 'data-width': p.width === undefined ? '' : String(p.width), 'data-mime': p.mimeType }); }`
    : null,
};
const code = await bundleDomFixture(`
import { createElement as h, act } from ${JSON.stringify(require.resolve('react'))};
import { createRoot } from ${JSON.stringify(require.resolve('react-dom/client'))};
import { Markdown, markdownReady } from ${JSON.stringify(resolve(root, 'web/src/components/markdown.tsx'))};
window.fixture = { act, ready: markdownReady, mount(text) { const r = createRoot(document.getElementById('root')); r.render(h(Markdown, null, text)); return r; } };
`, [stubImagePart]);
const failingCode = await bundleDomFixture(`
import { createElement as h, act } from ${JSON.stringify(require.resolve('react'))};
import { createRoot } from ${JSON.stringify(require.resolve('react-dom/client'))};
import { Markdown } from ${JSON.stringify(resolve(root, 'web/src/components/markdown.tsx'))};
window.fixture = { act, mount(text) { const r = createRoot(document.getElementById('root')); r.render(h(Markdown, null, text)); return r; } };
`, [stubImagePart, { name: 'failing-rich', resolveId: (id) => id === 'streamdown' ? '\0streamdown' : null,
  load: (id) => id === '\0streamdown' ? 'throw new Error("Synthetic rich chunk failure");' : null }]);
const images = await importBundled('web/src/components/markdown-images.ts');

const SHOT = 'ui-audit-captures/design-concepts/inapp/exercise-picker-cards/screen-dark.png';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const pictures = (w) => [...w.document.querySelectorAll('figure')].map((f) => ({
  src: f.getAttribute('data-src'), alt: f.getAttribute('data-alt'), width: f.getAttribute('data-width'),
}));

// `heavy`: wait for streamdown; otherwise read the plain first paint.
async function render(t, text, heavy = true) {
  const dom = createDomFixture(code), w = dom.window, { act } = w.fixture;
  let r;
  if (heavy) {
    await w.fixture.ready();
    await act(async () => { r = w.fixture.mount(text); });
    await act(async () => { await sleep(100); });
  } else {
    act(() => { r = w.fixture.mount(text); });
  }
  t.after(async () => { try { await act(async () => r.unmount()); } finally { dom.close(); } });
  return w;
}

const SENTENCE = `Here is the screen:\n\n<img src="${SHOT}" alt="Select Exercise mockup" width="340">\n\nAnd that is all.\n`;

test('a standalone <img> shows through the picture part with its raw workspace path, alt and width', async (t) => {
  const w = await render(t, SENTENCE);
  assert.deepEqual(pictures(w), [{ src: SHOT, alt: 'Select Exercise mockup', width: '340' }]);
  assert.equal(w.document.querySelectorAll('img').length, 0);
  assert.doesNotMatch(w.document.body.textContent, /<img|Image blocked/);
});

test('the same picture as plain Markdown reads identically', async (t) => {
  const w = await render(t, `![Select Exercise mockup](${SHOT})\n`);
  assert.deepEqual(pictures(w), [{ src: SHOT, alt: 'Select Exercise mockup', width: '' }]);
});

test('the transient plain paint names pictures by alt text and starts no read; the rich layer then shows them', async (t) => {
  const text = `${SENTENCE}\n![Other](./a/b.png) and <img src='https://example.com/x.png' alt=Plan>\n`;
  const w = await render(t, text, false);
  assert.deepEqual(pictures(w), []);
  assert.match(w.document.body.textContent, /Here is the screen/);
  assert.match(w.document.body.textContent, /Other and Plan/);
  assert.doesNotMatch(w.document.body.textContent, /<img|!\[/);
  await w.fixture.ready();
  for (let i = 0; i < 40 && pictures(w).length < 3; i++) await w.fixture.act(async () => { await sleep(20); });
  assert.deepEqual(pictures(w), [
    { src: SHOT, alt: 'Select Exercise mockup', width: '340' },
    { src: './a/b.png', alt: 'Other', width: '' },
    { src: 'https://example.com/x.png', alt: 'Plan', width: '' },
  ]);
});

test('when the rich layer fails, the plain paint is final and shows the pictures', async (t) => {
  const dom = createDomFixture(failingCode), w = dom.window, { act } = w.fixture;
  w.console.error = () => {};
  let r;
  await act(async () => { r = w.fixture.mount(`![Other](./a/b.png)\n\n<img src="${SHOT}" alt="Shot" width="340">\n`); });
  for (let i = 0; i < 20; i++) await act(async () => { await sleep(20); });
  t.after(async () => { try { await act(async () => r.unmount()); } finally { dom.close(); } });
  assert.deepEqual(pictures(w), [
    { src: './a/b.png', alt: 'Other', width: '' },
    { src: SHOT, alt: 'Shot', width: '340' },
  ]);
});

test('inline and README-style wrapped images both show; wrappers and presentational attributes are dropped', async (t) => {
  const w = await render(t, `Before <img src="https://example.com/a.png" alt="A &amp; B" height="9" title="t" loading="lazy"> after.\n\n<p align="center">\n  <img src="docs/b.png" alt="B" width="200px">\n</p>\n`);
  assert.deepEqual(pictures(w), [
    { src: 'https://example.com/a.png', alt: 'A & B', width: '' },
    { src: 'docs/b.png', alt: 'B', width: '200' },
  ]);
  const text = w.document.body.textContent;
  assert.match(text, /Before/);
  assert.match(text, /after\./);
  assert.doesNotMatch(text, /align/);
});

test('addresses reach the picture part exactly as the author wrote them, in every spelling', async (t) => {
  const source = [
    '![Shot](<docs/my shot.png>)',
    '<img src="docs/other shot.png" alt="O">',
    '![Rem](https://Example.com:443/A%20B.png?x=1&y=2)',
    '<img src="https://Example.com" alt="Bare host">',
    "<img src='docs/100%25.png' alt=q>",
    '<img src=x.png alt=u>',
    '![Abs](/tmp/a%20b.png)',
  ].join('\n\n');
  const w = await render(t, source);
  assert.deepEqual(pictures(w).map((p) => p.src), [
    'docs/my shot.png', 'docs/other shot.png', 'https://Example.com:443/A%20B.png?x=1&y=2', 'https://Example.com',
    'docs/100%25.png', 'x.png', '/tmp/a%20b.png',
  ]);
  // Quoted and unquoted attribute values are one spelling.
  const read = (tag) => { const { end, ...image } = images.readImgTag(tag, 0); return image; };
  assert.deepEqual(read("<img src='x.png' alt='ab' width='9'>"), read('<img src=x.png alt=ab width=9>'));
  assert.deepEqual(read('<img src="x.png" alt="ab" width="9"/>'), read('<img src=x.png alt=ab width=9/>'));
});

test('code is never read as an image, in either engine', async (t) => {
  const source = 'Use `<img src="a.png">` or `![x](a.png)` inline.\n\n```html\n<img src="b.png" alt="B">\n![y](b.png)\n```\n\n~~~\n<img src="c.png">\n~~~\n\n    <img src="d.png">\n';
  for (const heavy of [true, false]) {
    const w = await render(t, source, heavy);
    assert.deepEqual(pictures(w), [], heavy ? 'rich' : 'plain');
    assert.equal(w.document.querySelectorAll('img').length, 0);
  }
  const w = await render(t, source);
  assert.match(w.document.body.textContent, /<img src="b\.png" alt="B">/);
  assert.match(w.document.body.textContent, /<img src="a\.png">/);
});

const IMPOSTORS = [
  '<imgx src="a.png">',
  '<img-x src="a.png">',
  '<image src="a.png">',
  '<img/src="a.png">',
  '<img src="a.png"onerror="x">',
  '<img src=a.png onerror="alert(1)">',
  '<img src="a.png" style="position:fixed">',
  '<img src="a.png" srcset="b.png 2x">',
  '<img src="a.png"',
  '<img alt="no source">',
  '<img src="javascript:alert(1)">',
  '<img src="data:image/png;base64,AAAA">',
  '<img src="file:///etc/passwd">',
  '<img src="http://example.com/a.png">',
  '<img src="//evil.example/a.png">',
  '<img src="https://user:pw@example.com/a.png">',
  '<img src="C:\\\\secret.png">',
  '<img src="/api/blob/abc">',
  '<img src="blob:sha256:6a9af0e6790d91a45d23f57e13f63a83cd5f2de8caa838b1ebcdcfd9f44ee185">',
];

test('tag impostors and unsafe sources are not recognised', () => {
  for (const tag of IMPOSTORS) {
    assert.equal(images.splitHtmlImages(tag, true), null, tag);
    assert.equal(images.splitLineImages(`see ${tag}`), null, tag);
  }
});

test('a reply with impostors renders no picture and no raw element', async (t) => {
  const w = await render(t, `${IMPOSTORS.map((tag) => `Text ${tag} text`).join('\n\n')}\n`);
  assert.deepEqual(pictures(w), []);
  assert.equal(w.document.querySelectorAll('img, script, imgx').length, 0);
});

test('width is read only as an integer in range', () => {
  const read = (width) => images.readImgTag(`<img src="a.png" width=${width}>`, 0)?.width;
  assert.equal(read('"340"'), 340);
  assert.equal(read('"340px"'), 340);
  assert.equal(read('340'), 340);
  for (const bad of ['"100%"', '"0"', '"5000"', '"-3"', '"3.5"', '"auto"', '"1e3"', '""']) assert.equal(read(bad), undefined, bad);
});

test('Markdown image sources the parser already admitted keep their route', async (t) => {
  const HASH = '6a9af0e6790d91a45d23f57e13f63a83cd5f2de8caa838b1ebcdcfd9f44ee185';
  const w = await render(t, `![a](blob:sha256:${HASH})\n\n![b](https://example.com/b.png)\n\n![c](/tmp/c.png)\n\n![d](../up/d.png)\n`);
  assert.deepEqual(pictures(w).map((p) => p.src), [`blob:sha256:${HASH}`, 'https://example.com/b.png', '/tmp/c.png', '../up/d.png']);
});

test('text without an image tag is read by the same engines as before', async (t) => {
  const w = await render(t, 'A **bold** reply with a [link](https://example.com) and `code`, nothing embedded.\n');
  assert.deepEqual(pictures(w), []);
  // Streamdown, not the plain first paint, rendered this.
  assert.equal(w.document.querySelector('[data-streamdown="strong"]')?.textContent, 'bold');
});

// Literal text that merely contains a well-formed tag is not a picture.
const LITERAL = {
  comment: '<!-- <img src="a.png" alt="hidden"> -->',
  'multi-line comment': '<!--\n<img src="a.png">\n-->',
  script: '<script>\ndocument.write(\'<img src="a.png">\')\n</script>',
  style: '<style>\n/* <img src="a.png"> */\n</style>',
  pre: '<pre>\n<img src="a.png">\n</pre>',
  textarea: '<textarea><img src="a.png"></textarea>',
  caption: '<div>\n<img src="a.png">\nA caption\n</div>',
  'foreign wrapper': '<section>\n<img src="a.png">\n</section>',
  'wrapper with handler': '<div onclick="steal()">\n<img src="a.png">\n</div>',
  'wrapper with style': '<p style="position:fixed">\n<img src="a.png">\n</p>',
  'mismatched wrappers': '<p>\n<div>\n<img src="a.png">\n</p>',
  'inline code element': 'Example: <code><img src="a.png"></code> done',
  'inline comment': 'Example: <!-- <img src="a.png"> --> done',
  'unquoted value with a slash': '<img src=docs/a.png alt=u>',
};

test('images are not fished out of comments, scripts, examples or odd wrappers', async (t) => {
  for (const [name, source] of Object.entries(LITERAL)) {
    assert.equal(images.splitHtmlImages(source, true), null, name);
    assert.equal(images.plainMayPromoteImages(source) && images.splitLineImages(source) !== null, false, `plain: ${name}`);
  }
  const w = await render(t, `${Object.values(LITERAL).join('\n\nBetween.\n\n')}\n`);
  assert.deepEqual(pictures(w), []);
  assert.equal(w.document.querySelectorAll('img, script, style, textarea, section').length, 0);
});

test('a valid picture beside an unsafe tag is read; the unsafe tag stays text', async (t) => {
  const w = await render(t, '<img src="a.png" alt="ok"> <img src="javascript:alert(1)" alt="bad">\n');
  assert.deepEqual(pictures(w).map((p) => p.src), ['a.png']);
  assert.match(w.document.body.textContent, /javascript:alert/);
});

test('a README-style wrapper around valid pictures is still read', () => {
  const html = '<p align="center">\n  <img src="a.png" width="10">\n  <img src="b.png"><br>\n</p>';
  assert.deepEqual(images.splitHtmlImages(html, true)?.map((p) => p.src), ['a.png', 'b.png']);
  assert.equal(images.splitHtmlImages(html, false), null);
});
