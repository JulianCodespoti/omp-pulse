#!/usr/bin/env node
// Only one of two identical prompts made it into the conversation. Neither
// sender saw their own saved row before the agent died. On returning much
// later the second phone must still have the prompt that never ran.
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
const sessionPath = chatOn({ sessions, scratch }, "They sent the same prompt", 2);
const text = "Count from 1 to 800, one number per line. Nothing else.";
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
  const checked = new Set();
  page.on("request", req => {
    if (new URL(req.url()).pathname === "/api/prompt" && req.method() === "POST") posts.push(JSON.parse(req.postData()).commandId);
  });
  page.on("response", response => {
    const url = new URL(response.url());
    if (url.pathname.startsWith("/api/receipts/") && response.ok() && url.searchParams.get("session") === sessionPath)
      checked.add(url.pathname.split("/").at(-1));
  });
  page.on("pageerror", e => errors.push(e.name));
  await page.evaluateOnNewDocument(() => {
    window.WebSocket = new Proxy(window.WebSocket, { construct(target, args) {
      const ws = new target(...args);
      ws.addEventListener("message", e => { if (window.away) e.stopImmediatePropagation(); });
      return ws;
    } });
    const request = window.fetch.bind(window);
    window.fetch = (...args) => window.away && new URL(args[0].url ?? args[0], location.href).pathname === "/api/history"
      ? new Promise(() => {}) : request(...args);
  });
  await openPairedPage(page, `${base}/app/#s=${encodeURIComponent(sessionPath)}`, token, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(`.chat-scroll [data-entry-id="${last}"]`);
  await atRest(page);
  // Force an ordinary receipt refresh even if the socket opened before the outbox loaded.
  if (last !== "a0000002") await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  return { page, checked };
}
async function send(page, queue) {
  await page.click(input);
  await page.keyboard.sendCharacter(text);
  if (queue) await page.locator('[data-testid="send-mode"] [data-value="queue"]').click();
  await page.click(input);
  const sent = page.waitForResponse(r => new URL(r.url()).pathname === "/api/prompt");
  if (!queue) await page.evaluate(() => { window.away = true; });
  await page.keyboard.press("Enter");
  const result = await (await sent).json();
  assert.equal(result.ok, true);
  await page.waitForFunction(s => document.querySelector(s)?.value === "", {}, input);
  return result.receipt.commandId;
}
try {
  await api("rpc", { command: "set_model", params: { provider: "pulsefixture", modelId: "scripted" } });
  const { model } = (await api("rpc", { command: "get_state", params: {} })).data;
  assert.equal(`${model.provider}/${model.id}`, "pulsefixture/scripted");
  const { pid } = await until("a writer", async () => { const current = await owner(); return current?.kind === "child" && current; });
  browsers.push(await launchBrowser());
  browsers.push(await launchBrowser());
  const [{ page: a }, { page: b }] = await Promise.all(browsers.map(browser => open(browser)));
  const first = await send(a, false);
  await a.close();
  await b.waitForFunction(() => [...document.querySelectorAll('.chat-scroll [data-testid="reply-text"]')].at(-1)?.textContent.replace(/\s/g, "").includes("12345"));
  const second = await send(b, true);
  await b.waitForSelector('[data-testid="queued-message"][data-kind="followUp"]');
  await b.close();
  assert.notEqual(first, second);
  assert.equal((await receipt(second)).receipt.state, "received");
  assert.equal((await owner()).pid, pid);
  assert(Number.isInteger(pid) && pid > 1);
  assert.equal(realpathSync(`/proc/${pid}/cwd`), realpathSync(join(scratch, "shop")));
  assert.equal(readFileSync(`/proc/${pid}/status`, "utf8").match(/^PPid:\s+(\d+)/m)?.[1], daemon);
  process.kill(pid, "SIGKILL");
  await until("no writer", async () => (await owner())?.kind === "none");
  const receipts = await Promise.all([first, second].map(id => until("interrupted", async () => {
    const r = (await receipt(id)).receipt;
    return r.code === "agent_interrupted" && r;
  })));
  const saved = records().filter(r => r.message?.role === "user" && JSON.stringify(r.message.content).includes(text));
  assert.equal(saved.length, 1);
  const at = saved[0].message.timestamp;
  assert(at >= receipts[0].createdAt && at <= receipts[0].updatedAt && at < receipts[1].createdAt);

  // Nobody has this file open. Put the prompt well beyond the first page.
  let parentId = records().at(-1).id;
  const stamp = Date.now() + 2000, lines = [];
  for (let n = 1; n <= 1600; n++) {
    const id = `b${String(n).padStart(7, "0")}`;
    lines.push(JSON.stringify({ type: "message", id, parentId, timestamp: new Date(stamp + n).toISOString(),
      message: { role: n % 2 ? "assistant" : "user", timestamp: stamp + n, content: [{ type: "text", text: `Later row ${n}` }],
        ...n % 2 ? { stopReason: "stop" } : {} } }));
    parentId = id;
  }
  appendFileSync(sessionPath, lines.join("\n") + "\n");
  const [one, two] = await Promise.all(browsers.map(browser => open(browser, parentId)));
  await until("the phones to check their own receipts", () => one.checked.has(first) && two.checked.has(second));
  await two.page.waitForSelector(earlier);
  const count = page => page.$$eval('[data-testid="queued-earlier-summary"],[data-testid="queued-message"]', rows => rows.length);
  await until("the first phone to find its row", async () => await count(one.page) === 0, { timeout: 5000 }).catch(() => {});
  await atRest(one.page);
  await atRest(two.page);
  const result = { posts: posts.length, saved: saved.length, first: await count(one.page), second: await count(two.page), errors };
  console.log(result);
  await two.page.$eval(`${earlier} button`, el => el.click());
  await two.page.waitForSelector(`[data-command-id="${second}"]`);
  assert.deepEqual(posts, [first, second]);
  assert.deepEqual(result, { posts: 2, saved: 1, first: 0, second: 1, errors: [] }, "only the send with no row needs checking");
} finally {
  await Promise.all(browsers.map(browser => browser.close()));
}
