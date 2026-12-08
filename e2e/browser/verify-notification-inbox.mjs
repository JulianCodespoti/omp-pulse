#!/usr/bin/env node
// Real control and read-only pairings in separate browser profiles, against one disposable daemon.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium, loadPuppeteer } from '../lib/env.mjs';
import { openPairedPage } from '../lib/browser-pairing.mjs';

const base = process.env.OMP_PULSE_TEST_BASE;
const owner = process.env.OMP_PULSE_TEST_TOKEN;
const root = process.env.OMP_PULSE_TEST_SESSIONS;
assert(owner && root && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && !base.endsWith(':7682'), 'run through e2e/with-test-daemon.sh');
async function api(route, body, token = owner) {
  const response = await fetch(`${base}/api/${route}`, {
    method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  assert(response.ok, `${route}: HTTP ${response.status}`);
  return response.json();
}
assert.equal((await api('status')).sessionsRoot, root);
const browser = await (await loadPuppeteer()).launch({ executablePath: chromium(), headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-background-timer-throttling'] });
const id = name => `[data-testid="${name}"]`;
try {
  async function pairedInbox(role) {
    const { code } = await api('devices/pairing-codes', { role, name: `Test ${role}` });
    const { token } = await api('pair', { code });
    const page = await (await browser.createBrowserContext()).newPage();
    await page.setViewport({ width: 390, height: 844, isMobile: true });
    await openPairedPage(page, `${base}/app/`, token);
    const menu = await page.waitForSelector(`${id('new-session-menu')}, ${id('session-back')}`, { visible: true });
    await menu.click();
    await (await page.waitForSelector(id('switcher-inbox'), { visible: true })).click();
    await page.waitForSelector(id('inbox-empty'));
    return page;
  }
  const control = await pairedInbox('control');
  const reader = await pairedInbox('read');
  await reader.waitForSelector(id('inbox-readonly'));
  for (const body of ['First reply', 'Second reply']) {
    await api('debug/notify', { session: join(root, 'fixture.jsonl'), body });
    await control.waitForFunction(text => [...document.querySelectorAll('[data-testid="inbox-row"]')].some(r => r.textContent.includes(text)), {}, body);
  }
  await reader.waitForFunction(() => document.querySelectorAll('[data-testid="inbox-row"]').length === 2);
  assert.equal(await reader.$(id('inbox-dismiss')), null);
  const [first] = await control.$$eval(id('inbox-row'), rows => rows.filter(r => r.textContent.includes('First reply')).map(r => r.dataset.id));
  assert.ok(first);
  await control.click(`${id('inbox-row')}[data-id="${first}"] ${id('inbox-dismiss')}`);
  await reader.waitForFunction(() => {
    const rows = document.querySelectorAll('[data-testid="inbox-row"]');
    return rows.length === 1 && rows[0].dataset.read === 'false' && rows[0].textContent.includes('Second reply');
  });
  await control.click(id('inbox-mark-all'));
  await reader.waitForSelector(`${id('inbox-row')}[data-read="true"]`);
  const snapshot = await api('notifications');
  assert.equal(snapshot.notifications.filter(n => n.dismissed).length, 1);
  assert(snapshot.notifications.every(n => n.read));
  console.log('Two independent browser clients received updates; dismissing the first same-tag reply preserved the second, and its later read synced.');
} finally {
  await browser.close();
}
