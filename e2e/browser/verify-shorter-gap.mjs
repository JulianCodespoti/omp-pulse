#!/usr/bin/env node
// A phone had the end of a long tool result. It comes back after omp pruned
// the result and wrote more than a forward page. Compare with a second phone
// that never held the old byte offset. No model calls.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { chooseInChatMenu, showSessionsList } from "../lib/chat-nav.mjs";
import { launchBrowser, startWebApp } from "../lib/env.mjs";
import { currentFormat } from "../lib/session-file.mjs";
import { atRest, until } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_SESSIONS: sessions, OMP_PULSE_TEST_TMP: tmp } = process.env;
if (!base || !token || !tmp || sessions !== join(tmp, "data", "omp", "sessions") || !/^http:\/\/127\.0\.0\.1:\d+$/.test(base) || new URL(base).port === "7682") {
  throw new Error("Run through e2e/run.sh against a throwaway daemon");
}
const title = "Shorter file", cwd = join(sessions, "-shorter"), id = "019ff400-0000-7000-0000-000000000ac2";
mkdirSync(cwd, { recursive: true });
const file = join(cwd, `2026-09-01T00-00-00-000Z_${id}.jsonl`);
const start = Date.now() - 300_000;
const text = (text) => [{ type: "text", text }];
function write(count, size) {
  const entries = currentFormat([
    { type: "session", id, cwd, title },
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "long", name: "bash", arguments: { command: "ls" } }] } },
    { type: "message", message: { role: "toolResult", toolCallId: "long", toolName: "bash", content: text("a".repeat(size)) } },
    ...Array.from({ length: count }, (_, i) => ({ type: "message", message: { role: i % 2 ? "assistant" : "user", content: text(`Step number ${i}.`) } })),
  ].map((entry, i) => ({ id: i.toString(16).padStart(8, "0"), timestamp: new Date(start + i * 1000).toISOString(), ...entry })));
  const data = entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
  writeFileSync(file, data);
  return Buffer.byteLength(data);
}

const oldEnd = write(10, 100_000);
const app = await startWebApp({ base });
const browser = await launchBrowser();
async function phone() {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await openPairedPage(page, app.url, token, { waitUntil: "domcontentloaded" });
  return page;
}
async function open(page) {
  await page.bringToFront();
  await showSessionsList(page);
  const row = await page.waitForFunction((title) => [...document.querySelectorAll('[data-testid="session-row"]')].find((el) => el.textContent.includes(title)), {}, title);
  await row.evaluate((el) => el.click());
}
const steps = (page) => page.evaluate(() => [...document.querySelectorAll(".chat-scroll [data-entry-id]")].flatMap((row) => {
  const match = row.textContent.match(/Step number (\d+)\./);
  return match ? [Number(match[1])] : [];
}));
try {
  const warm = await phone();
  await open(warm);
  await until("the first ten messages", async () => (await steps(warm)).at(-1) === 9);
  await chooseInChatMenu(warm, "session-new-chat");
  await warm.waitForSelector('[data-screen="home"]:not([inert]) [data-testid="new-session-menu"]');
  await warm.waitForSelector(".chat-scroll", { hidden: true });
  const newEnd = write(230, 0);
  assert.ok(newEnd < oldEnd);
  const cold = await phone();
  await open(cold);
  await until("a clean open at the new end", async () => (await steps(cold)).at(-1) === 229);
  const expected = (await steps(cold)).slice(-20);
  assert.deepEqual(expected, Array.from({ length: 20 }, (_, i) => i + 210));

  // The successful HTTP read proves both that we reopened with the old offset
  // and that more rows follow the 200 the daemon could give us in one page.
  const read = warm.waitForResponse((res) => {
    const url = new URL(res.url());
    return url.pathname === "/api/history" && url.searchParams.get("after") === String(oldEnd);
  });
  await open(warm);
  const page = await (await read).json();
  assert.equal(page.more, true);
  await atRest(warm);
  await until("the warm phone to catch up", async () => (await steps(warm)).at(-1) === 229, { timeout: 5000 }).catch(() => {});
  const actual = (await steps(warm)).slice(-20);
  console.log({ oldEnd, newEnd, from: page.from, read: page.entries.length, cold: expected.at(-1), warm: actual.at(-1) });
  assert.deepEqual(actual, expected, "the same latest messages in order on both phones");

  // Reverse the race. Hold a real bundle from before the rewrite. The HTTP
  // fallback opens the chat further on. Lose the first verification read.
  await warm.browserContext().close();
  await cold.browserContext().close();
  write(10, 100_000);
  const late = await phone();
  await late.evaluate(() => {
    window.WebSocket = class extends WebSocket {
      constructor(...args) {
        super(...args);
        if (new URL(this.url).pathname !== "/ws") return;
        this.addEventListener("message", event => {
          event.stopImmediatePropagation();
          window.releaseBundle ??= () => this.onmessage(event);
        });
      }
    };
  });
  const ready = Promise.withResolvers();
  const reads = [];
  await late.setRequestInterception(true);
  late.on("request", async req => {
    const url = new URL(req.url());
    if (url.pathname === "/api/history") {
      await ready.promise;
      if (url.searchParams.has("after")) {
        reads.push(req);
        if (reads.length === 1) return req.respond({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "missed a read" }) });
        if (reads.length === 2) return;
      }
    }
    return req.continue();
  });
  await open(late);
  await late.waitForFunction(() => !!window.releaseBundle);
  write(230, 0);
  ready.resolve();
  await until("HTTP to show the shorter file", async () => (await steps(late)).at(-1) === 229);
  await late.evaluate(() => window.releaseBundle());
  await until("a retry after the failed verification", () => reads.length >= 2);
  await atRest(late);
  const waiting = (await steps(late)).at(-1);
  const cursors = reads.slice(0, 2).map(req => Number(new URL(req.url()).searchParams.get("after")));
  await reads[1].continue();
  console.log({ waiting, cursors });
  assert.equal(waiting, 229, "the newest message must stay while a read is retried");
  assert.deepEqual(cursors, [newEnd, newEnd], "retry from the last message we actually reached");
  await atRest(late);
  assert.deepEqual((await steps(late)).slice(-20), expected);
} finally {
  await browser.close();
  app.stop();
}
