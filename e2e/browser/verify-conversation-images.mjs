#!/usr/bin/env node
// A phone-sized browser reads images from a session workspace, not from /app/.
// The browser deliberately cannot reach the external host. No real network origin is needed.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { openPairedPage } from '../lib/browser-pairing.mjs';
import { chromium, loadPuppeteer } from '../lib/env.mjs';
import { gradientPng } from '../../scripts/ui/states/fixtures.mjs';

const base = process.env.OMP_PULSE_TEST_BASE;
const token = process.env.OMP_PULSE_TEST_TOKEN;
const root = process.env.OMP_PULSE_TEST_SESSIONS;
const scratch = process.env.OMP_PULSE_TEST_TMP;
assert(root && token && scratch && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && !base.endsWith(':7682'), 'run through e2e/with-test-daemon.sh');
const headers = { Authorization: `Bearer ${token}` };
assert.equal((await (await fetch(`${base}/api/status`, { headers })).json()).sessionsRoot, root);
const cwd = join(scratch, 'workout-quest');
const path = 'ui-audit-captures/design-concepts/inapp/exercise-picker-cards/screen-dark.png';
const session = join(root, 'review', '2026-12-08T12-00-00-000Z_019ff500-0000-7000-0000-000000000731.jsonl');
const remote = 'https://design-review.invalid/light.png';
mkdirSync(dirname(join(cwd, path)), { recursive: true });
mkdirSync(dirname(session), { recursive: true });
const png = Buffer.from(gradientPng(80, 60), 'base64');
writeFileSync(join(cwd, path), png);
writeFileSync(join(cwd, 'example.png'), png);
const now = new Date().toISOString();
const review = `### Select Exercise mockup\n\n<img src="${path}" alt="Outlined exercise cards" width="340">\n\n![Dark mockup](${path})\n\n![Light mockup](${remote})\n\nExample: \`<img src="example.png" alt="Not a preview">\``;
writeFileSync(session, [
  { type: 'session', id: '019ff500-0000-7000-0000-000000000731', cwd, title: 'Review the exercise picker' },
  { type: 'message', id: 'user', timestamp: now, message: { role: 'user', content: [{ type: 'text', text: 'Show me the design.' }] } },
  { type: 'message', id: 'reply', parentId: 'user', timestamp: now, message: { role: 'assistant', content: [{ type: 'text', text: review }] } },
].map(e => JSON.stringify(e)).join('\n') + '\n');
const imageURL = path => `${base}/api/image?${new URLSearchParams({ session, path })}`;
assert.equal((await fetch(imageURL(path))).status, 401);
assert.equal((await fetch(imageURL('example.png'), { headers })).status, 403);
assert.deepEqual(Buffer.from(await (await fetch(imageURL(path), { headers })).arrayBuffer()), png);
const browser = await (await loadPuppeteer()).launch({ executablePath: chromium(), headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, isMobile: true });
  const imports = [];
  const remoteAuth = [];
  const wrongPaths = [];
  await page.setRequestInterception(true);
  page.on('request', req => {
    const url = req.url();
    if (url === remote) {
      remoteAuth.push(req.headers().authorization);
      void req.abort();
    } else {
      if (url.includes('/api/saved-image') && req.method() === 'POST') imports.push(req.postData());
      if (url.startsWith(base) && new URL(url).pathname.includes('ui-audit-captures')) wrongPaths.push(url);
      void req.continue();
    }
  });
  await openPairedPage(page, `${base}/app/#s=${encodeURIComponent(session)}`, token);
  for (const alt of ['Outlined exercise cards', 'Dark mockup']) {
    await page.waitForFunction(alt => [...document.images].some(img => img.alt === alt && img.naturalWidth === 80 && img.naturalHeight === 60), {}, alt);
  }
  assert.deepEqual(wrongPaths, [], 'relative workspace path resolved against the browser origin');
  assert.equal(await page.$('img[alt="Not a preview"]'), null);
  assert.deepEqual(imports, [], 'opening the message must not import an external image');
  // The host becomes unreachable asynchronously: its preview is replaced by
  // a failure tile. Click the action on that tile, not the outgoing preview.
  const save = page.locator('[data-image-state="remote-failed"] [data-testid="image-save"]');
  const [denied] = await Promise.all([
    page.waitForResponse(res => res.url().includes('/api/saved-image') && res.request().method() === 'POST'),
    save.click(),
  ]);
  assert.equal(denied.status(), 403, 'unapproved HTTPS origin must be denied');
  assert.equal(imports.length, 1);
  assert(remoteAuth.every(value => value == null), 'Pulse credentials went to an external host');
  await page.waitForFunction(() => document.querySelector('[data-testid="image-save-error"]')?.textContent.includes("design-review.invalid"));
  console.log('Workspace tag and Markdown both decoded; code remained inert; external image import required an explicit action and host approval.');
} finally {
  await browser.close();
}
