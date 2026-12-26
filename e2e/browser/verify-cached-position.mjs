#!/usr/bin/env node
// A chat has run on for more than a page while its saved copy sat on the
// phone. The newest page is shorter on screen than that copy. Reading more
// above it must not take the new reply down the screen with it.
import assert from "node:assert/strict";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { chooseInChatMenu, showSessionsList } from "../lib/chat-nav.mjs";
import { launchBrowser, startWebApp } from "../lib/env.mjs";
import { currentFormat } from "../lib/session-file.mjs";
import { atRest, until } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: tmp, OMP_PULSE_TEST_SESSIONS: sessions } = process.env;
if (!base || !token || !tmp || sessions !== join(tmp, "data", "omp", "sessions") || new URL(base).port === "7682") {
  throw new Error("Run through e2e/run.sh against a throwaway daemon");
}
const id = "019ff400-0000-7000-0000-000000000ac9", cwd = join(sessions, "-cached-position"), title = "A page of tools";
mkdirSync(cwd, { recursive: true });
const file = join(cwd, `2026-09-01T00-00-00-000Z_${id}.jsonl`);
const start = Date.now() - 3_600_000, entries = [{ type: "session", cwd, id, title, timestamp: new Date(start).toISOString() }];
const add = (role, content, fields = {}) => {
  const id = entries.length.toString(16).padStart(8, "0");
  entries.push({ type: "message", timestamp: new Date(start + entries.length * 1000).toISOString(), id,
    message: { role, content: typeof content === "string" ? [{ type: "text", text: content }] : content, ...fields } });
  return `[data-entry-id="${id}"]`;
};
const save = () => writeFileSync(file, currentFormat(entries).map((e) => JSON.stringify(e)).join("\n") + "\n");
function turns(n) {
  for (let i = 0; i < n; i++) {
    add("user", `Check the count at step ${entries.length}.`);
    add("assistant", "The number matches the total on the receipt. ".repeat(4));
  }
}
turns(27);
const copy = add("user", "Check the last nine receipts.");
save();
const from = statSync(file).size;
const app = await startWebApp({ base });
const browser = await launchBrowser();
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 411, height: 840, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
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
  await chooseInChatMenu(page, "session-new-chat");
  await page.waitForSelector('[data-screen="home"]:not([inert]) [data-testid="new-session-input"]');
  await page.waitForSelector(".chat-scroll", { hidden: true });
  add("assistant", "Checked.");
  turns(110);
  const older = add("user", "What about the other receipts?");
  add("assistant", "The earlier receipts match too.");
  // Exactly the last page: one question, nine tools and a short reply.
  add("user", "And the next nine?");
  for (let i = 1; i <= 9; i++) {
    const id = `receipt-${i}`;
    add("assistant", [{ type: "toolCall", id, name: "bash", arguments: { command: `echo ${i}` } }]);
    add("toolResult", `ok ${i}`, { toolCallId: id, toolName: "bash", isError: false });
  }
  const last = add("assistant", "All nine match.");
  save();
  // Hold only the response that replaces the copy and the one above the
  // newest page, long enough for each to be painted on its own.
  let gap, preceding;
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    const url = new URL(req.url());
    if (url.pathname === "/api/history") {
      if (!gap && Number(url.searchParams.get("after")) === from) {
        gap = req;
        return;
      }
      if (!preceding && Number(url.searchParams.get("before")) > from) {
        preceding = req;
        return;
      }
    }
    void req.continue();
  });
  await open();
  await page.waitForSelector(`.chat-scroll:not(.opacity-0) ${copy}`);
  await atRest(page);
  const painted = () => page.$eval(last, (node) => new Promise((resolve) => {
    const observer = new IntersectionObserver(([frame]) => {
      observer.disconnect();
      resolve({ top: Math.round(frame.boundingClientRect.top), visible: frame.intersectionRect.height > 0 });
    });
    observer.observe(node);
  }));
  await (await until("the read after the cached copy", () => gap)).continue();
  await page.waitForSelector(`.chat-scroll:not(.opacity-0) ${last}`);
  await atRest(page);
  const before = await painted();
  await (await until("the page before the newest reply", () => preceding)).continue();
  await page.waitForSelector(older);
  await atRest(page);
  const after = await painted();
  const moved = after.top - before.top;
  console.log({ before, after, moved });
  assert.ok(before.visible && after.visible && Math.abs(moved) <= 1, "earlier history does not move the newest reply");
} finally {
  await browser.close();
  app.stop();
}
