// The parent suite owns the real, interactive omp TUI on a private relay.
// Reopen the first question, submit both and check the values in the desktop
// extension's callback. A daemon acknowledgement alone is not a receipt.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, relative, isAbsolute } from 'node:path';
import { chromium, loadPuppeteer } from './env.mjs';
import { openPairedPage } from './browser-pairing.mjs';

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: tmp, OMP_PULSE_TEST_SESSIONS: sessions } = process.env;
const session = process.argv[2];
assert(tmp && token && sessions && session && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && new URL(base).port !== '7682');
const fixture = relative(sessions, session);
assert(fixture && !fixture.startsWith('..') && !isAbsolute(fixture));
const puppeteer = await loadPuppeteer();
const browser = await puppeteer.launch({ headless: true, executablePath: chromium(), args: ['--no-sandbox', '--disable-dev-shm-usage'] });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await openPairedPage(page, `${base}/app/#s=${encodeURIComponent(session)}`, token);
  await page.waitForSelector('[data-testid="composer-input"]', { visible: true });
  // Earlier hosts mirror a prompt only to writers that have already joined.
  // A paired web page is not evidence that native host discovery has finished.
  let writableMirror = false;
  for (let i = 0; i < 200 && !writableMirror; i++) {
    const res = await fetch(base + '/api/open', {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionPath: session }),
    });
    assert(res.ok, 'could not inspect the test session');
    const { state, sessionState } = await res.json();
    writableMirror = state?.collabAttached && sessionState?.owner?.kind === 'bridge';
    if (!writableMirror) await new Promise(resolve => setTimeout(resolve, 200));
  }
  assert(writableMirror, 'desktop bridge and its writable dialog mirror never became ready');
  console.log('desktop-dialog-ready');
  const dialog = '[data-testid="collab-dialog"]';
  const question = async text => {
    await page.waitForFunction((selector, title) => document.querySelector(selector)?.innerText.includes(title), { timeout: 45_000 }, dialog, text);
    console.log(`Phone displays: ${text}`);
  };
  await question('Name the desktop build');
  page.once('dialog', d => void d.accept());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await question('Name the desktop build');
  await page.type(`${dialog} textarea`, 'Orchid');
  await page.click(`${dialog} button[aria-label="Send answer"]`);
  await question('Name the desktop release');
  await page.locator('::-p-aria([name="Juniper"][role="button"])').click();
  await page.waitForSelector(dialog, { hidden: true });
  // The host can announce closure just before the callback writes its file.
  let receipt;
  for (let i = 0; i < 100; i++) {
    try { receipt = await readFile(join(tmp, 'desktop-dialog-answers.json'), 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (receipt) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.deepEqual(JSON.parse(receipt ?? 'null'), ['Orchid', 'Juniper'], 'both distinct answers reached the desktop callbacks');
  console.log('Both questions reached the phone and both answers returned to the desktop owner.');
} finally {
  await browser.close();
}
