#!/usr/bin/env node
// What gets tapped when two chats have different lists of recent models.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { atRest } from '../lib/wait.mjs';
import { launchBrowser } from '../lib/env.mjs';
import { openPairedPage } from '../lib/browser-pairing.mjs';

const {
  OMP_PULSE_TEST_BASE: base,
  OMP_PULSE_TEST_TOKEN: token,
  OMP_PULSE_TEST_TMP: tmp,
  OMP_PULSE_TEST_SESSIONS: root,
  PI_CODING_AGENT_DIR: profile,
  OMP_BIN: binary,
} = process.env;
assert(
  token && tmp && root === join(tmp, 'data', 'omp', 'sessions') && profile === join(tmp, 'agent') &&
    binary === resolve('e2e/lib/director-omp.sh') && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && !base.endsWith(':7682'),
  'run through e2e/run.sh e2e/browser/verify-director-model.mjs',
);

const provider = createServer((req, res) => {
  req.resume();
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const frame = (delta, finish_reason) => `data: ${JSON.stringify({ id: 'answer', object: 'chat.completion.chunk', created: 1,
    model: 'director', choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  res.write(frame({ role: 'assistant', content: 'Checked the models.' }, null));
  res.end(frame({}, 'stop') + 'data: [DONE]\n\n');
});
await once(provider.listen(0, '127.0.0.1'), 'listening');
let browser;
try {
  writeFileSync(
    join(profile, 'models.yml'),
    JSON.stringify({
      providers: {
        pulsefixture: {
          baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
          auth: 'none',
          api: 'openai-completions',
          models: [
            { id: 'director', name: 'Director fixture', reasoning: false, input: ['text', 'image'] },
            // All twelve are available, but fall beyond the 200-row limit
            // unless the agent in this particular chat used them recently.
            ...Array.from({ length: 230 }, (_, i) => ({ id: `aa${i}`, name: `Aardvark ${i}`, reasoning: false, input: ['text'] })),
            ...Array.from({ length: 12 }, (_, i) => ({ id: `alt${i}`, name: `Alternate ${i}`, reasoning: false, input: ['text'] })),
          ],
        },
      },
    }),
  );

  const cwd = join(tmp, 'checkout-repo');
  const dir = join(root, '--checkout-repo--');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(dir, { recursive: true });
  const id = crypto.randomUUID();
  const timestamp = new Date().toISOString();
  const session = join(dir, `2026-10-15T01-00-00-000Z_${id}.jsonl`);
  const transcript = [
    { type: 'session', version: 3, id, timestamp, cwd, title: 'Checkout API' },
    { type: 'message', id: 'a', timestamp, message: { role: 'user', content: 'Check retry logic' } },
    { type: 'message', id: 'b', parentId: 'a', timestamp, message: { role: 'assistant', content: [{ type: 'text', text: 'Retries look clean.' }] } },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n';
  writeFileSync(session, transcript);
  browser = await launchBrowser();
  const phone = await browser.newPage();
  await phone.setViewport({ width: 411, height: 840, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true });
  await openPairedPage(phone, `${base}/app/#s=${encodeURIComponent(session)}`, token);
  const tap = async id => {
    const selector = `[data-testid="${id}"]`;
    await phone.waitForSelector(selector, { visible: true });
    await atRest(phone);
    await phone.tap(selector);
  };
  await tap('tab-director');
  await phone.waitForSelector('[data-testid=director-empty]');
  await phone.locator('[data-testid=composer-input]').fill('What can I use?');
  await tap('composer-send-btn');
  await phone.waitForFunction(() => document.body.textContent.includes('Checked the models.'));

  // Use three other models on the computer while Director is open.
  for (const modelId of ['alt8', 'alt11', 'alt5']) {
    const response = await fetch(`${base}/api/rpc`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionPath: session, command: 'set_model', params: { provider: 'pulsefixture', modelId } }),
    });
    const result = await response.json();
    assert.ok(result.ok, result.error);
  }
  // Sending keeps the keyboard up. Headless Chromium has no Android Back
  // to dismiss it, so finish editing before reaching for the chat bar.
  await phone.$eval('[data-testid=composer-input]', editor => editor.blur());
  await tap('tab-chats');
  await tap('composer-input');
  await tap('composer-model');
  await phone.waitForSelector('[data-testid=model-quick-roles]', { visible: true });
  await phone.keyboard.press('Escape');
  await phone.waitForSelector('[data-testid=model-picker]', { hidden: true });
  await tap('session-back');
  await tap('switcher-director');
  await tap('director-header-pill');
  const catalogue = req => req.postData()?.includes('"get_available_models"') && !req.postData()?.includes('"cacheOnly"');
  await phone.setRequestInterception(true);
  phone.on('request', request => {
    if (!catalogue(request)) void request.continue();
  });
  const held = phone.waitForRequest(catalogue);
  // Count work done on the tap, not milliseconds on the machine running
  // the test. Even the cached picker built 200 rows before it could open.
  await phone.evaluate(() => {
    const watch = new MutationObserver(() => {
      const rows = document.querySelectorAll('[data-testid=model-item]');
      if (!rows.length) return;
      window.firstPage = rows.length;
      watch.disconnect();
    });
    watch.observe(document.body, { childList: true, subtree: true });
  });
  await tap('director-model-row');
  const target = '[data-testid=model-group-recent] [data-model="pulsefixture/alt11"]';
  await phone.waitForSelector(target, { visible: true });
  await phone.waitForFunction(() => document.querySelectorAll('[data-testid=model-item]').length === 200);
  const first = await phone.evaluate(() => window.firstPage);
  console.log(`Choices built on the tap: ${first}, before the catalogue refresh: 200`);
  await atRest(phone);
  const place = () => phone.$eval('[data-model="pulsefixture/alt11"]', row => new Promise(resolve => {
    const watch = new IntersectionObserver(([frame]) => {
      watch.disconnect();
      const { x, y, width, height } = frame.boundingClientRect;
      resolve({ x: x + width / 2, y: y + height / 2, visible: frame.isIntersecting });
    });
    watch.observe(row);
  }));
  const before = await place();
  assert.ok(before.visible);
  const finger = await phone.touchscreen.touchStart(before.x, before.y);
  await (await held).continue();
  await phone.waitForSelector('[data-testid=model-quick-roles]', { visible: true });
  await atRest(phone);
  // Lift even if the row is gone: Chromium can send the click to a
  // different model that has taken its place.
  const after = await phone.$(target) ? await place() : null;
  const picked = phone.waitForRequest(request => request.postData()?.includes('"set_model"'));
  await finger.end();
  const chosen = JSON.parse((await picked).postData()).params.modelId;
  console.log(`Touch alt11 at ${Math.round(before.y)} px, now ${after ? `at ${Math.round(after.y)} px` : 'absent'}, selected ${chosen}`);
  assert.equal(chosen, 'alt11', 'a tap selects the model under the finger at touch down');
  assert.ok(after?.visible && Math.abs(before.y - after.y) <= 1, 'Recent stays put while Director loads');
  await phone.waitForSelector('[data-model="pulsefixture/alt11"][data-current]');
  assert.ok(first > 0 && first <= 20, "show a screen of choices before building the rest");
  await phone.close();
} finally {
  await browser?.close();
  provider.close();
}
