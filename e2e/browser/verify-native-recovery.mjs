#!/usr/bin/env node
// The Android shell asks about old drafts even on a clean install. Let the
// empty answer cross a paint, then exercise a genuinely slow recovery too.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { showSessionsList } from "../lib/chat-nav.mjs";
import { launchBrowser, startWebApp } from "../lib/env.mjs";
import { currentFormat } from "../lib/session-file.mjs";
import { atRest } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: tmp, OMP_PULSE_TEST_SESSIONS: sessions } = process.env;
if (!base || !token || !tmp || sessions !== join(tmp, "data", "omp", "sessions") || new URL(base).port === "7682") {
  throw new Error("Run through e2e/run.sh against a throwaway daemon");
}
const cwd = join(sessions, "shop");
mkdirSync(cwd, { recursive: true });
for (const [i, title] of ["Current chat", "Previous app"].entries()) {
  const id = `019ff500-0000-7000-0000-00000000001${i}`;
  const timestamp = new Date(Date.now() - (i + 1) * 60_000).toISOString();
  const entries = currentFormat([
    { type: "session", id, cwd, timestamp, title },
    { type: "message", id: "a0000001", timestamp, message: { role: "user", content: title } },
  ]);
  writeFileSync(join(cwd, `2026-09-01T00-00-00-000Z_${id}.jsonl`), entries.map(row => JSON.stringify(row)).join("\n") + "\n");
}
const app = await startWebApp({ base });
const browser = await launchBrowser();
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 411, height: 840, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true });
  await page.evaluateOnNewDocument(() => {
    window.reads = window.acks = 0;
    window.Capacitor = { Plugins: { OmpNativeUpgrade: {
      async readSession({ sessionPath }) {
        window.reads++;
        if (sessionPath.endsWith("10.jsonl")) {
          const main = document.querySelector('[data-screen="chat"] main');
          const status = main.querySelector('p[role="status"]');
          window.first = await new Promise(resolve => {
            const observer = new IntersectionObserver(([screen, message]) => {
              observer.disconnect();
              resolve({
                chatFrame: screen.isIntersecting && main.getAttribute("aria-label") === "Loading chat",
                recoveryPx: Math.round(message?.intersectionRect.height ?? 0),
              });
            });
            observer.observe(main);
            if (status) observer.observe(status);
          });
          return {};
        }
        if (window.reads === 2) return new Promise((_, reject) => { window.fail = () => reject(new Error("unavailable")); });
        return { text: "Unsent draft", commands: [], recording: "AQID" };
      },
      async acknowledgeSession() { window.acks++; },
    } } };
  });
  await openPairedPage(page, app.url, token, { waitUntil: "domcontentloaded" });
  const select = async title => {
    await showSessionsList(page);
    await atRest(page);
    const row = await page.waitForFunction(name => Array.from(document.querySelectorAll(
      '[data-testid="session-switcher"][data-open] [data-testid="session-row"]',
    )).find(el => el.textContent.includes(name)), {}, title);
    await row.asElement().tap();
  };
  const input = '[data-testid="composer-input"]';
  await select("Current chat");
  await page.waitForSelector(input, { visible: true });
  const first = await page.evaluate(() => window.first);
  console.log("First paint before the empty answer:", first);
  await select("Previous app");
  await page.waitForFunction(() => window.fail && document.querySelector('main p[role="status"]')?.textContent.includes("Bringing over"));
  assert.equal(await page.$(input) === null, true, "the editor must not race the import");
  await page.evaluate(() => window.fail());
  await page.waitForSelector('main [role="alert"] button', { visible: true });
  await page.tap('main [role="alert"] button');
  await page.waitForSelector('[aria-label="Save recording"]', { visible: true });
  assert.equal(await page.$eval(input, el => el.value), "Unsent draft");
  assert.equal(await page.evaluate(() => window.acks), 1);
  await select("Current chat");
  await page.waitForFunction(() => document.querySelector(".chat-scroll")?.textContent.includes("Current chat"));
  assert.equal(await page.evaluate(() => window.reads), 3, "no second read of the settled chat");
  console.log("Slow read, Retry, draft, recording and return verified");
  assert.deepEqual(first, { chatFrame: true, recoveryPx: 0 }, "no flash of an import for an empty check");
} finally {
  await browser.close();
  app.stop();
}
