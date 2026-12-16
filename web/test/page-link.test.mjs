import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { root } from './support/react-dom.mjs';
import { importBundled } from './support/bundle-module.mjs';

const { pageLinkFromHref, pageLinkFromText, previewAddress } = await importBundled(resolve(root, 'web/src/domain/page-link.ts'));

test('loopback dev-server URLs open as port previews', () => {
  assert.deepEqual(pageLinkFromHref('http://localhost:5173'), { kind: 'port', port: 5173, path: '/', label: 'localhost:5173' });
  assert.deepEqual(pageLinkFromHref('http://127.0.0.1:8000/docs?x=1#top'), { kind: 'port', port: 8000, path: '/docs?x=1#top', label: 'localhost:8000/docs?x=1#top' });
  assert.equal(pageLinkFromHref('https://[::1]:3000/')?.port, 3000);
  assert.equal(pageLinkFromHref('http://0.0.0.0:4321')?.port, 4321);
  assert.equal(pageLinkFromHref('HTTP://LOCALHOST:5173')?.port, 5173);
});

test('other hosts, privileged or missing ports stay ordinary links', () => {
  for (const href of ['http://localhost', 'http://localhost:80/', 'http://localhost:70000', 'https://example.com:5173', 'http://localhost.evil.com:5173', 'http://127.0.0.1.nip.io:5173', '#anchor', 'mailto:a@b.c', 'javascript:alert(1)//x.html']) {
    assert.equal(pageLinkFromHref(href), null, href);
  }
});

test('HTML files open as file previews, as written', () => {
  assert.deepEqual(pageLinkFromHref('/tmp/report.html'), { kind: 'file', path: '/tmp/report.html', label: 'report.html' });
  assert.deepEqual(pageLinkFromHref('file:///tmp/My%20Report.HTM#s2'), { kind: 'file', path: 'file:///tmp/My%20Report.HTM', label: 'My Report.HTM' });
  assert.equal(pageLinkFromHref('out/index.html?x=1')?.path, 'out/index.html');
  assert.equal(pageLinkFromHref('report.html')?.path, 'report.html');
  assert.equal(pageLinkFromHref('C:\\Users\\me\\r.html')?.path, 'C:\\Users\\me\\r.html');
  for (const href of ['notes.md', '/tmp/x.html/', 'out/.hidden.html', 'https://example.com/r.html', 'ftp://h/r.html']) {
    assert.equal(pageLinkFromHref(href), null, href);
  }
});

test('bare text needs a folder or a URL', () => {
  assert.equal(pageLinkFromText('index.html'), null);
  assert.equal(pageLinkFromText('out/index.html:12')?.path, 'out/index.html');
  assert.equal(pageLinkFromText(' http://localhost:5173/ ')?.port, 5173);
  assert.equal(pageLinkFromText('see out/index.html'), null);
  assert.equal(pageLinkFromText('src/main.ts'), null);
});

test('preview accepts a pasted local route without escaping its capability or changing host', () => {
  for (const prefix of ['5173', 'localhost:5173', '127.0.0.1:5173', 'http://[::1]:5173']) {
    assert.deepEqual(previewAddress(prefix + '/../../demo?q=42#nav'), { kind: 'port', port: 5173, path: '/demo?q=42#nav', label: 'localhost:5173/demo?q=42#nav' });
  }
  for (const bad of ['file:///tmp/index.html', 'https://example.com:8080', '127.0.0.999:5173', '80', '65536', 'localhost:8080@remote.example']) assert.equal(previewAddress(bad), null, bad);
});
