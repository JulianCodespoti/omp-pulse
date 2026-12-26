#!/usr/bin/env node
// A template reaches the chat in different words before the POST or a
// receipt comes back. Finishing the turn must not turn it into a new prompt.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { launchBrowser } from "../lib/env.mjs";
import { chatOn } from "../lib/second-daemon.mjs";
import { atRest } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: scratch, OMP_PULSE_TEST_SESSIONS: sessions, PI_CODING_AGENT_DIR: agent } = process.env;
assert(token && scratch && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && new URL(base).port !== "7682"
  && agent === join(scratch, "agent") && sessions === join(scratch, "data", "omp", "sessions"), "run through e2e/run.sh with the scripted model");
await mkdir(join(agent, "prompts"), { recursive: true });
await writeFile(join(agent, "prompts", "lens.md"), "---\ndescription: Name the lens\n---\nReply with exactly: lens$1\n");
const path = chatOn({ sessions, scratch }, "Two lenses", 2);
const browser = await launchBrowser(), posts = [];
const rows = '.chat-scroll [data-testid="chat-message"]', input = '[data-testid="composer-input"]';
const send = async (page, text) => {
  await page.click(input);
  await page.keyboard.sendCharacter(text);
  const button = await page.waitForSelector('[data-testid="composer-send-btn"]:enabled');
  await button.evaluate(el => el.click());
  await page.waitForFunction(sel => document.querySelector(sel)?.value === "", {}, input);
};
const read = async (page, n) => {
  await page.bringToFront();
  await page.waitForFunction((sel, count) => document.querySelectorAll(`${sel}[data-entry-id]`).length >= count, {}, rows, n);
  await atRest(page);
  return page.$$eval(rows, els => els.map(el => ({ id: el.dataset.entryId, text: el.innerText.trim() })));
};
async function open() {
  const context = await browser.createBrowserContext(), page = await context.newPage();
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  page.on("request", req => {
    if (req.method() === "POST" && new URL(req.url()).pathname === "/api/prompt") posts.push(JSON.parse(req.postData()).commandId);
  });
  await openPairedPage(page, `${base}/app/#s=${encodeURIComponent(path)}`, token, { waitUntil: "domcontentloaded" });
  await read(page, 2);
  return page;
}
try {
  const other = await open(), phone = await open();
  // On a warm agent a whole answer can arrive within the second the phone
  // allows for drift between the two clocks. The replay tests the boundary.
  await send(phone, "Reply with exactly: ready");
  await read(phone, 4);
  await phone.evaluate(() => {
    const request = window.fetch, gate = Promise.withResolvers();
    window.release = gate.resolve;
    window.fetch = async (input, init) => {
      const url = new URL(input.url ?? input, location.href);
      const response = await request(input, init);
      if (url.pathname === "/api/prompt" || url.pathname.startsWith("/api/receipts/")) await gate.promise;
      return response;
    };
  });
  await send(phone, "/lens Jasper");
  const answered = await read(phone, 6);
  assert.deepEqual(answered.slice(4, 6).map(r => r.text), ["Reply with exactly: lensJasper", "lensJasper"]);
  await send(phone, "/lens Cleo");
  await phone.waitForFunction(sel => [...document.querySelectorAll(sel)].some(el => el.innerText.includes("/lens Cleo")), {}, `${rows}, [data-testid="queued-message"]`);
  const second = await read(phone, 6);
  const status = `[data-testid="queued-message"][data-command-id="${posts[1]}"]`;
  const retained = await phone.$$eval(status, els => els.filter(el => el.innerText.includes("/lens Jasper")).length);
  const peer = await read(other, 6);
  await phone.bringToFront();
  await phone.evaluate(() => window.release());
  await phone.waitForSelector(status, { hidden: true });
  const settled = await read(phone, 8);
  assert.deepEqual(settled, await read(other, 8));
  assert.equal(settled.length, 8);
  assert.equal(posts.length, 3);
  const extras = which => which.filter(r => r.text.includes("/lens Jasper")).length;
  const result = { afterAnswer: extras(answered), afterNextSend: extras(second), retained, finalRows: settled.length };
  console.log(result);
  assert.deepEqual(result, { afterAnswer: 0, afterNextSend: 0, retained: 1, finalRows: 8 });
  assert.deepEqual(answered, peer);
} finally {
  await browser.close();
}
