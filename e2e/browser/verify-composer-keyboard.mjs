#!/usr/bin/env node
// The soft keyboard either resizes the layout (Android) or only covers part
// of it (iOS). Exercise both against real layout without sending a message.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { openPairedPage } from '../lib/browser-pairing.mjs';
import { launchBrowser } from '../lib/env.mjs';
import { atRest, until } from '../lib/wait.mjs';

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: tmp, OMP_PULSE_TEST_SESSIONS: root } = process.env;
assert(token && tmp && root === join(tmp, 'data', 'omp', 'sessions') && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && !base.endsWith(':7682'),
  'run through e2e/run.sh e2e/browser/verify-composer-keyboard.mjs');
const id = crypto.randomUUID();
const dir = join(root, '--keyboard--');
mkdirSync(dir, { recursive: true });
const path = join(dir, `2026-10-15T01-00-00-000Z_${id}.jsonl`);
const timestamp = new Date().toISOString();
writeFileSync(path, [
  { type: 'session', version: 3, id, timestamp, cwd: tmp, title: 'Keyboard' },
  { type: 'message', id: 'a', timestamp, message: { role: 'user', content: 'Hello' } },
].map(row => JSON.stringify(row)).join('\n') + '\n');

const phone = { width: 411, height: 840, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true };
const tabs = '[data-testid="main-tab-bar"]';
const chat = '[data-testid="composer-input"]';
const home = '[data-testid="new-session-input"]';
const browser = await launchBrowser();
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  await page.setViewport(phone);
  await openPairedPage(page, `${base}/app/#s=${encodeURIComponent(path)}`, token, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="chat-message"]');

  // A synchronous layout read sees the new dimensions before Chromium has
  // even dispatched resize. Give every simulated keyboard step a paint or
  // the browser can coalesce the entire open/close sequence into one event.
  async function resize(height) {
    await page.setViewport({ ...phone, height });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.evaluate(() => innerHeight), height);
  }

  async function pasteAtEnd(screen) {
    const field = await page.$(chat);
    const measure = () => field.evaluate(node => ({
      width: node.clientWidth,
      below: node.scrollHeight - node.scrollTop - node.clientHeight,
      line: parseFloat(getComputedStyle(node).lineHeight),
      end: node === document.activeElement && node.selectionStart === node.value.length && node.selectionEnd === node.value.length,
    }));
    const before = await measure();
    // Chromium makes the insertion point visible as it inserts the text.
    // Making room for Expand afterwards used to wrap it onto more lines.
    await page.keyboard.sendCharacter('\n' + 'Check how many items are left in this basket.\n'.repeat(7) + 'Show the total.');
    const expand = '[data-testid="composer-expand"]';
    await page.waitForSelector(expand, { visible: true });
    await atRest(page);
    const pasted = await measure();
    await page.keyboard.type('!');
    await atRest(page);
    const typed = await measure();
    console.log(`${screen} draft below the editor after insertion and one more character (px): ${pasted.below}, ${typed.below}`);
    assert.ok(pasted.end && typed.end && pasted.below < pasted.line, 'the last line with the caret is visible');
    assert.equal(pasted.width, before.width, 'Expand did not rewrap the draft');
    assert.ok(Math.abs(pasted.below - typed.below) <= 1, 'one more letter did not jump to a different line');
    for (const open of [true, false]) {
      await page.tap(expand);
      await page.waitForSelector(`${expand}[aria-expanded="${open}"]`);
      await atRest(page);
      const resized = await measure();
      assert.ok(resized.end && resized.below < resized.line, 'the button keeps the caret in view');
    }
    // Reading the start of a longer draft with the caret still at the
    // other end is not a request to go back to the end.
    await page.keyboard.sendCharacter('\nAnother line.'.repeat(16));
    await field.evaluate(node => { node.scrollTop = 0; });
    await atRest(page);
    for (const open of [true, false]) {
      await page.tap(expand);
      await page.waitForSelector(`${expand}[aria-expanded="${open}"]`);
      await atRest(page);
      assert.equal(await field.evaluate(node => node.scrollTop), 0, 'reading the start survives a resize');
    }
    await field.evaluate(node => node.select());
    await page.keyboard.sendCharacter('Draft');
    await page.waitForSelector(expand, { hidden: true });
    await field.dispose();
  }

  async function modelDuringDraft(chip) {
    await page.keyboard.sendCharacter(Array.from({ length: 31 }, (_, i) => `\nLine ${i + 1}: red green blue.`).join(''));
    const field = await page.$(chat);
    await field.evaluate(node => { node.scrollTop = node.scrollHeight / 2; });
    await atRest(page);
    await page.touchscreen.tap(71, 281);
    await atRest(page);
    const draft = () => field.evaluate(node => [node.value, node.selectionStart, node.selectionEnd, node.scrollTop]);
    const before = await draft();
    assert.ok(before[3] > 0 && before[1] < before[0].length, 'editing in the middle of the draft');

    // Android resizes *after* focus changes in both directions. Look at
    // the gap between the editor and the bottom edge in the intervening
    // paints, not just the two positions after the keyboard has caught up.
    const bottom = () => field.evaluate(node => new Promise(resolve => {
      const observer = new IntersectionObserver(([entry]) => {
        observer.disconnect();
        resolve(Math.round(entry.boundingClientRect.bottom));
      });
      observer.observe(node);
    }));
    const positions = [await bottom()];
    const panel = '[data-testid="model-picker"]';
    await page.tap(chip);
    await page.waitForSelector(`${panel}:focus-within`);
    await atRest(page);
    positions.push(await bottom());
    await resize(phone.height);
    await atRest(page);
    positions.push(await bottom());
    await page.tap(`${panel} [data-testid="sheet-close"]`);
    await page.waitForSelector(`${chat}:focus`);
    await atRest(page);
    positions.push(await bottom());
    await resize(444);
    await atRest(page);
    positions.push(await bottom());
    console.log(`Editor across Model, with the keyboard lagging focus (px): ${positions.join(', ')}`);
    assert.deepEqual(await draft(), before, 'return to the same text, selection and scroll position');
    assert.equal(positions[0], positions[4]);
    assert.equal(positions[1], positions[0], 'Model taking focus must not lift the draft ahead of the keyboard');
    assert.equal(positions[3], positions[2], 'returning focus must not drop the draft ahead of the keyboard');
    await field.evaluate(node => node.select());
    await page.keyboard.sendCharacter('Draft');
    await field.dispose();
  }

  const afterBack = [];
  async function edit(selector, screen) {
    await page.waitForSelector(tabs, { visible: true });
    await page.waitForSelector(selector, { visible: true });
    await atRest(page);
    // A file without a model gets its name from the child started on
    // focus. Don't let a fast startup hide that first editor position.
    const cold = screen === 'Chat';
    let prewarm;
    if (cold) {
      await page.setRequestInterception(true);
      page.on('request', request => {
        if (!prewarm && new URL(request.url()).pathname === '/api/prewarm') prewarm = request;
        else void request.continue();
      });
    }
    await page.tap(selector);
    await page.waitForSelector(`${selector}:focus`);
    await page.waitForSelector(tabs, { visible: true });
    await page.keyboard.type('Draft');
    if (cold) {
      await resize(444);
      await atRest(page);
      const chip = '[data-testid="composer-model"]';
      const bottom = () => page.$eval(selector, node => Math.round(node.getBoundingClientRect().bottom));
      assert.ok(!await page.$(chip), 'no model saved in the file');
      const before = await bottom();
      await until('prewarming on focus', () => prewarm);
      await prewarm.continue();
      await page.waitForSelector(chip, { visible: true, timeout: 30_000 });
      await atRest(page);
      const after = await bottom();
      console.log(`Editor before and after the model appears (px): ${before}, ${after}`);
      assert.equal(after, before, 'the model name must not lift the field being edited');
      await pasteAtEnd(screen);
      await modelDuringDraft(chip);
      await resize(phone.height);
      await page.waitForSelector(tabs, { visible: true });
      await page.tap(selector);
      await page.waitForSelector(tabs, { visible: true });
    }
    if (screen === 'Director') {
      await resize(444);
      await pasteAtEnd(screen);
      await resize(phone.height);
      await page.waitForSelector(tabs, { visible: true });
      await page.tap(selector);
      await page.waitForSelector(tabs, { visible: true });
    }
    const field = await page.$(selector);
    const assertPosition = async bottom => {
      const state = await field.evaluate((node, tabs) => ({
        count: document.querySelectorAll('textarea[data-composer-input]').length,
        focused: node === document.activeElement,
        text: node.value,
        tabs: document.querySelector(tabs)?.getBoundingClientRect().bottom <= node.getBoundingClientRect().top,
        bottom: node.getBoundingClientRect().bottom,
      }), tabs);
      const { bottom: actual, ...editor } = state;
      assert.deepEqual(editor, { count: 1, focused: true, text: 'Draft', tabs: true });
      assert.ok(Math.abs(actual - bottom) < 2, `${selector} bottom at ${actual}, expected ${bottom}`);
    };
    await atRest(page);
    const margin = phone.height - (await field.evaluate(node => node.getBoundingClientRect().bottom));
    // The row of buttons, with the model, stands under it.
    assert.ok(margin >= 0 && margin < 80, `unexpected space below the input: ${margin}`);
    for (const height of [730, 602, 484, 516, 484, 444]) {
      await resize(height);
      await assertPosition(height - margin);
    }
    // System Back can dismiss the keyboard without blurring the textarea.
    // Looking only once the view settles misses the first full-height
    // paint. The phone used to draw the editor there, then lift it 55px.
    await field.evaluate((node, height) => {
      const positions = window.fullHeight = [];
      const watch = () => {
        const observer = new IntersectionObserver(([frame]) => {
          observer.disconnect();
          if (frame.rootBounds.height === height && frame.isIntersecting) {
            positions.push(Math.round(frame.boundingClientRect.bottom));
          }
        });
        observer.observe(node);
        window.keyboardFrame = requestAnimationFrame(watch);
      };
      watch();
    }, phone.height);
    await resize(phone.height);
    await page.waitForSelector(tabs, { visible: true });
    assert.ok(await field.evaluate(node => document.activeElement === node), 'Back should preserve the caret');
    await page.waitForFunction(() => window.fullHeight.length >= 3);
    afterBack.push({ screen, bottoms: await page.evaluate(() => {
      cancelAnimationFrame(window.keyboardFrame);
      return window.fullHeight;
    }) });
    await page.tap(selector);
    await page.waitForSelector(tabs, { visible: true });
    // Model Safari panning as the keyboard opens. A pinch is not a keyboard.
    for (const [gap, scale] of [[0.4, 1], [216, 1], [298, 1], [298, 1.5], [298, 1]]) {
      await visualGap(gap, scale);
      await assertPosition(phone.height - (scale === 1 ? gap : 0) - margin);
    }
    await field.evaluate(node => node.blur());
    await visualGap(130, 1);
    assert.ok(await page.$(tabs), 'tabs stay available while the overlay closes');
    for (const gap of [0, 0.3, -0.4, 0.75, 0]) {
      await visualGap(gap, 1);
      assert.ok(await page.$(tabs), `tabs flickered at a ${gap}px gap`);
    }
    await field.dispose();
  }

  async function visualGap(gap, scale) {
    await page.evaluate(async (gap, scale) => {
      const vv = window.visualViewport;
      const top = gap > 1 ? 24 : 0;
      for (const [key, value] of Object.entries({ height: innerHeight - gap - top, offsetTop: top, scale })) {
        if (gap === 0) delete vv[key];
        else Object.defineProperty(vv, key, { configurable: true, value });
      }
      vv.dispatchEvent(new Event('resize'));
      vv.dispatchEvent(new Event('scroll'));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, gap, scale);
  }

  // Force overflow even with one fixture chat. WebViews without scrollbar-width
  // need the WebKit rule too, or the thumb cuts the active tab off the editor.
  await page.waitForSelector('[data-testid="working-set"] [data-active]', { visible: true });
  const tabLayout = await page.$eval('[data-testid="working-set"]', rail => {
    const nav = rail.closest('nav');
    const add = rail.querySelector('[data-testid="tab-new-chat"]');
    const director = nav.querySelector('[data-testid="tab-director"]');
    rail.style.maxWidth = '60px';
    try {
      const right = director.getBoundingClientRect().right;
      rail.scrollLeft = rail.scrollWidth;
      const tab = rail.querySelector('[data-active]');
      const editor = nav.nextElementSibling;
      return {
        first: rail.firstElementChild === add,
        scrolledAway: add.getBoundingClientRect().right <= rail.getBoundingClientRect().left,
        directorFixed: director.getBoundingClientRect().right === right,
        scrollbar: getComputedStyle(rail).scrollbarWidth,
        webkit: getComputedStyle(rail, '::-webkit-scrollbar').display,
        gap: editor.getBoundingClientRect().top - tab.getBoundingClientRect().bottom,
      };
    } finally {
      rail.scrollLeft = 0;
      rail.style.removeProperty('max-width');
    }
  });
  assert.deepEqual(tabLayout, { first: true, scrolledAway: true, directorFixed: true, scrollbar: 'none', webkit: 'none', gap: 0 });

  await edit(chat, 'Chat');
  await page.tap('[data-testid="tab-new-chat"]');
  await page.waitForSelector(home, { visible: true });
  await page.waitForSelector('[data-testid="tab-new-chat"]', { hidden: true });
  assert.equal(await page.$eval('[data-testid="new-session-project"]', chip => chip.textContent.trim()), basename(tmp));
  await edit(home, 'New chat');
  let lookups = 0;
  page.on('request', request => {
    if (request.method() === 'GET' && new URL(request.url()).pathname === '/api/director/session') lookups++;
  });
  await page.tap('[data-testid="tab-director"]');
  await page.waitForSelector('[data-testid="director-header"]');
  await edit(chat, 'Director');
  assert.equal(lookups, 1, 'typing in Director must not trigger a loop of requests');
  for (const { screen, bottoms } of afterBack) {
    console.log(`${screen} at full height after Back, editor bottom (px): ${bottoms.join(', ')}`);
  }
  assert.deepEqual(afterBack.filter(({ bottoms }) => Math.max(...bottoms) - Math.min(...bottoms) > 1)
    .map(({ screen }) => screen), [], 'the editor stays steady as the keyboard closes');

  // The native shell delivers a warm notification without a page reload.
  await page.evaluate(path => {
    history.replaceState(null, '', `#s=${encodeURIComponent(path)}`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  }, path);
  await page.waitForSelector('[data-testid="chat-message"]');
  await page.waitForSelector('[data-testid="session-back"][aria-label="Open chats"]');
  await page.waitForSelector('[data-testid="tab-director"]');
  assert.equal(await page.$('[data-testid="tab-chats"]'), null);
  assert.ok(!await page.$('[data-testid="director-header"]'));
  assert.doesNotMatch(await page.$eval(chat, input => input.placeholder), /Director/);
} finally {
  await browser.close();
}
