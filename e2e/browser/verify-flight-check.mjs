#!/usr/bin/env node
// Losing the app during GET /version isn't losing the answer to a POST.
// Only the second one could already have reached an agent.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchBrowser } from '../lib/env.mjs';
import { openPairedPage } from '../lib/browser-pairing.mjs';
import { chatOn } from '../lib/second-daemon.mjs';
import { atRest } from '../lib/wait.mjs';

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: scratch,
  OMP_PULSE_TEST_SESSIONS: sessions, PI_CODING_AGENT_DIR: agent } = process.env;
assert(scratch && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && new URL(base).port !== '7682' && token
  && sessions === join(scratch, 'data', 'omp', 'sessions') && agent === join(scratch, 'agent'), 'use e2e/run.sh with its local model');
const path = chatOn({ scratch, sessions }, 'No signal yet', 2);
const url = `${base}/app/#s=${encodeURIComponent(path)}`;
const input = '[data-testid="composer-input"]';
const browser = await launchBrowser();
let posts = 0;
async function open() {
  const page = await browser.newPage();
  page.on('request', r => { if (new URL(r.url()).pathname === '/api/prompt' && r.method() === 'POST') posts++; });
  await openPairedPage(page, url, token, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-entry-id="a0000002"]');
  await atRest(page);
  return page;
}
try {
  const first = await open();
  await first.click(input);
  await first.keyboard.sendCharacter('Reply with exactly: FromFlight');
  await first.waitForSelector('[data-testid="composer-send-btn"]:enabled');
  await first.evaluate(() => {
    const send = window.fetch;
    window.fetch = (input, init) => {
      if (new URL(input.url ?? input, location.href).pathname === '/api/version') {
        window.checking = true;
        return new Promise(() => {});
      }
      return send(input, init);
    };
    document.querySelector('[data-testid="composer-send-btn"]').click();
  });
  await first.waitForFunction(sel => window.checking && document.querySelector(sel).value === '', {}, input);
  await first.close();
  assert.equal(posts, 0);
  const next = await open();
  await next.waitForFunction(() => [...document.querySelectorAll('[data-testid="reply-text"]')].some(n => n.innerText.trim() === 'FromFlight'), { timeout: 15000 }).catch(() => {});
  const rows = readFileSync(path, 'utf8').trim().split('\n').map(s => JSON.parse(s).message).filter(Boolean);
  const replies = await next.$$eval('[data-testid="reply-text"]', nodes => nodes.filter(n => n.innerText.trim() === 'FromFlight').length);
  const result = { posts, added: rows.slice(2).map(m => m.role), replies };
  console.log(result);
  assert.deepEqual(result, { posts: 1, added: ['user','assistant'], replies: 1 }, 'the new page must submit the unsent message exactly once');
} finally { await browser.close(); }
