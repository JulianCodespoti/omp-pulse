#!/usr/bin/env node
// A browser that died after queueing a follow-up starts with the network
// ready and local storage busy. The chat is open before the outbox is.
import assert from "node:assert/strict";
import { readFileSync, appendFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { launchBrowser } from "../lib/env.mjs";
import { chatOn } from "../lib/second-daemon.mjs";
import { until, atRest } from "../lib/wait.mjs";

if (process.platform !== "linux") {
  console.log("skip: /proc is needed to check the writer before stopping it");
  process.exit(0);
}
const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: scratch,
  OMP_PULSE_TEST_SESSIONS: sessions, PI_CODING_AGENT_DIR: agent, OMP_PULSE_TEST_DAEMON_PID: daemon } = process.env;
assert(scratch && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && new URL(base).port !== "7682" && token
  && sessions === join(scratch, "data", "omp", "sessions") && agent === join(scratch, "agent") && Number(daemon) > 1,
"run through e2e/run.sh with the scripted model");
const sessionPath = chatOn({ sessions, scratch }, "Starting on another network", 2);
const text = "Keep this after a cold start";
const records = () => readFileSync(sessionPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
const input = '[data-testid="composer-input"]', earlier = '[data-testid="queued-earlier-summary"]';
const posts = [], errors = [], browsers = [];
async function api(route, data) {
  const response = await fetch(`${base}/api/${route}`, {
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...data ? { method: "POST", body: JSON.stringify({ sessionPath, ...data }) } : {},
  });
  assert(response.ok, `${route}: ${response.status}`);
  return response.json();
}
const owner = async () => (await api("sessions")).sessions.find(row => row.path === sessionPath)?.sessionState?.owner;
const receipt = id => api(`receipts/${encodeURIComponent(id)}?session=${encodeURIComponent(sessionPath)}`);
async function open(browser, last = "a0000002") {
  const page = await browser.newPage();
  await page.setViewport({ width: 393, height: 880, isMobile: true, hasTouch: true });
  const checks = [];
  page.on("request", req => {
    if (new URL(req.url()).pathname === "/api/prompt" && req.method() === "POST") posts.push(JSON.parse(req.postData()).commandId);
  });
  page.on("response", response => {
    const url = new URL(response.url());
    if (!url.searchParams.has("written") && url.pathname.startsWith("/api/receipts/") && response.ok() && url.searchParams.get("session") === sessionPath)
      checks.push(url.pathname.split("/").at(-1));
  });
  page.on("pageerror", e => errors.push(e.name));
  if (last !== "a0000002") await page.evaluateOnNewDocument(() => {
    // Chromium would queue this lock behind another tab holding it.
    const gate = Promise.withResolvers(), ask = navigator.locks.request.bind(navigator.locks);
    const outbox = window.outbox = { waiting: false, ready: false, release: gate.resolve, socket: false };
    navigator.locks.request = async (name, ...args) => {
      if (outbox.waiting || !name.startsWith("omp-pulse-outbox:")) return ask(name, ...args);
      outbox.waiting = true;
      await gate.promise;
      try { return await ask(name, ...args); } finally { outbox.ready = true; }
    };
    window.WebSocket = new Proxy(window.WebSocket, { construct(target, args) {
      const ws = new target(...args);
      if (new URL(ws.url).pathname === "/ws") ws.addEventListener("open", () => { outbox.socket = true; });
      return ws;
    } });
  });
  await openPairedPage(page, `${base}/app/#s=${encodeURIComponent(sessionPath)}`, token, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(`.chat-scroll [data-entry-id="${last}"]`);
  await atRest(page);
  if (last !== "a0000002") {
    await page.waitForFunction(() => window.outbox.waiting && window.outbox.socket);
    assert.equal(checks.length, 0);
    await page.evaluate(() => window.outbox.release());
    await page.waitForFunction(() => window.outbox.ready);
  }
  return { page, checks };
}
try {
  await api("rpc", { command: "set_model", params: { provider: "pulsefixture", modelId: "scripted" } });
  const { model } = (await api("rpc", { command: "get_state", params: {} })).data;
  assert.equal(`${model.provider}/${model.id}`, "pulsefixture/scripted");
  const { pid } = await until("a writer", async () => { const current = await owner(); return current?.kind === "child" && current; });
  const browser = await launchBrowser();
  browsers.push(browser);
  const { page } = await open(browser);
  const start = await api("prompt", { commandId: "owner-count", text: "Count from 1 to 800, one number per line. Nothing else." });
  assert.equal(start.ok, true);
  await page.waitForFunction(() => [...document.querySelectorAll('.chat-scroll [data-testid="reply-text"]')].at(-1)?.textContent.replace(/\s/g, "").includes("12345"));
  await page.click(input);
  await page.keyboard.sendCharacter(text);
  await page.locator('[data-testid="send-mode"] [data-value="queue"]').click();
  await page.click(input);
  const sent = page.waitForResponse(r => new URL(r.url()).pathname === "/api/prompt");
  await page.keyboard.press("Enter");
  const queuedId = (await (await sent).json()).receipt.commandId;
  await page.waitForSelector('[data-testid="queued-message"][data-kind="followUp"]');
  await page.close();
  assert.equal((await receipt(queuedId)).receipt.state, "received");
  assert.equal((await owner()).pid, pid);
  assert(Number.isInteger(pid) && pid > 1);
  assert.equal(realpathSync(`/proc/${pid}/cwd`), realpathSync(join(scratch, "shop")));
  assert.equal(readFileSync(`/proc/${pid}/status`, "utf8").match(/^PPid:\s+(\d+)/m)?.[1], daemon);
  process.kill(pid, "SIGKILL");
  await until("no writer", async () => (await owner())?.kind === "none");
  await until("interruption recorded", async () => (await receipt(queuedId)).receipt.code === "agent_interrupted");
  assert(!records().some(row => JSON.stringify(row.message?.content ?? "").includes(text)));
  // Nobody has this file open. Make the first page entirely newer than the queue.
  let parentId = records().at(-1).id;
  const stamp = Date.now() + 2000, lines = [];
  for (let n = 1; n <= 120; n++) {
    const id = `b${String(n).padStart(7, "0")}`;
    lines.push(JSON.stringify({ type: "message", id, parentId, timestamp: new Date(stamp + n).toISOString(),
      message: { role: n % 2 ? "assistant" : "user", timestamp: stamp + n, content: [{ type: "text", text: `Later row ${n}` }],
        ...n % 2 ? { stopReason: "stop" } : {} } }));
    parentId = id;
  }
  appendFileSync(sessionPath, lines.join("\n") + "\n");
  const { page: reopened, checks } = await open(browser, parentId);
  await until("the missing send to become available", async () => !!await reopened.$(earlier), { timeout: 5000 }).catch(() => {});
  const shown = await reopened.$$eval(earlier, rows => rows.length);
  console.log({ checks: checks.length, shown, posts: posts.length, errors });
  assert.deepEqual(checks, [queuedId], "one immediate receipt check without foregrounding the page again");
  assert.equal(shown, 1);
  await reopened.$eval(`${earlier} button`, el => el.click());
  const item = await reopened.waitForSelector(`[data-command-id="${queuedId}"]`);
  assert(await item.evaluate((el, words) => el.textContent.includes(words), text));
  assert.deepEqual(posts, [queuedId]);
  assert.deepEqual(errors, []);
} finally {
  await Promise.all(browsers.map(browser => browser.close()));
}
