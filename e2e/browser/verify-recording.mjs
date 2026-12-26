// The opt-in recording, from the switch to the report.
//
// WHY end to end: every part of it fails silently. A recorder that uploads
// nothing, a row the daemon refuses and a switch that never reaches the phone
// all look like a quiet day, and the first person to notice would be whoever
// needed the evidence. And one leaked sentence of a chat would break the
// promise made next to the switch.
//
// Runs under e2e/with-test-daemon.sh; no model calls.

import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { backToSessions, showSessionsList } from "../lib/chat-nav.mjs";
import { launchBrowser, startWebApp } from "../lib/env.mjs";
import { atRest, until } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: BASE, OMP_PULSE_TEST_TOKEN: TOKEN, OMP_PULSE_TEST_SESSIONS: SESSIONS, OMP_PULSE_TEST_TMP: TMP, OMP_PULSE_TEST_STATE_DIR: STATE } = process.env;
if (!BASE || !TOKEN || !SESSIONS || !TMP || !STATE) {
  console.error("run through e2e/with-test-daemon.sh");
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(ok ? `ok    ${name}` : `FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const api = (path, init = {}) => fetch(`${BASE}${path}`, {
  ...init, headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
}).then((response) => response.json());

const RECORDED = `${STATE}/telemetry`;
const raw = () => {
  try { return readdirSync(RECORDED).map((name) => readFileSync(`${RECORDED}/${name}`, "utf8")).join(""); } catch { return ""; }
};
const rows = () => raw().split("\n").filter(Boolean).map((line) => JSON.parse(line));
const happens = (test, timeout) => until("it", test, { timeout, every: 100 }).then(() => true, () => false);

const SECRET = "velvet-otter-paragraph";
const CWD = `${TMP}/recording-${SECRET}`;
const ID = "019ff400-0000-7000-0000-0000000f0c0d";
mkdirSync(CWD, { recursive: true });
mkdirSync(`${SESSIONS}/-tmp-recording`, { recursive: true });
const FILE = `${SESSIONS}/-tmp-recording/2026-12-22T03-00-00-000Z_${ID}.jsonl`;
const line = (n, role, text) => JSON.stringify({
  type: "message", id: `m${n}`, parentId: n ? `m${n - 1}` : null, timestamp: "2026-12-22T03:00:01.000Z",
  message: { role, content: [{ type: "text", text }], timestamp: 1798081201000 + n * 1000, ...(role === "assistant" ? { model: "stub", stopReason: "stop" } : {}) },
}) + "\n";
writeFileSync(FILE, JSON.stringify({ type: "session", version: 3, id: ID, timestamp: "2026-12-22T03:00:00.000Z", cwd: CWD, title: `Title ${SECRET}` }) + "\n"
  + Array.from({ length: 40 }, (_, n) => line(n, n % 2 ? "assistant" : "user", `${SECRET} number ${n}. `.repeat(12))).join(""));

const webApp = await startWebApp({ base: BASE });
try {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error).slice(0, 200)));
  let uploads = 0, stated = false;
  page.on("request", (request) => {
    if (!request.url().endsWith("/api/telemetry/rows")) return;
    uploads++;
    stated ||= /^\{[^[]*"position":\{/.test(request.postData() ?? "");
  });
  // The recorder uploads every 15 s (UPLOAD_MS in telemetry-recorder.ts, its one timer that uploads), and most of this suite was
  // waiting for that. Here its interval runs ten times as fast. So does the chat socket's watchdog, which goes by the clock.
  await page.evaluateOnNewDocument(() => {
    const real = window.setInterval;
    window.setInterval = (run, ms, ...more) => real(run, ms === 15_000 ? 1_500 : ms, ...more);
  });

  const openChat = async () => {
    await showSessionsList(page);
    await page.waitForSelector("[data-testid='session-row']");
    await page.click("[data-testid='session-row']");
    await page.waitForSelector("[data-testid='chat-message']");
    await atRest(page);
  };

  // Off, which is how everyone starts.
  await openPairedPage(page, webApp.url, TOKEN, { waitUntil: "domcontentloaded" });
  await openChat();
  // An upload is at most 1.5 s away, and the computer writes what it has every two seconds.
  const silence = wait(2500);

  await backToSessions(page);
  await atRest(page); // the drawer slides in; a tap on the way lands beside the button
  await page.click("[data-testid='switcher-settings']");
  await page.waitForSelector("[data-testid='settings-diagnostics']");
  await atRest(page); // the page slides in; a tap on the way lands beside the row
  await page.click("[data-testid='settings-diagnostics']");
  await page.waitForSelector("[data-testid='recording-switch']", { timeout: 8000 }).catch(async (error) => {
    if (process.env.RECORDING_SHOT) await page.screenshot({ path: process.env.RECORDING_SHOT });
    throw error;
  });
  await atRest(page);
  await silence;
  check("nothing is recorded until someone asks", uploads === 0 && raw() === "", `${uploads} uploads, ${raw().length} bytes`);
  check("the switch starts off", await page.$eval("[data-testid='recording-switch']", (el) => el.getAttribute("aria-checked")) === "false");
  await page.click("[data-testid='recording-switch']");
  await page.waitForFunction(() => document.querySelector("[data-testid='recording-switch']")?.getAttribute("aria-checked") === "true", { timeout: 5000 });
  check("the computer remembers the choice", JSON.parse(readFileSync(`${STATE}/telemetry.json`, "utf8")).enabled === true);
  if (process.env.RECORDING_SHOT) await page.screenshot({ path: process.env.RECORDING_SHOT });

  // A launch with it on, and a chat that grows while it is read.
  await page.reload({ waitUntil: "domcontentloaded" });
  await openChat();
  appendFileSync(FILE, line(40, "user", `${SECRET} written on the computer`));
  const cdp = await page.createCDPSession();
  const touch = (type, y, x = 190) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: y === undefined ? [] : [{ x, y, id: 1 }] });
  await touch("touchStart", 250);
  for (let y = 270; y <= 700; y += 20) { await touch("touchMove", y); await wait(12); }
  await touch("touchEnd");
  await atRest(page);
  // The model stands on the composer while it is in use.
  await page.click("[data-testid='composer-input']").catch(() => undefined);
  await page.click("[data-testid='composer-model']").catch(() => undefined);
  await page.waitForSelector("[data-testid='model-search'] input, input[data-testid='model-search']", { timeout: 8000 }).then(async (input) => {
    await input.type("no such model");
    await page.keyboard.press("Escape");
  }, () => undefined);
  const kinds = () => new Set(rows().map((row) => `${row.src} ${row.k}`));
  const wanted = ["phone app.start", "phone open", "phone open.ready", "phone tap", "phone scroll", "phone api", "phone socket", "phone chat", "daemon http", "daemon socket.open", "daemon tail"];
  await happens(() => wanted.every((kind) => kinds().has(kind)), 25_000);
  const missing = wanted.filter((kind) => !kinds().has(kind));
  check("the phone's and the computer's side both arrive", missing.length === 0, `missing ${missing.join(", ")}`);

  const inside = new Map(rows().filter((row) => row.k === "http" && row.req).map((row) => [row.req, row]));
  // A request the phone gave up on ends sooner there than on the computer.
  const paired = rows().filter((row) => row.k === "api" && row.status !== undefined && inside.has(row.req));
  const early = paired.filter((row) => row.ms < inside.get(row.req).ms - 5);
  check("one request can be followed from phone to computer", paired.length > 0 && early.length === 0, `${paired.length} pairs; ${JSON.stringify(early.map((row) => [row, inside.get(row.req)]))}`);
  check("an open chat is named by its id", rows().some((row) => row.k === "open.ready" && row.chat === ID));

  // A phone that lags a file nobody is writing to has missed something.
  const before = new Date(Date.now() - 60_000);
  utimesSync(FILE, before, before);
  await api("/api/telemetry/rows", { method: "POST", body: JSON.stringify({ run: "lagging", now: Date.now(), position: { session: FILE, end: 2000 }, rows: [] }) });
  check("a phone that lacks messages is reported by the computer", await happens(() => rows().some((row) => row.k === "bug.behind" && row.run === "lagging" && row.messages > 0), 6000));
  // It says what it holds once a chat has been open for ten seconds. This check came before that, and proved nothing.
  // An upload without rows is not sent, so there is a finger as well.
  // Reuse the finger from the scroll. Puppeteer increments the touch id on
  // every tap; a slow upload beside other suites reached 32, which CDP rejects.
  const use = async () => { await touch("touchStart", 400, 4); await touch("touchEnd"); };
  await until("the phone to say how much of the chat it holds", async () => { await use(); return stated; }, { timeout: 25_000, every: 300 });
  await wait(2300); // the computer writes every two seconds
  check("the phone that is up to date is not", !rows().some((row) => row.k === "bug.behind" && row.run !== "lagging"));

  const text = raw();
  check("no message, title or folder is in it", !text.includes(SECRET), text.slice(Math.max(0, text.indexOf(SECRET) - 200), text.indexOf(SECRET) + 60));
  const report = JSON.parse(execFileSync(process.execPath, ["scripts/telemetry/report.mjs", "--dir", RECORDED, "--json"], { encoding: "utf8" }));
  check("the report reads it", report.coverage.launches >= 1 && report.problems.some((problem) => /less than the chat's file/.test(problem.title)) && report.latency["Opening a chat"].length > 0);

  await api("/api/telemetry", { method: "POST", body: JSON.stringify({ enabled: false }) });
  await happens(() => rows().some((row) => row.k === "record.off"), 5000);
  // The next upload with something in it is told.
  await until("the phone to stop recording", async () => { await use(); return page.evaluate(() => localStorage.getItem("omp-telemetry") === null); }, { every: 200 });
  uploads = 0;
  const size = raw().length;
  // Something to record on both sides, then an upload's interval and the two seconds after which the computer writes.
  for (const end = Date.now() + 4000; Date.now() < end; await wait(500)) { await use(); await api("/api/sessions?limit=1"); }
  check("off stops both sides", uploads === 0 && raw().length === size, `${uploads} uploads, ${raw().length - size} bytes`);
  await api("/api/telemetry", { method: "DELETE" });
  check("deleting leaves nothing", raw() === "");
  check("no page errors", errors.length === 0, errors[0] ?? "");
  await browser.close();
} finally {
  webApp.stop();
}
console.log(failures === 0 ? "\nall checks passed" : `\n${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
