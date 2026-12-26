#!/usr/bin/env node
// Wi-Fi got as far as the HTTP headers. Mobile data works, but its
// opening bundle does not go back to the last message this phone saw.
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { launchBrowser } from "../lib/env.mjs";
import { chatOn } from "../lib/second-daemon.mjs";
import { atRest } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: scratch, OMP_PULSE_TEST_SESSIONS: sessions } = process.env;
assert(token && scratch && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && new URL(base).port !== "7682"
  && sessions === join(scratch, "data", "omp", "sessions"), "use e2e/run.sh against a throwaway daemon");
const path = chatOn({ sessions, scratch }, "Two links", 2);
const browsers = [], errors = [], saved = ["a0000001", "a0000002"];
const ids = page => page.$$eval(".chat-scroll [data-entry-id]", rows => rows.map(row => row.dataset.entryId));

function changeLinks() {
  let link = 0;
  window.linkTest = { frames: 0, reads: [], change() { link++; window.dispatchEvent(new Event("omp-network-changed")); } };
  window.WebSocket = class extends WebSocket {
    constructor(...args) {
      super(...args);
      const opened = link;
      if (new URL(this.url).pathname === "/ws") this.addEventListener("message", event => {
        if (link === 1 || opened !== link) event.stopImmediatePropagation();
        else if (link === 2) linkTest.frames++;
      });
    }
  };
  const send = window.fetch;
  window.fetch = async (input, init) => {
    const url = new URL(input.url ?? input, location.href);
    if (!link || url.pathname !== "/api/history" || !url.searchParams.has("after")) return send(input, init);
    const read = { link, after: url.searchParams.get("id") };
    linkTest.reads.push(read);
    const response = await send(input, init);
    read.status = response.status;
    if (read.link === 1) {
      const json = response.json.bind(response), { signal } = init;
      response.json = () => new Promise((resolve, reject) => {
        linkTest.release = () => { if (!signal.aborted) resolve(json()); };
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    return response;
  };
}

async function phone(moving = false) {
  // Both pages must stay in the foreground. Showing one must not wake the other.
  const browser = await launchBrowser();
  browsers.push(browser);
  const page = await browser.newPage();
  page.on("pageerror", error => errors.push(error.name));
  await page.setViewport({ width: 393, height: 886, isMobile: true, hasTouch: true });
  if (moving) await page.evaluateOnNewDocument(changeLinks);
  await openPairedPage(page, `${base}/app/#s=${encodeURIComponent(path)}`, token, { waitUntil: "domcontentloaded" });
  return page;
}

function append() {
  const rows = [], start = Date.now() - 60_000;
  let parentId = saved.at(-1);
  function add(record) {
    const id = "b" + String(rows.length + 1).padStart(7, "0");
    rows.push(JSON.stringify({ id, parentId, timestamp: new Date(start + rows.length * 50).toISOString(), ...record }));
    parentId = id;
  }
  // 22 messages, but 66 records. The reconnect bundle can hold only 50.
  for (let n = 1; n <= 22; n++) {
    for (let m = 0; m < 2; m++) add({ type: "custom", customType: "state", data: { n, m } });
    add({ type: "message", message: { role: n % 2 ? "user" : "assistant", content: [{ type: "text", text: `Number ${n}` }] } });
    saved.push(parentId);
  }
  appendFileSync(path, rows.join("\n") + "\n");
}

try {
  const warm = await phone(true);
  await warm.waitForSelector('[data-entry-id="a0000002"]');
  await atRest(warm);
  await warm.evaluate(() => linkTest.change());
  await warm.waitForFunction(() => !!linkTest.release);
  append();
  await warm.evaluate(() => linkTest.change());
  await warm.waitForFunction(() => linkTest.frames > 0);
  const latest = `.chat-scroll [data-entry-id="${saved.at(-1)}"]`;
  const cold = await phone();
  await cold.waitForSelector(latest);
  await cold.waitForSelector('.chat-scroll [data-entry-id="a0000001"]');
  assert.deepEqual(await ids(cold), saved);
  await warm.waitForSelector(latest, { timeout: 5000 }).catch(() => {});
  await atRest(warm);
  const before = await ids(warm), reads = await warm.evaluate(() => linkTest.reads);
  await warm.evaluate(() => linkTest.release());
  await warm.waitForSelector(latest);
  await atRest(warm);
  const after = await ids(warm);
  console.log({ saved: saved.length, before: before.length, after: after.length, reads, errors });
  assert.deepEqual(reads[0], { link: 1, after: "a0000002", status: 200 });
  assert.deepEqual(after, saved);
  assert.deepEqual(before, saved, "do not wait for Wi-Fi to recover on mobile data");
  assert.deepEqual(errors, []);
} finally {
  await Promise.all(browsers.map(browser => browser.close()));
}
