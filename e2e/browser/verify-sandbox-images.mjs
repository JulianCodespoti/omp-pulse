#!/usr/bin/env node
// Match pixels from Chromium's compositor, not an <img> that may be transparent,
// off screen, or covered by a tile. Never use real sessions or /mnt/data.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { openPairedPage } from '../lib/browser-pairing.mjs';
import { chromium, loadPuppeteer } from '../lib/env.mjs';
import { gradientPng } from '../../scripts/ui/states/fixtures.mjs';

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_SESSIONS: sessions,
  OMP_PULSE_TEST_TMP: scratch, OMP_PULSE_SANDBOX_IMAGE_ROOT: mount } = process.env;
assert(token && sessions && scratch && mount === join(scratch, 'sandbox-images') && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && !base.endsWith(':7682'), 'run through e2e/with-test-daemon.sh');
const preview = process.env.OMP_PULSE_E2E_PREVIEW_PNG ? readFileSync(process.env.OMP_PULSE_E2E_PREVIEW_PNG).toString('base64') : gradientPng(210, 320);
const mockups = [
  ['Revised phone mockup', 'overview-phone-first-screen.png', preview],
  ['Full scrolling phone mockup', 'overview-phone-full.png', gradientPng(210, 690)],
  ['Desktop mockup', 'overview-desktop.png', gradientPng(480, 270)],
];
const folder = join(mount, 'overview-rooms');
mkdirSync(folder, { recursive: true });
const links = mockups.map(([label, name, png]) => {
  writeFileSync(join(folder, name), Buffer.from(png, 'base64'));
  return `[${label}](sandbox:/mnt/data/overview-rooms/${name})`;
});
const session = join(sessions, 'design', '2026-12-08T12-00-00-000Z_019ff500-0000-7000-0000-000000000732.jsonl');
mkdirSync(dirname(session), { recursive: true });
const timestamp = new Date().toISOString();
writeFileSync(session, [
  { type: 'session', id: '019ff500-0000-7000-0000-000000000732', cwd: scratch, title: 'Home Assistant overview' },
  { type: 'message', id: 'question', timestamp, message: { role: 'user', content: 'Show the revised phone mockup.' } },
  { type: 'message', id: 'answer', parentId: 'question', timestamp, message: { role: 'assistant', content: [{ type: 'text', text: `Here is the revised overview.\n\n!${links[0]}\n\n${links[1]} · ${links[2]}` }] } },
].map(row => JSON.stringify(row)).join('\n') + '\n');

const browser = await (await loadPuppeteer()).launch({ executablePath: chromium(), headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, isMobile: true, deviceScaleFactor: 1 });
  await openPairedPage(page, `${base}/app/#s=${encodeURIComponent(session)}`, token);
  const inline = 'img[alt="Revised phone mockup"]';
  const handle = await page.waitForSelector(inline, { visible: true });
  await handle.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await page.waitForFunction(sel => {
    const el = document.querySelector(sel);
    if (!el?.naturalWidth || getComputedStyle(el).opacity !== '1') return false;
    const r = el.getBoundingClientRect();
    return r.width > 90 && r.height > 120 && document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === el && !el.getAnimations().length;
  }, {}, inline);
  const rect = await handle.boundingBox();
  const screenshot = await page.screenshot({ encoding: 'base64' });
  if (process.env.OMP_PULSE_E2E_PREVIEW_SHOT) writeFileSync(process.env.OMP_PULSE_E2E_PREVIEW_SHOT, screenshot, 'base64');
  // Compare a downsampled central patch (ignore the rounded border and text
  // antialiasing). A missing, zero-opacity or covered image must fail.
  const difference = await page.evaluate(async (shot, expected, r) => {
    async function sample(data, crop) {
      const img = new Image();
      img.src = `data:image/png;base64,${data}`;
      await img.decode();
      const { x, y, width, height } = crop ?? { x: 0, y: 0, width: img.width, height: img.height };
      const ctx = new OffscreenCanvas(20, 24).getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, x + width * .15, y + height * .25, width * .7, height * .5, 0, 0, 20, 24);
      return ctx.getImageData(0, 0, 20, 24).data;
    }
    const [actual, source] = await Promise.all([sample(shot, r), sample(expected)]);
    let error = 0;
    for (let i = 0; i < actual.length; ++i) if ((i & 3) !== 3) error += Math.abs(actual[i] - source[i]);
    return error / (20 * 24 * 3);
  }, screenshot, preview, rect);
  assert(difference < 10, `visible preview differs from source: mean RGB error ${difference.toFixed(2)}/255`);
  console.log(`Inline preview painted: ${Math.round(rect.width)}×${Math.round(rect.height)}, mean RGB error ${difference.toFixed(2)}/255.`);
  for (const [label, , png] of mockups.slice(1)) {
    await page.locator(`::-p-text(${label})`).click();
    const bytes = Buffer.from(png, 'base64');
    await page.waitForFunction((w, h) => {
      const img = document.querySelector('[data-testid="image-viewer-stage"] img');
      return img?.naturalWidth === w && img.naturalHeight === h;
    }, {}, bytes.readUInt32BE(16), bytes.readUInt32BE(20));
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-testid="image-viewer-stage"]', { hidden: true });
  }
} finally {
  await browser.close();
}
