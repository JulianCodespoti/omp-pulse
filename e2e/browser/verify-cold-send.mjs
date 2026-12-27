#!/usr/bin/env node
// The listing's control flag describes the *agent*, not the paired device.
// Stop the app between saving a chat and trying to give it another job.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchBrowser } from '../lib/env.mjs';
import { openPairedPage } from '../lib/browser-pairing.mjs';
import { showSessionsList } from '../lib/chat-nav.mjs';
import { chatOn } from '../lib/second-daemon.mjs';
import { atRest, until } from '../lib/wait.mjs';

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: scratch,
  OMP_PULSE_TEST_SESSIONS: sessions, PI_CODING_AGENT_DIR: agent } = process.env;
assert(scratch && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && new URL(base).port !== '7682' && token
  && sessions === join(scratch, 'data', 'omp', 'sessions') && agent === join(scratch, 'agent'), 'use e2e/run.sh with its local model');
const sessionPath = chatOn({ scratch, sessions }, 'Old invoices', 5, 'Invoice still missing.');
await until('the catalogue to include the saved chat', async () => {
  const r = await fetch(`${base}/api/sessions?limit=50`, {headers: {Authorization: `Bearer ${token}`}});
  return (await r.json()).sessions.some(row => row.path === sessionPath);
});
const url = `${base}/app/`;
const input = '[data-testid="composer-input"]', send = '[data-testid="composer-send-btn"]';
const text = 'Reply with exactly: HomeAgain';
async function device(role) {
  const ask = async (route, data) => {
    const response = await fetch(`${base}/api/${route}`, { method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const { code } = await ask('devices/pairing-codes', { role, name: `travel-${role}` });
  const pair = await ask('pair', { code, name: `travel-${role}` });
  assert.equal(pair.device.role, role);
  return pair.token;
}
async function openChat(page) {
  await showSessionsList(page);
  const row = await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="session-row"]')].find(n => n.textContent.includes('Old invoices')));
  await row.evaluate(r => r.click());
  await page.waitForSelector('[data-entry-id="a0000002"]');
}
async function trip(role) {
  const key = await device(role);
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 393, height: 852, isMobile: true, hasTouch: true });
    const paired = page.waitForResponse(r => new URL(r.url()).pathname === '/api/device' && r.ok());
    await openPairedPage(page, url, key, { waitUntil: 'domcontentloaded' });
    await paired;
    await openChat(page);
    await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated');
    const flags = await until('the chat and its directory on disk', () => page.evaluate(path => new Promise(resolve => {
      const opening = indexedDB.open('omp-pulse-offline');
      opening.onsuccess = () => {
        const db = opening.result;
        const read = name => new Promise(done => {
          const request = db.transaction(name).objectStore(name).getAll();
          request.onsuccess = () => done(request.result);
        });
        Promise.all([read('sessions'),read('history')]).then(([lists, tails]) => {
          const row = lists[0]?.sessions.find(item => item.path === path);
          resolve(row && tails.some(tail => tail.messages?.length) && [row.sessionState?.confidence, row.sessionState?.owner.kind, row.capabilities?.control, row.sessionState?.capabilities?.send]);
        }).finally(() => db.close());
      };
    }), sessionPath));
    await page.close();
    const phone = await browser.newPage();
    await phone.setViewport({ width: 393, height: 852, isMobile: true, hasTouch: true });
    await phone.setOfflineMode(true);
    await phone.goto(url, { waitUntil: 'domcontentloaded' });
    await openChat(phone);
    await phone.waitForSelector(input);
    await atRest(phone);
    await phone.click(input);
    await phone.keyboard.sendCharacter(text);
    await atRest(phone);
    const allowed = !!await phone.$(send + ':enabled');
    console.log(role, { flags, allowed, offline: await phone.evaluate(() => !navigator.onLine) });
    if (role !== 'control' || !allowed) return allowed;
    const offline = phone.waitForRequest(r => new URL(r.url()).pathname === '/api/version');
    await phone.click(send);
    await phone.waitForFunction(selector => !document.querySelector(selector).value, {}, input);
    // Closing *during* preflight is a different regression. Finish the
    // offline attempt before restarting, as if the phone was put away later.
    await offline;
    await phone.waitForFunction(async () => !(await navigator.locks.query()).held.some(lock => lock.name.startsWith('omp-pulse-outbox-drain:')));
    assert(!readFileSync(sessionPath, 'utf8').includes('HomeAgain'));
    // Chrome warns that there's an unsent message. Choose Leave.
    phone.once('dialog', dialog => dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss());
    await phone.reload({waitUntil: 'domcontentloaded'});
    await phone.waitForSelector('[data-entry-id="a0000002"]');
    await phone.setOfflineMode(false);
    await until('one saved question and answer', () => {
      const messages = readFileSync(sessionPath, 'utf8').trim().split('\n').map(line => JSON.parse(line).message).filter(Boolean);
      return messages.length >= 4 && messages.at(-1).role === 'assistant';
    }, { timeout: 30_000 });
    await phone.waitForFunction(() => [...document.querySelectorAll('[data-testid="reply-text"]')].some(n => n.textContent.trim() === 'HomeAgain'));
    const words = readFileSync(sessionPath, 'utf8').trim().split('\n').map(line => JSON.parse(line).message).filter(Boolean)
      .map(m => typeof m.content === 'string' ? m.content : m.content.map(p => p.text ?? '').join(''));
    assert.deepEqual(words.slice(2), [text, 'HomeAgain']);
    console.log('on return', words.slice(2));
    return allowed;
  } finally { await browser.close(); }
}
assert.deepEqual([await trip('read'), await trip('control')], [false, true], 'only the paired writer can send after a cold start offline');
