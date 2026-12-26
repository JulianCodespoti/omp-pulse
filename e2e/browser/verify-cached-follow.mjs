#!/usr/bin/env node
// The saved page leaves a background job marker behind as the whole
// conversation around it changes. Chromium can scroll with that marker
// before the viewport has heard from a resize observer. Nobody swiped.
import assert from "node:assert/strict";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { chooseInChatMenu, showSessionsList } from "../lib/chat-nav.mjs";
import { launchBrowser, startWebApp } from "../lib/env.mjs";
import { recordPainted, takePainted } from "../lib/painted.mjs";
import { currentFormat } from "../lib/session-file.mjs";
import { atRest, until } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: tmp, OMP_PULSE_TEST_SESSIONS: sessions } = process.env;
if (!base || !token || !tmp || sessions !== join(tmp, "data", "omp", "sessions") || new URL(base).port === "7682") {
  throw new Error("Run through e2e/run.sh against a throwaway daemon");
}
const id = "019ff400-0000-7000-0000-000000000af9", cwd = join(sessions, "-cached-follow"), title = "Follow the receipts";
mkdirSync(cwd, { recursive: true });
const file = join(cwd, `2026-09-01T00-00-00-000Z_${id}.jsonl`);
const start = Date.now() - 3_600_000;
const entries = [{ type: "session", cwd, id, title, timestamp: new Date(start).toISOString() }];
const add = (fields) => {
  const id = entries.length.toString(16).padStart(8, "0");
  entries.push({ ...fields, id, timestamp: new Date(start + entries.length * 1000).toISOString() });
  return `[data-entry-id="${id}"]`;
};
const say = (role, text) => add({ type: "message", message: { role, content: [{ type: "text", text }] } });
const save = () => writeFileSync(file, currentFormat(entries).map((e) => JSON.stringify(e)).join("\n") + "\n");
function tools(n) {
  for (let i = 0; i < n; i++) {
    add({ type: "custom", customType: "todo" });
    const id = `receipt-${entries.length}`;
    add({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command: `echo ${i}` } }] } });
    add({ type: "message", message: { role: "toolResult", toolCallId: id, toolName: "bash", isError: false, content: [{ type: "text", text: `ok ${i}` }] } });
  }
}
for (let i = 0; i < 3; i++) {
  say("user", `Do batch ${i + 1} next`);
  tools(15);
  add({ type: "custom_message", customType: "async-result", display: true, content: "ok",
    details: { jobs: [{ jobId: String(i), label: "receipts" }] } });
  say("assistant", "Those receipts match the report. ".repeat(i === 2 ? 2 : 7));
}
say("user", "Check the last nine receipts.");
tools(4);
const copy = say("assistant", "I will check those against the count.");
save();
const from = statSync(file).size;
const app = await startWebApp({ base });
const browser = await launchBrowser();
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 411, height: 840, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true });
  await openPairedPage(page, app.url, token, { waitUntil: "domcontentloaded" });
  const open = async () => {
    await showSessionsList(page);
    const row = await page.waitForSelector('[data-testid="session-switcher"][data-open] [data-testid="session-row"]');
    await atRest(page);
    await row.tap();
  };
  await open();
  await page.waitForSelector(`.chat-scroll:not(.opacity-0) ${copy}`);
  await atRest(page);
  // Read back through the steps, then return to the end before leaving.
  await page.mouse.move(182, 424);
  await page.mouse.wheel({ deltaY: -1500 });
  await page.waitForSelector('[data-entry-id="00000001"]');
  await atRest(page);
  await page.mouse.wheel({ deltaY: 1500 });
  await until("back at the end", () => page.$eval(".chat-scroll", (el) => el.scrollHeight - el.clientHeight - el.scrollTop < 2));
  await atRest(page);
  await chooseInChatMenu(page, "session-new-chat");
  await page.waitForSelector('[data-screen="home"]:not([inert]) [data-testid="new-session-input"]');
  await page.waitForSelector(".chat-scroll", { hidden: true });

  // Too far ahead to fill the gap in one read. End with an answer tall
  // enough to see whether Pulse still follows without needing another page.
  for (let i = 0; i < 110; i++) {
    say("user", `Check receipt ${i}.`);
    say("assistant", "The total matches.");
  }
  say("user", "And the last six?");
  tools(6);
  const last = say("assistant", "All six match the report and the figures listed. ".repeat(55));
  save();
  let gap;
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    const url = new URL(req.url());
    if (!gap && url.pathname === "/api/history" && Number(url.searchParams.get("after")) === from) gap = req;
    else void req.continue();
  });
  await recordPainted(page);
  await open();
  await page.waitForSelector(`.chat-scroll:not(.opacity-0) ${copy}`);
  await atRest(page);
  const saved = await page.$eval(".chat-scroll", (el) => ({
    top: el.scrollTop, marker: Boolean(el.querySelector('[data-kept="under"] [data-testid="transcript-marker"]')),
  }));
  console.log({ saved });
  assert.ok(saved.top > 0 && saved.marker, "the job marker is just under the piece of the saved chat being held");
  await (await until("the read after the saved copy", () => gap)).continue();
  await page.waitForSelector(`.chat-scroll:not(.opacity-0) ${last}`);
  await atRest(page);
  const painted = (await takePainted(page)).at(-1);
  console.log({ belowScreen: painted.distance, down: painted.down });
  assert.ok(painted.shown && Math.abs(painted.distance) <= 1 && !painted.down, "the new reply stays in view without a gesture");

  // A real scroll must still take the reader away from the end. Down appears
  // only past half a screen plus the height of the composer.
  await page.mouse.move(182, 424);
  await page.mouse.wheel({ deltaY: -800 });
  await page.waitForSelector('[data-testid="jump-next"][aria-hidden="false"]');
  await atRest(page);
  const left = (await takePainted(page)).at(-1);
  console.log({ scrolledAway: left.distance });
  assert.ok(left.shown && left.down && left.distance > 500, "a deliberate scroll still leaves the end");
} finally {
  await browser.close();
  app.stop();
}
