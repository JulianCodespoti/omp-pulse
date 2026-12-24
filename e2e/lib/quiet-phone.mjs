// What the verify-quiet-phone-*.mjs suites share: chats with a live omp in them,
// and phones whose requests are counted off the wire.

import { randomUUID } from "crypto";
import { mkdirSync, writeFileSync } from "fs";
import { openPairedPage } from "./browser-pairing.mjs";
import { startDesktopOmp } from "./desktop-omp.mjs";
import { launchBrowser, loadWs, startWebApp, testModel } from "./env.mjs";
import { until } from "./wait.mjs";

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

/**
 * How many seconds the requests of a phone are counted: long enough to see every
 * clock of an open chat go off. The daemon's heartbeat comes every 20 s
 * (src/server/http/socket.rs). The page's own are faster, but for the inbox
 * (`POLL_MS` in runtime/notification-inbox.ts) and the chat socket's probe
 * (`LIVENESS_PROBE_MS` in chat-socket.ts) at 30 s, and the wake-up for a listing
 * socket gone silent (`STALE_SOCKET_MS`) at 45 s. `phone` halves those three.
 */
export const WATCHED = 22;

export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
export const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const inbox = async () => (await (await fetch(`${BASE}/api/notifications`, { headers })).json()).notifications;
/** The daemon tells every phone of a finished turn. One told after its start would count that as its own doing. */
const told = (path) => until(`word of the turn in ${path}`, async () => (await inbox()).some((item) => item.sessionPath === path), { timeout: 60_000, every: 100 });

const headers = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };
const post = async (path, body) => {
  const res = await fetch(`${BASE}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path} answered ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
};

const cwd = `${TMP}/quiet-phone`, dir = `${SESSIONS}/-tmp-quiet-phone`;
mkdirSync(cwd, { recursive: true });
mkdirSync(dir, { recursive: true });
let chats = 0;

/** A chat that the daemon runs, with a live omp in it, and what the daemon says of its turns. */
export async function liveChat(title) {
  const n = ++chats, id = `019ff400-0000-7000-0000-0000000f0c0${n}`, at = new Date(Date.now() - n * 60_000);
  const path = `${dir}/${at.toISOString().replace(/[:.]/g, "-")}_${id}.jsonl`;
  writeFileSync(path, [
    { type: "session", version: 3, id, timestamp: at.toISOString(), cwd, title },
    { type: "message", id: "u0", parentId: null, timestamp: at.toISOString(), message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: at.getTime() } },
  ].map((line) => JSON.stringify(line)).join("\n") + "\n");
  const model = await testModel({ base: BASE, token: TOKEN, sessionPath: path });
  await post("/api/rpc", { sessionPath: path, command: "set_model", params: { provider: model.provider, modelId: model.id } });
  const chat = {
    path, turning: false,
    /** Give it a finished turn, as a chat being read has. */
    async ready() {
      await chat.turn("Reply with exactly: ready");
      await told(path);
      return chat;
    },
    /** When each of its turns ended. */
    ends: [],
    prompt: (text) => post("/api/prompt", { commandId: randomUUID(), sessionPath: path, text }),
    /** Send `text` and wait for the end of its turn. */
    async turn(text) {
      const before = chat.ends.length;
      await chat.prompt(text);
      await until("the end of a turn", () => chat.ends.length > before, { timeout: 90_000 });
      return chat.ends.at(-1);
    },
  };
  const NodeWebSocket = await loadWs();
  const watch = new NodeWebSocket(`${WS}/ws?session=${encodeURIComponent(path)}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  watch.on("message", (raw) => {
    const frame = JSON.parse(String(raw));
    if (frame.type !== "event") return;
    if (frame.event?.type === "agent_start") chat.turning = true;
    if (frame.event?.type === "agent_end") { chat.turning = false; chat.ends.push(Date.now()); }
  });
  await new Promise((resolve, reject) => watch.once("open", resolve).once("error", reject));
  return chat;
}

let desktop;
/** The path of a chat that a desktop omp holds, which has finished a turn. */
export async function desktopChat() {
  desktop = await startDesktopOmp({ tmp: TMP, stateDir: STATE, sessionDir: `${SESSIONS}/-bridge-desktop`, model: await testModel() });
  await desktop.type("Reply with exactly: desk-ready");
  await until("the desktop's first turn", () => desktop.ends() >= 1, { timeout: 60_000 });
  await told(desktop.sessionPath);
  return desktop.sessionPath;
}

const phones = [];
/** One phone, in a browser of its own: a tab behind another one counts as hidden. */
export async function phone(name, sessionPath) {
  const [browser, web] = await Promise.all([launchBrowser(), startWebApp({ base: BASE })]);
  phones.push(browser);
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  await page.evaluateOnNewDocument(() => {
    // Counting took a minute for the sake of the slowest clocks. See `WATCHED`.
    for (const name of ["setTimeout", "setInterval"]) {
      const real = window[name];
      window[name] = (run, ms, ...args) => real(run, ms >= 30_000 && ms <= 45_000 ? ms / 2 : ms, ...args);
    }
    // The listing socket, to be dropped and kept from coming back.
    const Real = window.WebSocket, listing = new Set();
    window.WebSocket = class extends Real {
      constructor(url, ...rest) {
        const isListing = String(url).includes("/ws/sessions");
        super(isListing && sessionStorage.getItem("no-listing") ? "ws://127.0.0.1:9/" : url, ...rest);
        if (isListing) listing.add(this);
      }
    };
    window.addEventListener("test:drop-listing", () => { for (const socket of listing) socket.close(); });
    window.__listening = () => [...listing].some((socket) => socket.readyState === Real.OPEN);
  });
  const asked = [];
  let last = 0;
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (!pathname.startsWith("/api/")) return;
    let command = "";
    if (pathname === "/api/rpc") try { command = ` ${JSON.parse(request.postData()).command}`; } catch { }
    last = Date.now();
    asked.push({ what: pathname + command, at: last });
  });
  await openPairedPage(page, `${web.url}#s=${encodeURIComponent(sessionPath)}`, TOKEN, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-screen='chat'] [data-testid='chat-message']", { timeout: 30_000 });
  const opened = last = Date.now();
  return {
    name, page,
    /** Wait for the end of what it was asking for. One that polls has none, and is not waited for: the count is to find that. */
    async rest() {
      // The app leaves the last of its start for when it has nothing else to do: 6 s after the chat, on a busy machine.
      const started = () => asked.some(({ what }) => what === "/api/version");
      for (const end = Date.now() + 15_000; Date.now() < end && (Date.now() - last < 2_000 || !started());) await wait(50);
    },
    /** What was asked for since the last call, and how long after the chat was on screen. */
    take() {
      const seen = asked.splice(0), counts = {};
      for (const { what } of seen) counts[what] = (counts[what] ?? 0) + 1;
      return { total: seen.length, counts, text: `${seen.length}: ${seen.map(({ what, at }) => `${what} (${((at - opened) / 1000).toFixed(1)} s)`).join(", ") || "none"}` };
    },
    /** When the toast saying `text` came up, or null. */
    toast: (text, timeout) => page.waitForFunction((want) => document.querySelector("[data-slot='toast-stack']")?.textContent.includes(want), { polling: 50, timeout }, text)
      .then(() => Date.now(), () => null),
  };
}

/** What each of `phones` asks for in `WATCHED` seconds, once its start is over. */
export async function watch(phones) {
  await Promise.all(phones.map((p) => p.rest()));
  for (const p of phones) console.log(`      start, ${p.name}: ${p.take().text}`);
  await wait(WATCHED * 1000);
  return phones.map((p) => ({ ...p.take(), name: p.name }));
}

/** Run a suite, stop what it started, and exit with the number of failures. */
export async function run(suite) {
  try {
    await suite();
  } catch (error) {
    console.error(error);
    failures++;
  } finally {
    desktop?.stop();
    await Promise.all(phones.map((browser) => browser.close().catch(() => undefined)));
  }
  console.log(`\n${failures === 0 ? "all checks passed" : `${failures} check(s) failed`}`);
  process.exit(failures);
}
