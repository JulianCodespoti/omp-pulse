// What the verify-edge-feel suites share: a long chat, and a phone with the list of chats on screen.
import { mkdirSync, writeFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { openPairedPage } from './browser-pairing.mjs';
import { showSessionsList } from './chat-nav.mjs';
import { launchBrowser, startWebApp } from './env.mjs';

const { OMP_PULSE_TEST_BASE: BASE, OMP_PULSE_TEST_TOKEN: TOKEN, OMP_PULSE_TEST_SESSIONS: SESSIONS, OMP_PULSE_TEST_TMP: TMP } = process.env;
if (!BASE || !TOKEN || !SESSIONS || !TMP) {
  console.error('run through e2e/with-test-daemon.sh'); process.exit(2);
}
if (new URL(BASE).port === '7682') { console.error('refusing the live daemon'); process.exit(2); }

let failures = 0;
export const check = (name, ok, detail) => { failures += Number(!ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${detail}`); };
export const failed = () => failures;

const paragraph = 'The retry budget is read once per request and then decremented on every attempt, so a request that fails three times stops instead of looping. ';
// Same 150-turn shape as the audit: tall markdown answers expose reveal travel.
function buildSession() {
  const cwd = join(TMP, 'edge-feel-cwd');
  mkdirSync(cwd, { recursive: true });
  const id = '019ff500-0000-7000-0000-00000000a001';
  const title = 'Edge feel fixture';
  const entries = [{ type: 'title', title }, { type: 'session', id, cwd, title }];
  let k = 0;
  const stamp = () => new Date(Date.now() - 5 * 3600000 + k * 1000).toISOString();
  for (let t = 1; t <= 150; t++) {
    entries.push({ id: `e${k++}`, type: 'message', timestamp: stamp(), message: { role: 'user', content: [{ type: 'text', text: `AUDIT TURN ${String(t).padStart(3, '0')}: what happens on attempt ${t}?` }] } });
    entries.push({ id: `e${k++}`, type: 'message', timestamp: stamp(), message: { role: 'assistant', content: [{ type: 'text', text: `Answer ${t}.\n\n${paragraph.repeat(2)}\n\n${paragraph.repeat(2)}\n\n- first point about attempt ${t}\n- second point\n- third point` }] } });
  }
  const dir = join(SESSIONS, '-tmp-edge-feel');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `2026-10-01T12-00-00-000Z_${id}.jsonl`);
  writeFileSync(file, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
  const when = new Date(Date.now() - 60000); utimesSync(file, when, when);
  return title;
}

/** Runs `suite` with a phone that lists the chat, and `openChat` to tap it. What it throws is a failed check. */
export async function onPhone(suite) {
  const title = buildSession();
  const webApp = await startWebApp({ base: BASE });
  let browser;
  try {
    browser = await launchBrowser();
    const page = await browser.newPage();
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
    const cdp = await page.createCDPSession();
    await suite({
      page, cdp,
      async showList() {
        await openPairedPage(page, webApp.url, TOKEN, { waitUntil: 'domcontentloaded' });
        await showSessionsList(page);
        await page.waitForSelector('[data-testid="session-row"]');
      },
      openChat: () => page.evaluate(title => {
        const row = [...document.querySelectorAll('[data-testid="session-row"]')].find(row => row.textContent.includes(title));
        if (!row) throw new Error('fixture row missing'); row.click();
      }, title),
    });
  } catch (error) {
    check('suite completes', false, error.stack || String(error));
  } finally {
    if (browser) await browser.close();
    webApp.stop();
  }
}
