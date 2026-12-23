#!/usr/bin/env node
// A chat that is only open on screen must cost the phone next to nothing.
//
// WHY: a recorded phone made 785 requests in 11.5 minutes while its owner read:
// the listing every two seconds, omp's state, the prompt keywords, the inbox
// and the agent roster on clocks of their own, all with healthy sockets. Each
// one wakes the radio, and some cost omp itself a second.
//
// Counted off the wire, for a minute each: two phones, one in a chat the daemon
// runs and one in a chat that a desktop omp holds, first with nothing going on
// and then with another chat at work. The numbers are printed either way, so
// the same file measures an older build.
//
// Fewer requests are worth nothing if the phone learns less, so another chat's
// reply must still be announced within two seconds, and one that came while the
// listing socket was down as soon as there is a socket again.
//
// Runs under e2e/with-test-daemon.sh. Exit code = number of failures.

import { mkdirSync, mkdtempSync, writeFileSync } from "fs";
import { randomUUID } from "crypto";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { startDesktopOmp } from "../lib/desktop-omp.mjs";
import { chromium, loadPuppeteer, loadWs, startWebApp, testModel } from "../lib/env.mjs";

const puppeteer = await loadPuppeteer(), NodeWebSocket = await loadWs();
const { OMP_PULSE_TEST_BASE: BASE, OMP_PULSE_TEST_WS: WS, OMP_PULSE_TEST_TOKEN: TOKEN, OMP_PULSE_TEST_STATE_DIR: STATE,
  OMP_PULSE_TEST_SESSIONS: SESSIONS, OMP_PULSE_TEST_TMP: TMP } = process.env;
if (!BASE || !WS || !TOKEN || !STATE || !SESSIONS || !TMP) {
  console.error("run through e2e/with-test-daemon.sh");
  process.exit(2);
}
if (BASE.includes("7682")) {
  console.error("refusing to run against the live daemon on 7682");
  process.exit(2);
}

const MINUTE = 60_000;
/** The target for a minute with a chat open. */
const QUIET = 4;

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, pred, ms = 30_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) {
    const value = await pred();
    if (value) return value;
  }
  throw new Error(`gave up waiting for ${what}`);
};
const headers = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };
const post = async (path, body) => {
  const res = await fetch(`${BASE}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path} answered ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
};

const cwd = `${TMP}/quiet-phone`;
mkdirSync(cwd, { recursive: true });
const dir = `${SESSIONS}/-tmp-quiet-phone`;
mkdirSync(dir, { recursive: true });
const chat = (n, title) => {
  const id = `019ff400-0000-7000-0000-0000000f0c0${n}`, at = new Date(Date.now() - n * MINUTE);
  const path = `${dir}/${at.toISOString().replace(/[:.]/g, "-")}_${id}.jsonl`;
  writeFileSync(path, [
    { type: "session", version: 3, id, timestamp: at.toISOString(), cwd, title },
    { type: "message", id: "u0", parentId: null, timestamp: at.toISOString(), message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: at.getTime() } },
  ].map((line) => JSON.stringify(line)).join("\n") + "\n");
  return path;
};
const reading = chat(1, "Quiet reading"), working = chat(2, "Busy elsewhere");
const model = await testModel({ base: BASE, token: TOKEN, sessionPath: reading });
const prompt = (sessionPath, text) => post("/api/prompt", { commandId: randomUUID(), sessionPath, text });

/** Turns the daemon has said ended in the other chat, and when. */
const ends = [];
let turning = false;
const watch = new NodeWebSocket(`${WS}/ws?session=${encodeURIComponent(working)}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
watch.on("message", (raw) => {
  const frame = JSON.parse(String(raw));
  if (frame.type !== "event") return;
  if (frame.event?.type === "agent_start") turning = true;
  if (frame.event?.type === "agent_end") { turning = false; ends.push(Date.now()); }
});

const phones = [];
/** One phone, in a browser of its own: a tab behind another one counts as hidden. */
async function phone(name, sessionPath, url) {
  const browser = await puppeteer.launch({
    headless: true, executablePath: chromium(),
    args: ["--no-sandbox", "--disable-dev-shm-usage", `--user-data-dir=${mkdtempSync(`${TMP}/quiet-ui-`)}`],
  });
  phones.push(browser);
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  // The listing socket, to be dropped and kept from coming back.
  await page.evaluateOnNewDocument(() => {
    const Real = window.WebSocket, listing = new Set();
    window.WebSocket = class extends Real {
      constructor(url, ...rest) {
        const isListing = String(url).includes("/ws/sessions");
        super(isListing && sessionStorage.getItem("no-listing") ? "ws://127.0.0.1:9/" : url, ...rest);
        if (isListing) listing.add(this);
      }
    };
    window.addEventListener("test:drop-listing", () => { for (const socket of listing) socket.close(); });
  });
  const asked = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (!pathname.startsWith("/api/")) return;
    let command = "";
    if (pathname === "/api/rpc") try { command = ` ${JSON.parse(request.postData()).command}`; } catch { }
    asked.push(pathname + command);
  });
  await openPairedPage(page, `${url}#s=${encodeURIComponent(sessionPath)}`, TOKEN, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-screen='chat'] [data-testid='chat-message']", { timeout: 30_000 });
  return {
    name, page,
    /** What was asked for since the last call. */
    take() {
      const counts = {};
      for (const what of asked.splice(0)) counts[what] = (counts[what] ?? 0) + 1;
      const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
      return { total, counts, text: `${total}: ${Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([what, n]) => `${what} ${n}`).join(", ") || "none"}` };
    },
    /** When the toast saying `text` came up, or null. */
    toast: (text, timeout) => page.waitForFunction((want) => document.querySelector("[data-slot='toast-stack']")?.textContent.includes(want), { polling: 50, timeout }, text)
      .then(() => Date.now(), () => null),
  };
}

const webApp = await startWebApp({ base: BASE, port: 5426 });
let desktop;
try {
  // Both chats have a live omp that has finished a turn, as a chat being read does.
  for (const sessionPath of [reading, working]) {
    await post("/api/rpc", { sessionPath, command: "set_model", params: { provider: model.provider, modelId: model.id } });
    await prompt(sessionPath, "Reply with exactly: ready");
  }
  desktop = await startDesktopOmp({ tmp: TMP, stateDir: STATE, sessionDir: `${SESSIONS}/-bridge-desktop`, model });
  await desktop.type("Reply with exactly: desk-ready");
  await until("the desktop's first turn", () => desktop.ends() >= 1);
  await until("the other chat's first turn", () => ends.length >= 1);
  await wait(3000);

  const own = await phone("a chat of its own", reading, webApp.url);
  const linked = await phone("a chat on the desktop", desktop.sessionPath, webApp.url);
  await wait(12_000);
  for (const p of [own, linked]) console.log(`      start, ${p.name}: ${p.take().text}`);

  await wait(MINUTE);
  for (const p of [own, linked]) {
    const seen = p.take();
    check(`a minute with ${p.name} open asks for at most ${QUIET}`, seen.total <= QUIET, seen.text);
  }

  // Long replies one after the other, so the other chat is at work throughout.
  let busy = true;
  const keepBusy = (async () => {
    while (busy) {
      const before = ends.length;
      await prompt(working, "Count from 1 to 400, one number per line.");
      await until("a long turn", () => ends.length > before || !busy, 90_000);
    }
  })();
  await until("the other chat to start", () => turning);
  await wait(2000);
  for (const p of [own, linked]) p.take();
  await wait(MINUTE);
  for (const p of [own, linked]) {
    const seen = p.take();
    check(`a minute beside a working chat, in ${p.name}, asks for at most ${QUIET}`, seen.total <= QUIET, seen.text);
  }
  check("the other chat was at work for that minute", ends.length >= 2 || turning, `${ends.length} turns ended`);
  busy = false;
  await keepBusy;
  await until("the other chat to finish", () => !turning, 60_000);
  await wait(2000);

  // One chat is opened over another without a second read of anything.
  own.take();
  await own.page.evaluate((hash) => {
    history.replaceState(null, "", hash);
    dispatchEvent(new HashChangeEvent("hashchange"));
  }, `#s=${encodeURIComponent(desktop.sessionPath)}`);
  await wait(4000);
  const opened = own.take();
  check("opening a chat reads its state once", opened.counts["/api/rpc get_state"] === 1, opened.text);
  check("opening a chat reads the listing at most once", (opened.counts["/api/sessions"] ?? 0) <= 1, opened.text);

  const announced = async (text) => {
    const before = ends.length;
    const shown = Promise.all([own, linked].map((p) => p.toast(text, 30_000)));
    await prompt(working, `Reply with exactly: ${text}`);
    await until("the turn's end", () => ends.length > before);
    return { at: ends.at(-1), shown: await shown };
  };
  const reply = await announced("heard-at-once");
  for (const [i, p] of [own, linked].entries()) {
    const ms = reply.shown[i] === null ? null : reply.shown[i] - reply.at;
    check(`another chat's reply is announced within 2 s in ${p.name}`, ms !== null && ms <= 2000, `${ms} ms after the turn ended`);
  }

  // The socket goes in the middle of a turn, which ends without it.
  await until("the last toast to go", () => own.page.evaluate(() => !document.querySelector("[data-slot='toast-stack']")?.textContent));
  const before = ends.length;
  await prompt(working, "Count from 1 to 100, one number per line.");
  await until("the turn to start", () => turning);
  await wait(1500);
  await own.page.evaluate(() => { sessionStorage.setItem("no-listing", "1"); window.dispatchEvent(new Event("test:drop-listing")); });
  const missed = own.toast("1 2 3 4", 45_000);
  await until("the missed turn's end", () => ends.length > before);
  await wait(1000);
  const back = Date.now();
  await own.page.evaluate(() => sessionStorage.removeItem("no-listing"));
  const heard = await missed;
  check("a reply that came while the listing socket was down is announced", heard !== null && heard - back <= 10_000, heard === null ? "never" : `${Math.max(0, heard - back)} ms after there could be one again`);
  await wait(12_000);
  own.take();
  await wait(MINUTE / 3);
  const calm = own.take();
  check("the phone is quiet again once the socket is back", calm.total <= QUIET / 2, calm.text);
} catch (error) {
  console.error(error);
  failures++;
} finally {
  watch.close();
  desktop?.stop();
  await Promise.all(phones.map((browser) => browser.close().catch(() => undefined)));
  webApp.stop();
}
console.log(`\n${failures === 0 ? "all checks passed" : `${failures} check(s) failed`}`);
process.exit(failures);
