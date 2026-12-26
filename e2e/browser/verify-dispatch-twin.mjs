#!/usr/bin/env node
// Kill the first page with the POST still on its side of the link. An
// identical send from the other page arrives, but its receipt isn't ours.
import assert from "node:assert/strict";
import { join } from "node:path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { launchBrowser } from "../lib/env.mjs";
import { chatOn } from "../lib/second-daemon.mjs";
import { atRest } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: scratch, OMP_PULSE_TEST_SESSIONS: sessions, PI_CODING_AGENT_DIR: agent } = process.env;
assert(token && scratch && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && new URL(base).port !== "7682"
  && agent === join(scratch, "agent") && sessions === join(scratch, "data", "omp", "sessions"), "run through e2e/run.sh with the scripted model");
const path = chatOn({ sessions, scratch }, "Two phones", 2);
const url = `${base}/app/#s=${encodeURIComponent(path)}`;
const browser = await launchBrowser();
const text = "Reply with exactly: received";
const row = '.chat-scroll [data-testid="chat-message"][data-entry-id]';
const arrived = [];
async function open(context, { hold = false, missing } = {}) {
  const page = await context.newPage();
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  if (hold) await page.evaluateOnNewDocument(() => {
    const send = window.fetch;
    window.fetch = (input, init) => {
      if (init?.method === "POST" && new URL(input.url ?? input, location.href).pathname === "/api/prompt") {
        window.held = JSON.parse(init.body).commandId;
        return new Promise(() => {});
      }
      return send(input, init);
    };
  });
  page.on("request", req => {
    if (req.method() === "POST" && new URL(req.url()).pathname === "/api/prompt") arrived.push(JSON.parse(req.postData()).commandId);
  });
  const checked = missing && page.waitForResponse(res => new URL(res.url()).pathname === `/api/receipts/${missing}`);
  await openPairedPage(page, url, token, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('.chat-scroll [data-entry-id="a0000002"]');
  if (checked) assert.equal((await checked).status(), 404);
  await atRest(page);
  return page;
}
async function send(page) {
  await page.click('[data-testid="composer-input"]');
  await page.keyboard.sendCharacter(text);
  const send = await page.waitForSelector('[data-testid="composer-send-btn"]:enabled');
  await send.evaluate(el => el.click());
}
const saved = page => page.$$eval(row, rows => rows.map(el => el.dataset.entryId));
try {
  const a = await browser.createBrowserContext(), b = await browser.createBrowserContext();
  const first = await open(a, { hold: true });
  await send(first);
  const missing = await (await first.waitForFunction(() => window.held)).jsonValue();
  await first.close();
  const second = await open(b);
  await send(second);
  await second.waitForFunction(sel => document.querySelectorAll(sel).length === 4, {}, row);
  await atRest(second);
  const expected = await saved(second);
  const back = await open(a, { missing });
  await back.waitForFunction(sel => document.querySelectorAll(sel).length === 4, {}, row);
  await atRest(back);
  assert.deepEqual(await saved(back), expected);
  assert.equal(arrived.length, 1, "do not replay a send with no answer");
  assert.notEqual(arrived[0], missing);
  const own = `[data-testid="queued-message"][data-command-id="${missing}"]`;
  const retained = await back.$$eval(own, els => els.length);
  const copies = await back.$$eval('.chat-scroll [data-testid="chat-message"], [data-testid="queued-message"]',
    (els, words) => els.filter(el => el.innerText.includes(words)).length, text);
  console.log({ posts: arrived.length, savedRows: expected.length, retained, copies });
  assert.equal(retained, 1, "a 404 for this send outweighs a saved row with the same words");
  assert.equal(copies, 1, "don't print the same words twice");
  assert.match(await back.$eval(own, el => el.textContent), /Sending|Trying again/);
  await back.$eval(`${own} summary`, el => el.click());
  await back.waitForFunction((sel, words) => document.querySelector(sel)?.innerText.includes(words), {}, own, text);
  assert.equal(arrived.length, 1);
} finally {
  await browser.close();
}
