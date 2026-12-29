#!/usr/bin/env node
// The first agent dies with a prompt in hand. On another phone someone
// writes the same thing. The first phone must not take that for a receipt.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { at, Daemon, headers, home, stopAll } from "../lib/alerts.mjs";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { launchBrowser } from "../lib/env.mjs";
import { chatOn } from "../lib/second-daemon.mjs";
import { atRest } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: tmp, PI_CODING_AGENT_DIR: agent } = process.env;
assert(token && tmp && agent === join(tmp, "agent"), "run through e2e/run.sh with an isolated agent");
await mkdir(at("sessions"), { recursive: true });
const sessionPath = chatOn({ sessions: at("sessions"), scratch: home }, "Twin sends", 3);
const daemon = new Daemon();
process.env.OMP_BIN = at("agent.mjs");
await writeFile(process.env.OMP_BIN, `#!/usr/bin/env node
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
let file;
for await (const line of createInterface({ input: process.stdin })) {
  const call = JSON.parse(line);
  if (call.type === "switch_session") file = call.sessionPath;
  if (call.type === "prompt") {
    if (!existsSync(file + ".lost")) {
      writeFileSync(file + ".lost", call.id);
      process.exit(42);
    }
    const saved = call.message === "Written before exit";
    appendFileSync(file, JSON.stringify({ type: "message", id: saved ? "saved" : "second", parentId: saved ? "second" : "a0000002",
      timestamp: new Date().toISOString(), message: { role: "user", content: call.message, timestamp: Date.now() }
    }) + "\\n");
    if (saved) process.exit(42);
  }
  console.log(JSON.stringify({ type: "response", id: call.id, success: true,
    data: { sessionFile: file, held: [], unknown: [], isCompacting: false } }));
}
`, { mode: 0o700 });

let browser;
const missing = '[data-testid="send-status"][data-state="uncertain"], [data-testid="queued-message"][data-kind="outbox"]';
const row = '.chat-scroll [data-testid="chat-message"][data-entry-id="second"]';
const posts = [];
async function phone() {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  page.on("request", req => {
    if (new URL(req.url()).pathname === "/api/prompt" && req.method() === "POST") posts.push(JSON.parse(req.postData()).commandId);
  });
  await openPairedPage(page, `${daemon.base}/app/#s=${encodeURIComponent(sessionPath)}`, token, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('.chat-scroll [data-entry-id="a0000002"]');
  await atRest(page);
  return page;
}
async function send(page, text = "Continue") {
  await page.bringToFront();
  await page.click('[data-testid="composer-input"]');
  await page.keyboard.sendCharacter(text);
  const button = await page.waitForSelector('[data-testid="composer-send-btn"]:enabled');
  await button.evaluate(el => el.click());
}
const pending = page => page.$$eval(missing, els => els.filter(el => el.textContent.includes("Not confirmed")).length);
try {
  await daemon.start();
  assert.notEqual(daemon.port, 7682);
  browser = await launchBrowser();
  const first = await phone(), second = await phone();
  await send(first);
  await first.waitForFunction(selector => document.querySelector(selector)?.textContent.includes("Not confirmed"), {}, missing);
  const before = await pending(first);
  assert.equal(await readFile(sessionPath + ".lost", "utf8"), `pulse-prompt:${posts[0]}`);
  await send(second);
  await second.waitForSelector(row);
  await atRest(second);
  assert.equal(await pending(second), 0);
  await first.bringToFront();
  await first.waitForSelector(row);
  await atRest(first);
  const after = await pending(first);
  const receipt = await fetch(`${daemon.base}/api/receipts/${posts[0]}`, { headers }).then(res => res.json());
  const writes = (await readFile(sessionPath, "utf8")).trim().split("\n").filter(line => JSON.parse(line).message?.content === "Continue").length;
  console.log({ posts: posts.length, writes, receipt: receipt.receipt.state, before, after });
  assert.equal(receipt.receipt.state, "uncertain");
  assert.equal(writes, 1);
  assert.equal(before, 1);
  assert.equal(after, 1, "the other phone's message is not my receipt");
  const lost = await first.waitForSelector(`[data-testid="queued-message"][data-command-id="${posts[0]}"]`);
  await lost.evaluate(el => el.querySelector("summary").click());
  assert.match(await lost.evaluate(el => el.innerText), /Continue.*Not confirmed.*Check/s);
  const checked = first.waitForResponse(res => new URL(res.url()).pathname === `/api/receipts/${posts[0]}`);
  await lost.evaluate(el => [...el.querySelectorAll("button")].find(button => button.textContent === "Check").click());
  assert.equal((await (await checked).json()).receipt.state, "uncertain");
  await first.waitForFunction(el => !el.querySelector("button:disabled"), {}, lost);
  assert.equal(await pending(first), 1);
  for (const page of [first, second]) {
    assert.deepEqual(await page.$$eval(row, els => els.map(el => el.textContent.trim())), ["Continue"]);
  }
  assert.equal(posts.length, 2);
  assert.notEqual(posts[0], posts[1]);

  // Now lose the acknowledgement *after* the write. Hold receipt checks at
  // the phone so that even a quick proof on the daemon cannot hide a double.
  const written = "Written before exit", saved = '.chat-scroll [data-entry-id="saved"]';
  const proof = Promise.withResolvers();
  await second.setRequestInterception(true);
  second.on("request", async req => {
    if (new URL(req.url()).pathname.startsWith("/api/receipts/")) await proof.promise;
    if (!req.isInterceptResolutionHandled()) await req.continue().catch(() => {});
  });
  const shown = () => second.$$eval('.chat-scroll [data-testid="chat-message"], [data-testid="queued-message"]',
    (els, text) => els.filter(el => el.innerText.includes(text)).length, written);
  try {
    await send(second, written);
    await second.waitForSelector(saved);
    assert.equal(posts.length, 3);
    const own = `[data-testid="queued-message"][data-command-id="${posts[2]}"]`;
    await second.waitForFunction(selector => document.querySelector(selector)?.innerText.includes("Not confirmed"), {}, own);
    await atRest(second);
    const copies = await shown();
    console.log({ whileChecking: copies, posts: posts.length });
    assert.equal(copies, 1, "a written prompt must not appear twice while checking its receipt");
    const details = await second.waitForSelector(`${own} summary`);
    await details.evaluate(el => el.click());
    await second.waitForFunction((selector, text) => document.querySelector(selector)?.innerText.includes(text), {}, own, written);
    proof.resolve();
    await second.waitForSelector(own, { hidden: true });
    assert.equal(await shown(), 1);
    assert.equal(posts.length, 3);
    await first.bringToFront();
    await first.waitForSelector(saved);
    assert.deepEqual(await first.$$eval(saved, els => els.map(el => el.textContent.trim())), [written]);
  } finally {
    proof.resolve();
  }
} finally {
  await browser?.close();
  stopAll();
}
