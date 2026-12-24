#!/usr/bin/env node
// Regression proof for the transcript's one scroll owner (transcript-viewport.tsx).
//
// Measured before it existed, on a 150-turn chat in headless Chromium:
//   - opening painted 5,546 px above the newest message and travelled there
//     for 730-790 ms (the reader watched the whole chat scroll past);
//   - a reader who scrolled up while history paged in was pulled back 236-964 px
//     (the follow lock re-armed within 70 px of the end on any downward movement).
// This suite asserts the opposite: a chat opens AT the newest message, and a reader
// who left the end stays where they left it. No model calls.

import { mkdirSync, writeFileSync, utimesSync } from "fs";

import { openPairedPage } from "../lib/browser-pairing.mjs";
import { showSessionsList } from "../lib/chat-nav.mjs";
import { launchBrowser, startWebApp } from "../lib/env.mjs";
import { recordPainted, takePainted } from "../lib/painted.mjs";
import { until } from "../lib/wait.mjs";

const BASE = process.env.OMP_PULSE_TEST_BASE;
const TOKEN = process.env.OMP_PULSE_TEST_TOKEN;
const SESSIONS = process.env.OMP_PULSE_TEST_SESSIONS;

if (!BASE || !TOKEN || !SESSIONS) {
  console.error("run through e2e/with-test-daemon.sh");
  console.error("  e2e/with-test-daemon.sh node e2e/browser/verify-open-scroll.mjs");
  process.exit(2);
}
if (BASE.includes("7682")) {
  console.error("refusing to run against live daemon on 7682 — use e2e/with-test-daemon.sh");
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const DIR = "-tmp-verify-open-scroll";
const CWD = "/tmp/verify-open-scroll";
const TITLE = "Open Scroll Long";
const SID = "019ff500-0000-7000-0000-0000000000a1";
const TURNS = 150;
/** Entries in the first page of a chat (history-opening.ts, FIRST_HISTORY_PAGE). */
const FIRST_PAGE = 20;
const PARAGRAPH =
  "The retry budget is read once per request and then decremented on every attempt, so a request that fails three times stops instead of looping. ";

mkdirSync(CWD, { recursive: true });
mkdirSync(`${SESSIONS}/${DIR}`, { recursive: true });
const start = Date.now() - 2 * 60 * 60 * 1000;
const entries = [
  { type: "session", id: SID, cwd: CWD, title: TITLE },
];
for (let i = 1; i <= TURNS; i++) {
  const t = String(i).padStart(3, "0");
  entries.push({
    id: `${SID}-u-${t}`, type: "message", timestamp: new Date(start + i * 2000).toISOString(),
    message: { id: `${SID}-mu-${t}`, role: "user", content: [{ type: "text", text: `${TITLE} question ${t}` }] },
  });
  entries.push({
    id: `${SID}-a-${t}`, type: "message", timestamp: new Date(start + i * 2000 + 1000).toISOString(),
    message: { id: `${SID}-ma-${t}`, role: "assistant", content: [{ type: "text", text: `${TITLE} answer ${t}. ${PARAGRAPH.repeat(2)}` }] },
  });
}
const FILE = `${SESSIONS}/${DIR}/2026-08-20T12-10-00-000Z_${SID}.jsonl`;
writeFileSync(
  FILE,
  entries.map((e) => JSON.stringify(e)).join("\n") + "\n",
);
const when = new Date(Date.now() - 2 * 60 * 1000);
utimesSync(`${SESSIONS}/${DIR}`, when, when);

const webApp = await startWebApp({ base: BASE });
try {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  await openPairedPage(page, webApp.url, TOKEN, { waitUntil: "domcontentloaded" });
  await showSessionsList(page);
  await page.waitForSelector("[data-testid='session-row']", { timeout: 20000 });

  // As slow as a phone. What lands while a chat opens then lands in the middle of something.
  await page.emulateCPUThrottling(4);
  await recordPainted(page);
  const clicked = await page.evaluate((title) => {
    const row = [...document.querySelectorAll("[data-testid='session-row']")].find((r) => (r.textContent || "").includes(title));
    if (!(row instanceof HTMLElement)) return false;
    row.click();
    return true;
  }, TITLE);
  check("the long fixture is listed", clicked);
  await page.waitForFunction(() => window.__painted.length > 0, { timeout: 20000 });
  // The fixture is in an older format, which omp writes afresh when it starts, as for a tap on the message box. Every row of the
  // first page is thrown away then, and a longer page takes their place: the most that can happen to a chat that has only just opened.
  await fetch(`${BASE}/api/prewarm`, {
    method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify({ sessionPath: FILE }),
  });
  await until("the chat again, from the file as omp has written it", () =>
    page.evaluate((first) => document.querySelectorAll(".chat-scroll [data-entry-id]").length > first, FIRST_PAGE), { timeout: 30_000 });
  // An opening is over after 1.2 s: only then is the page above read without a gesture (LoadEarlier's SETTLE_MS), and the
  // curtain lifts after 0.8 s at the latest (OpenReveal's REVEAL_MAX_MS).
  await sleep(1700);
  const opening = (await takePainted(page)).map((frame) => frame.distance);
  const furthest = Math.max(...opening.map(Math.abs));
  check("rows were painted", opening.length > 0, `${opening.length} frames`);
  check(
    "a chat opens at the newest message, without travelling to it",
    opening.length > 0 && furthest <= 16,
    `furthest ${furthest} px; trail ${opening.filter((px, i) => i === 0 || px !== opening[i - 1]).slice(0, 14).join(" > ")}`,
  );

  // A reader who leaves the end stays where they left it while history pages in.
  await page.evaluate(() => {
    const el = document.querySelector(".chat-scroll");
    el?.scrollTo({ top: el.scrollTop - 1500 });
  });
  const left = await page.waitForFunction(() => window.__painted.findLast((frame) => frame.distance >= 1000)?.distance, { timeout: 5000 })
    .then((found) => found.jsonValue(), () => null);
  check("the reader could leave the end", left !== null, `${left} px from the newest message`);
  await takePainted(page);
  // Until the viewport no longer takes the view for one that still coasts (COAST_MS, 1.5 s).
  await sleep(2000);
  const lowest = Math.min(...(await takePainted(page)).map((frame) => frame.distance));
  check(
    "the reader is not pulled back towards the newest message",
    left !== null && lowest >= left - 24,
    `left at ${left} px, closest afterwards ${lowest} px`,
  );

  check("no page errors", pageErrors.length === 0, pageErrors.join(" | ").slice(0, 200));
  await browser.close();
} finally {
  webApp.stop();
}

if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("all checks passed");
