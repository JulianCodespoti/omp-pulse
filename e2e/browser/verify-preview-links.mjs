#!/usr/bin/env node
// Keep the visible controls of a folded message usable without opening the
// entire message. Keyboard users must still be able to reach the hidden ones.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchBrowser } from '../lib/env.mjs';
import { openPairedPage } from '../lib/browser-pairing.mjs';
import { atRest } from '../lib/wait.mjs';

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_SESSIONS: sessions, OMP_PULSE_TEST_TMP: tmp } = process.env;
assert(tmp && sessions === join(tmp, 'data', 'omp', 'sessions') && token && /^http:\/\/127\.0\.0\.1:\d+$/.test(base)
  && new URL(base).port !== '7682', 'Run through e2e/run.sh e2e/browser/verify-preview-links.mjs');
const cwd = join(sessions, '--review--');
mkdirSync(cwd, { recursive: true });
const report = new URL('/api/version', base);
report.hostname = 'report.localhost';
const review = `Read [the report](${report}).\n\n${'Consider the change in browser versions. '.repeat(48)}\n\nCompare [last week](${report}#before).`;
const browser = await launchBrowser();
try {
  const moves = [];
  for (const sent of [true, false]) {
    const page = await browser.newPage();
    await page.setViewport({ width: 411, height: 840, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true });
    await page.evaluateOnNewDocument(() => localStorage.setItem('omp-appearance', JSON.stringify({ messageStyle: 'bubbles', longReplies: 'preview' })));
    const id = crypto.randomUUID();
    const stamp = new Date(Date.now() - 60_000).toISOString();
    const path = join(cwd, `${stamp.replace(/[:.]/g, '-')}_${id}.jsonl`);
    const texts = sent ? [review, 'Read it.'] : ['What changed?', review, 'Thank you.', 'All done.'];
    const entries = [{ type: 'session', version: 3, id, cwd, title: 'Review', timestamp: stamp }, ...texts.map((text, i) => ({
      type: 'message', id: `m${i}`, parentId: i ? `m${i - 1}` : null, timestamp: stamp,
      message: { role: i % 2 === 0 ? 'user' : 'assistant', content: [{ type: 'text', text }] },
    }))];
    writeFileSync(path, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
    await openPairedPage(page, `${base}/app/#s=${encodeURIComponent(path)}`, token);
    const fold = '[data-testid="reply-expand"]';
    const link = '[data-testid="reply-text"] a';
    await page.waitForSelector(`${fold}[aria-expanded=false]`, { visible: true });
    await page.waitForSelector(link, { visible: true });
    const position = (selector = link) => page.$eval(selector, node => new Promise(resolve => {
      const watcher = new IntersectionObserver(([frame]) => {
        watcher.disconnect();
        resolve({ y: Math.round(frame.boundingClientRect.y), seen: frame.intersectionRatio > 0 });
      });
      watcher.observe(node);
    }));
    await atRest(page);
    const before = await position();
    assert.ok(before.seen);
    const target = browser.waitForTarget(t => t.url() === report.href);
    await page.tap(link);
    const tab = await (await target).page();
    await tab.close();
    await page.bringToFront();
    await atRest(page);
    const after = await position();
    const expanded = await page.$eval(fold, node => node.ariaExpanded === 'true');
    console.log(`${sent ? 'Request' : 'Earlier answer'}: link at ${before.y} then ${after.y} px, expanded: ${expanded}`);
    moves.push(expanded || !after.seen || Math.abs(after.y - before.y) > 1);
    // Tab must reach the second link, even if the first one no longer
    // opens the entire message for it.
    await page.focus(link);
    await page.keyboard.press('Tab');
    await page.waitForFunction(selector => document.activeElement?.hash === '#before'
      && document.querySelector(selector)?.ariaExpanded === 'true', {}, fold);
    await atRest(page);
    assert.ok((await position(`${link}:focus`)).seen, 'the link below the fold must be in view');
    console.log('Tab revealed the link below the fold');
    await page.close();
  }
  assert.ok(!moves.some(Boolean), 'visiting a visible link must not unfold the message');
} finally {
  await browser.close();
}
