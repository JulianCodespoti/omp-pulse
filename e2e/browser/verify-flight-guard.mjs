#!/usr/bin/env node
// Another device solves one of two tasks while the sender has no network.
// Observe the real agents' side effects, not just HTTP delivery receipts.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchBrowser } from '../lib/env.mjs';
import { openPairedPage } from '../lib/browser-pairing.mjs';
import { chatOn } from '../lib/second-daemon.mjs';
import { atRest, until } from '../lib/wait.mjs';

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: scratch,
  OMP_PULSE_TEST_SESSIONS: sessions, PI_CODING_AGENT_DIR: agent } = process.env;
assert(scratch && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && new URL(base).port !== '7682' && token
  && sessions === join(scratch, 'data', 'omp', 'sessions') && agent === join(scratch, 'agent'), 'use e2e/run.sh with its local model');
const browser = await launchBrowser();
const input = '[data-testid="composer-input"]';
const shop = join(scratch, 'shop');
const asked = task => `Use the bash tool to run \`printf x >> ${task}\`. Reply with exactly: ${task}Done`;
const marker = task => existsSync(join(shop, task)) ? readFileSync(join(shop, task), 'utf8').length : 0;
const messages = path => readFileSync(path,'utf8').trim().split('\n').map(s => JSON.parse(s).message).filter(Boolean)
  .map(m => typeof m.content === 'string' ? m.content : m.content.map(p => p.text || '').join(''));
const receipts = async (path, id) => {
  const r = await fetch(`${base}/api/receipts/${encodeURIComponent(id)}?session=${encodeURIComponent(path)}`, { headers: { Authorization:`Bearer ${token}` } });
  assert.equal(r.status, 200);
  return (await r.json()).receipt;
};
const errors = [];
async function scenario(changed) {
  const task = changed ? 'Superseded' : 'Wanted';
  const path = chatOn({ scratch, sessions }, task, 5, 'Still outstanding.');
  const url = `${base}/app/#s=${encodeURIComponent(path)}`;
  const page = await browser.newPage();
  const posts = [];
  page.on('pageerror', e => errors.push(e.name));
  page.on('request', r => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/prompt') posts.push(JSON.parse(r.postData()));
  });
  await page.evaluateOnNewDocument(() => {
    const sockets = [];
    window.WebSocket = new Proxy(window.WebSocket, { construct(t, args) { const s = new t(...args); sockets.push(s); return s; } });
    window.drop = () => sockets.forEach(s => s.close());
  });
  await page.setViewport({width:393, height:852, isMobile:true, hasTouch:true});
  await openPairedPage(page, url, token, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-entry-id="a0000002"]');
  await atRest(page);
  await page.setOfflineMode(true);
  await page.evaluate(() => window.drop());
  await page.click(input);
  await page.keyboard.sendCharacter(asked(task));
  await page.click('[data-testid="composer-send-btn"]:enabled');
  await page.waitForFunction(sel => document.querySelector(sel).value === '', {}, input);
  if (changed) {
    const r = await fetch(`${base}/api/prompt`, {method:'POST', headers: {Authorization:`Bearer ${token}`, 'Content-Type':'application/json'},
      body:JSON.stringify({sessionPath:path, commandId:crypto.randomUUID(), text:asked('Solved')})});
    assert.equal((await r.json()).ok, true);
    await until('the other device to finish', () => messages(path).at(-1) === 'SolvedDone', {timeout:30000});
    assert.equal(marker('Solved'), 1);
    assert.equal(await page.evaluate(() => document.body.innerText.includes('SolvedDone')), false);
  }
  assert.equal(posts.length, 0);
  const landing = Date.now();
  await page.setOfflineMode(false);
  const receipt = await until('a settled send on landing', async () => {
    if (!posts.length) return false;
    const end = await receipts(path,posts[0].commandId);
    return ['completed','failed'].includes(end.state) && end;
  }, { timeout: 30000, every: 100 });
  const result = { changed, state: receipt.state, code: receipt.code, ran: marker(task), posts:posts.length, elapsed:Date.now()-landing };
  console.log(result);
  assert.equal(result.posts, 1);
  assert.equal(result.ran, changed ? 0 : 1, 'leave a changed chat alone until the sender reads what happened');
  if (changed) {
    assert.equal(receipt.code, 'chat_changed');
    assert(!messages(path).includes(asked(task)));
    const status = ':is([data-testid="send-status"], [data-testid="queued-message"])';
    await page.waitForFunction(sel => document.querySelector(sel)?.innerText.includes('Not sent') && document.body.innerText.includes('SolvedDone'), {}, status);
    await page.locator(`${status} summary`).click();
    await page.waitForFunction(sel => /chat changed/i.test(document.querySelector(sel)?.innerText), {}, status);
    await page.locator(`${status} [aria-label="Edit"]`).click();
    await page.waitForFunction((sel,text) => document.querySelector(sel).value === text, {}, input, asked(task));
    await page.click(input);
    await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control');
    await page.keyboard.press('Backspace');
    await page.keyboard.sendCharacter(asked('Reviewed'));
    await page.click('[data-testid="composer-send-btn"]:enabled');
    await until('reviewed instruction', () => messages(path).at(-1) === 'ReviewedDone', {timeout:30000});
    assert.equal(posts.length, 2);
    assert.notEqual(posts[0].commandId, posts[1].commandId);
    assert.deepEqual([marker('Superseded'), marker('Reviewed')], [0, 1]);
    console.log('after review', { old: marker('Superseded'), replacement:marker('Reviewed') });
  } else {
    assert.equal(receipt.state, 'completed');
    assert.equal(messages(path).at(-1), 'WantedDone');
  }
  await page.close();
}
try {
  await scenario(false);
  await scenario(true);
  assert.deepEqual(errors, []);
} finally { await browser.close(); }
