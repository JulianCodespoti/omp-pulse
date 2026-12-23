import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { importBundled } from './support/bundle-module.mjs';
import { root } from './support/react-dom.mjs';

const { madeFileCandidates, madeFiles } = await importBundled(resolve(root, 'web/src/domain/made-files.ts'));
const { filePathFromHref, resolveInFolder } = await importBundled(resolve(root, 'web/src/domain/page-link.ts'));

// A real write's result holds where it saved and no diff, so the call itself names the file.
const wrote = (path, name = 'write', more = {}) => ({ parts: [{ kind: 'text', text: 'Writing it up.' }, { kind: 'tool', callId: 'c', name, args: { path, content: 'x' }, state: 'ok', ...more }] });

test('a reply offers the results it names, however it writes them', () => {
  const { named } = madeFileCandidates([
    'The report is at `out/My report.pdf`, with [figures](/tmp/f/figures.xlsx) and ~/Downloads/plan.md.',
    '![shown already](out/shown.png) and a zip (`out/all.zip`): see out/shot.png:12, and `out/My report.pdf` again.',
    '```\n/tmp/f/case.stl\n```',
  ].join('\n'), []);
  assert.deepEqual(named, ['out/My report.pdf', '/tmp/f/figures.xlsx', '~/Downloads/plan.md', 'out/all.zip', 'out/shot.png', '/tmp/f/case.stl']);
});

test('source code, web addresses, globs and bare types are not results', () => {
  const { named } = madeFileCandidates('Edited `src/main.ts` and package.json. See https://example.com/a.pdf, `out/*.png`, `.pdf` files.', []);
  assert.deepEqual(named, []);
});

test('files the agent wrote itself count without being named, except notes and failed writes', () => {
  const { written } = madeFileCandidates('Done.', [
    wrote('/p/out/chart.svg', 'functions.write'), wrote('/p/notes.md'), wrote('/p/src/a.ts'),
    wrote('/p/edited.html', 'edit'), wrote('/p/failed.html', 'write', { state: 'error' }), wrote('/p/late.html', 'write', { state: 'running' }),
  ]);
  assert.deepEqual(written, ['/p/out/chart.svg']);
});

test('only what the turn changed is offered, each file once', () => {
  const started = 1_000_000;
  const file = (path, mtime = started + 5_000, size = 10) => ({ path, mtime, size });
  const candidates = { named: ['out/report.pdf', 'docs/old.md', 'gone.pdf', '/p/out/report.pdf'], written: ['/p/out/chart.svg'] };
  const info = [file('/p/out/chart.svg', started - 90_000), file('out/report.pdf'), file('/p/out/report.pdf'), file('docs/old.md', started - 90_000)];
  assert.deepEqual(madeFiles(candidates, info, started).map((made) => [made.name, made.folder, made.kind]), [
    ['report.pdf', 'out/', 'pdf'], ['chart.svg', '/p/out/', 'svg'],
  ]);
  // Without a start time nothing proves a named file is new.
  assert.deepEqual(madeFiles(candidates, info, undefined).map((made) => made.name), ['chart.svg']);
});

test('a Markdown link to a file on the computer is told from a web link', () => {
  for (const [href, path] of [
    ['out/report.pdf', 'out/report.pdf'], ['/tmp/my%20shot.png#top', '/tmp/my%20shot.png'], ['file:///home/me/notes.md', '/home/me/notes.md'],
    ['src/main.ts:42:7', 'src/main.ts'], ['../x/README.md', '../x/README.md'], ['/home/me/Makefile', '/home/me/Makefile'], ['C:\\r\\a.docx', 'C:\\r\\a.docx'],
    ['https://example.com/a.pdf', null], ['mailto:a@b.co', null], ['//host/a.pdf', null], ['#part.two', null], ['/docs/guide', null], ['www.example.com', null], ['javascript:a.b', null],
  ]) assert.equal(filePathFromHref(href), path, href);
});

test('a document’s links resolve from its own folder', () => {
  for (const [folder, path, out] of [
    ['docs/', 'more.md', 'docs/more.md'], ['docs/', '../out/a.png', 'out/a.png'], ['', './a.png', 'a.png'], ['/tmp/x/', '../y/a.png', '/tmp/y/a.png'],
    ['~/n/', 'a.png', '~/n/a.png'], ['docs/', '../../up.md', '../up.md'], ['docs/', '/abs/a.md', '/abs/a.md'], ['docs/', '~/a.md', '~/a.md'],
  ]) assert.equal(resolveInFolder(folder, path), out, `${folder} + ${path}`);
});
