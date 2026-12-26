#!/usr/bin/env node
// The phone changed networks while the computer updated twice. A request
// left later but finished on the previous daemon. Deliver its answer last.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { launchBrowser } from "../lib/env.mjs";
import { chatOn } from "../lib/second-daemon.mjs";
import { atRest, until } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_SESSIONS: sessions,
  OMP_PULSE_TEST_TMP: scratch, PI_CODING_AGENT_DIR: agent } = process.env;
assert(scratch && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && new URL(base).port !== "7682" && token
  && sessions === join(scratch, "data", "omp", "sessions") && agent === join(scratch, "agent"),
"run through e2e/run.sh with the local scripted model");
const sessionPath = chatOn({ sessions, scratch }, "Crossed replies", 2);
const browsers = [], errors = [];
async function api(route, body) {
  const response = await fetch(`${base}/api/${route}`, {
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...body ? { method: "POST", body: JSON.stringify(body) } : {},
  });
  assert(response.ok, `${route}: ${response.status}`);
  return response.json();
}
async function update() {
  const before = (await api("swap")).daemonInstanceId;
  await api("swap", {});
  return until("a new daemon", async () => {
    const after = (await api("swap").catch(() => ({}))).daemonInstanceId;
    return after && after !== before && after;
  });
}
async function phone() {
  const browser = await launchBrowser();
  browsers.push(browser);
  const page = await browser.newPage();
  page.on("pageerror", err => errors.push(err.name));
  await page.setViewport({ width: 393, height: 880, isMobile: true, hasTouch: true });
  const listing = page.waitForResponse(r => new URL(r.url()).pathname === "/api/sessions" && r.status() === 200);
  await openPairedPage(page, `${base}/app/#s=${encodeURIComponent(sessionPath)}`, token, { waitUntil: "domcontentloaded" });
  await listing;
  await page.waitForSelector('.chat-scroll [data-entry-id="a0000002"]');
  await atRest(page);
  return page;
}
const view = page => page.evaluate(() => ({
  working: !!document.querySelector('[data-testid="composer-stop-btn"]'),
  rows: [...document.querySelectorAll('.chat-scroll [data-testid="chat-message"]')].map(el => el.dataset.entryId || "local"),
  last: [...document.querySelectorAll('.chat-scroll [data-testid="reply-text"]')].at(-1)?.textContent.replace(/\s/g, "").slice(-9),
}));

// Hold both reads triggered by the change of network. Let each one reach a
// real daemon and keep the sockets quiet until both replies have arrived.
function changeNetwork() {
  const original = window.fetch.bind(window), Native = window.WebSocket;
  const pending = window.requests = [];
  window.WebSocket = class extends Native {
    constructor(...args) {
      super(...args);
      if (new URL(this.url).pathname.startsWith("/ws")) this.addEventListener("message", event => event.stopImmediatePropagation());
    }
  };
  window.fetch = async (...args) => {
    const route = new URL(args[0].url ?? args[0], location.origin).pathname;
    if (!["/api/history", "/api/sessions"].includes(route)) return original(...args);
    const sent = Promise.withResolvers(), ready = Promise.withResolvers(), read = Promise.withResolvers();
    pending.push({ route, send() { sent.resolve(); return ready.promise; }, release: read.resolve });
    await sent.promise;
    try {
      const response = await original(...args);
      const data = await response.clone().json();
      const state = route === "/api/history" ? data.sessionState : data.sessions[0].sessionState;
      ready.resolve({ id: state.daemonInstanceId, turn: state.turn });
      await read.promise;
      return response;
    } catch (error) {
      ready.reject(error);
      throw error;
    }
  };
  window.reconnect = () => {
    window.WebSocket = Native;
    window.fetch = original;
    for (const request of pending.slice(2)) {
      request.send().catch(() => {});
      request.release();
    }
    window.dispatchEvent(new Event("omp-network-changed"));
  };
  window.dispatchEvent(new Event("omp-network-changed"));
}

try {
  await api("rpc", { sessionPath, command: "set_model", params: { provider: "pulsefixture", modelId: "scripted" } });
  const { model } = (await api("rpc", { sessionPath, command: "get_state", params: {} })).data;
  assert.equal(`${model.provider}/${model.id}`, "pulsefixture/scripted");
  const warm = await phone();
  await api("prompt", { sessionPath, commandId: crypto.randomUUID(), text: "Count from 1 to 240, one number per line. Nothing else." });
  await until("the first words", async () => {
    const v = await view(warm);
    return v.working && /\d/.test(v.last);
  });
  await warm.evaluate(changeNetwork);
  await warm.waitForFunction(() => window.requests.length >= 2);
  const reads = await warm.evaluate(() => window.requests.map(r => r.route));
  assert.deepEqual(reads.slice(0, 2).sort(), ["/api/history", "/api/sessions"]);
  const middle = await update();
  const second = await warm.evaluate(() => window.requests[1].send());
  const latest = await update();
  const first = await warm.evaluate(() => window.requests[0].send());
  console.log("HTTP in request order", reads, first.turn, second.turn, { latest: first.id === latest, middle: second.id === middle });
  assert.deepEqual(second, { id: middle, turn: "running" });
  assert.deepEqual(first, { id: latest, turn: "running" });
  for (const i of [0, 1]) {
    await warm.evaluate(index => window.requests[index].release(), i);
    await atRest(warm);
  }
  await warm.evaluate(() => window.reconnect());
  const cold = await phone();
  await until("the second phone to finish", async () => {
    const v = await view(cold);
    return !v.working && v.last === "238239240";
  }, { timeout: 30_000, every: 125 });
  const saved = readFileSync(sessionPath, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(r => r.type === "message").map(r => r.id);
  const control = await view(cold);
  assert.equal(saved.length, 4);
  assert.deepEqual(control, { working: false, rows: saved, last: "238239240" });
  await until("both phones to agree", async () => JSON.stringify(await view(warm)) === JSON.stringify(control),
    { timeout: 6000, every: 125 }).catch(() => {});
  const actual = await view(warm);
  console.log({ warm: actual, cold: control, saved, errors });
  assert.deepEqual(errors, []);
  assert.deepEqual(actual, control, "two phones after two updates");
} finally {
  await Promise.all(browsers.map(b => b.close()));
}
