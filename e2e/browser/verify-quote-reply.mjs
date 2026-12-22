#!/usr/bin/env node
// A phone-sized selection and a recorded diff go to the current draft. No
// message or shell command may leave on a tap other than the final Send.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, loadPuppeteer, startWebApp } from '../lib/env.mjs';
import { openPairedPage } from '../lib/browser-pairing.mjs';

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_SESSIONS: sessions } = process.env;
if (!base || !token || !sessions || base.includes('7682')) throw new Error('Run through e2e/with-test-daemon.sh');
const cwd = join(sessions, '-tmp-quote-reply');
mkdirSync(cwd, { recursive: true });
const id = '019ff400-0000-7000-0000-000000130814';
const source = join(cwd, `2026-08-21T12-00-00-000Z_${id}.jsonl`);
const excerpt = '!example is literal text';
const patch = '@@ -3 +3 @@\n-before\n+after';
const messages = [
  { role: 'user', content: [{ type: 'text', text: 'Check this example.' }] },
  { role: 'assistant', content: [{ type: 'toolCall', id: 'write-1', name: 'edit', arguments: { path: 'src/a.ts' } }] },
  { role: 'toolResult', toolName: 'edit', toolCallId: 'write-1', content: [{ type: 'text', text: 'Done' }], details: { perFileResults: [
    { path: 'src/a.ts', diff: '@@ -1 +1,230 @@\n-old\n' + Array.from({ length: 230 }, (_, i) => `+line ${i}`).join('\n') },
    { path: 'src/b.ts', diff: patch },
  ] } },
  { role: 'assistant', content: [{ type: 'text', text: `Note: ${excerpt}.` }] },
];
const entries = [{ type: 'session', version: 3, id, cwd, title: 'Reply fixture' }, ...messages.map((message, i) => ({
  type: 'message', id: `entry-${i}`, parentId: i === 0 ? null : `entry-${i - 1}`,
  timestamp: new Date(Date.now() - 5000 + i * 1000).toISOString(), message,
}))];
writeFileSync(source, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
const puppeteer = await loadPuppeteer();
const app = await startWebApp({ base, port: 5277 });
const browser = await puppeteer.launch({ headless: true, executablePath: chromium(), args: ['--no-sandbox', '--disable-dev-shm-usage'] });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  await page.setViewport({ width: 320, height: 700, isMobile: true, hasTouch: true });
  const prompts = [], errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setRequestInterception(true);
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (req.method() !== 'POST' || !['/api/prompt', '/api/command', '/api/bash'].includes(path)) return req.continue();
    const body = JSON.parse(req.postData());
    prompts.push({ path, body });
    return req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true,
      receipt: { commandId: body.commandId, sessionPath: body.sessionPath, state: 'accepted', createdAt: Date.now(), updatedAt: Date.now() },
      receiptBinding: { version: 1, requestedSessionPath: body.sessionPath, canonicalSessionPath: body.sessionPath },
    }) });
  });
  await openPairedPage(page, `${app.url}#s=${encodeURIComponent(source)}`, token, { waitUntil: 'networkidle0' });
  const field = '[data-testid=composer-input]';
  const select = async mixed => page.evaluate(({ mixed, excerpt }) => {
    const reply = document.querySelector('.is-assistant [data-testid=reply-text] p')?.firstChild;
    const start = reply.data.indexOf(excerpt);
    if (start < 0) throw new Error('Reply text missing');
    window.getSelection().setBaseAndExtent(mixed ? document.querySelector('.is-user [data-message-box]') : reply,
      mixed ? 0 : start, reply, start + excerpt.length);
  }, { mixed, excerpt });
  await page.waitForSelector('[data-testid=edit-summary-review]');
  await page.locator(field).fill('Keep my draft');
  await page.$eval(field, el => el.blur());
  await select(true);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.$('[data-testid=quote-selection]'), null, 'cross-turn selection');
  await select(false);
  await page.waitForSelector('[data-testid=quote-selection]');
  await page.tap('[data-testid=quote-selection]');
  await page.waitForSelector('[data-testid=compact-reference-row]');
  assert.equal(await page.$eval(field, el => document.activeElement === el && el.value), 'Keep my draft');
  console.log('ok  selection preserves the draft and returns keyboard focus');
  await page.tap('[data-testid=edit-summary-review]');
  await page.waitForSelector('[data-testid=change-nav]');
  await page.tap('button[aria-label="Next change"]');
  await page.waitForFunction(() => document.querySelector('[data-testid=change-nav]').textContent.includes('src/b.ts'));
  const change = '[aria-current=step] [data-testid=quote-change]';
  await page.waitForFunction(sel => {
    const rect = document.querySelector(sel)?.getBoundingClientRect();
    return rect && rect.top > 50 && rect.bottom < window.innerHeight - 50;
  }, {}, change);
  await page.tap(change);
  await page.waitForFunction(() => document.querySelectorAll('[data-testid=compact-reference-row]').length === 2);
  assert.equal(await page.$eval(field, el => document.activeElement === el && el.value), 'Keep my draft');
  assert.equal(await page.$eval('[data-testid=edit-summary-toggle]', el => el.getAttribute('aria-expanded')), 'false');
  assert.equal(prompts.length, 0);
  console.log('ok  jumped across a long diff and quoted a hunk without sending or expanding the chat');
  const request = page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/api/prompt'));
  await page.tap('[data-testid=composer-send-btn]');
  await request;
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].path, '/api/prompt');
  assert.equal(prompts[0].body.sessionPath, source);
  assert.equal(prompts[0].body.text, `Keep my draft\n\n> ${excerpt}\n\nFrom the recorded diff:\n> src/b.ts\n> ${patch.replaceAll('\n', '\n> ')}`);
  assert.deepEqual(errors, []);
  console.log('ok  exact selected passage, path and hunk reached the prompt boundary once');
} finally {
  await browser.close();
  app.stop();
}
