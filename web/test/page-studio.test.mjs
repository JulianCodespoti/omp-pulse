import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { bundleDomFixture, createDomFixture, root } from './support/react-dom.mjs';

const require = createRequire(resolve(root, 'web/package.json'));
const code = await bundleDomFixture(`
import { createElement as h, act } from ${JSON.stringify(require.resolve('react'))};
import { createRoot } from ${JSON.stringify(require.resolve('react-dom/client'))};
import { PageStudio } from ${JSON.stringify(resolve(root, 'web/src/app/review/PageStudio.tsx'))};
window.fixture = { act, mount(target) {
  const r = createRoot(document.getElementById('root'));
  r.render(h(PageStudio, { open: true, onOpenChange() {}, target, sessionPath: '/s/session.jsonl' }));
  return r;
} };`);

/** Opens a page in a browser, or in an Android app that has these controls. */
async function open(t, target, controls) {
  const dom = createDomFixture(code), w = dom.window, { act } = w.fixture;
  const asked = [];
  w.fetch = (url) => { asked.push(new URL(url, w.location.href).pathname); return new Promise(() => { }); };
  if (controls) Object.assign(w, { Capacitor: { isNativePlatform: () => true }, OmpNative: controls });
  let r;
  await act(async () => { r = w.fixture.mount(target); });
  t.after(async () => { try { await act(async () => r.unmount()); } finally { dom.close(); } });
  return { asked, text: w.document.body.textContent, frames: w.document.querySelectorAll('iframe').length };
}

// The computer that serves this client is often updated long before the app is, and the app up to 0.4.1
// gave every page in it the pairings and the notifications.
test('an Android app that would give a page its own controls opens none', async (t) => {
  const server = { kind: 'port', port: 5173, path: '/', label: 'localhost:5173' };
  const file = { kind: 'file', path: '/tmp/report.html', label: 'report.html' };
  for (const target of [server, file, null]) {
    const { asked, text, frames } = await open(t, target, { saveOrShareFile: () => true });
    assert.match(text, /Update the Pulse app first/);
    assert.deepEqual(asked, []);
    assert.equal(frames, 0);
  }
  for (const controls of [{ captureScreen: () => null, takeCapture: () => null }, undefined]) {
    const { asked, text } = await open(t, server, controls);
    assert.doesNotMatch(text, /Update the Pulse app/);
    assert.ok(asked.includes('/api/preview/open'), asked.join());
  }
});
