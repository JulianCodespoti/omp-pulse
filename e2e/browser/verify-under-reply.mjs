#!/usr/bin/env node
// What stands under a finished reply: which checks its turn really ran, and the
// files its commands left behind, named or not. And that none of it moves the
// text being read when it arrives.
//
// WHY a browser: the files are asked for once the reply is on screen, so their
// list comes in under text that is already being read. It used to push the end
// of a chat up by 200 px. Only a real layout, with the real viewport holding
// its place, shows whether a line of text moved, so the answer is held back
// here and every painted frame around it is measured.
//
// The recorded turns are written as omp 19 writes them. The last one is real:
// omp runs a command that checks and draws, and the scripted model says when.
//
// Runs under e2e/with-test-daemon.sh. Exit = failure count.
// OMP_PULSE_SHOTS=<dir> also saves a picture of each state.

import { mkdirSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { showSessionsList } from "../lib/chat-nav.mjs";
import { launchBrowser, startWebApp, testModel } from "../lib/env.mjs";
import { solidPng } from "../lib/png.mjs";
import { currentFormat } from "../lib/session-file.mjs";
import { atRest } from "../lib/wait.mjs";


const BASE = process.env.OMP_PULSE_TEST_BASE;
const TOKEN = process.env.OMP_PULSE_TEST_TOKEN;
const SESSIONS = process.env.OMP_PULSE_TEST_SESSIONS;
const SCRATCH = process.env.OMP_PULSE_TEST_TMP;
const SHOTS = process.env.OMP_PULSE_SHOTS;
if (!BASE || !TOKEN || !SESSIONS || !SCRATCH) {
  console.error("run through e2e/with-test-daemon.sh");
  process.exit(2);
}
if (BASE.includes("7682")) {
  console.error("refusing to run against the live daemon on 7682");
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(ok ? `ok    ${name}` : `FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

// ── fixtures ────────────────────────────────────────────────────────────────
const STARTED = Date.now() - 3_600_000;
let clock = STARTED;
const at = (ms) => new Date(ms).toISOString();
const say = (text) => Array.from({ length: 6 }, (_, line) => `${text} This is sentence ${line + 1} of what is being read.`).join("\n\n");
const user = (id, text) => ({ type: "message", id, timestamp: at(clock += 1_000), message: { role: "user", content: [{ type: "text", text }] } });
const reply = (id, text) => ({ type: "message", id, timestamp: at(clock += 1_000), message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] } });
/** A call as omp records it: the call, its start, and `ms` later its result. */
const call = (id, name, args, { output = "ok", details = {}, isError = false, ms = 4_000 } = {}) => {
  const from = clock += 1_000;
  clock += ms;
  return [
    { type: "message", id: `a-${id}`, timestamp: at(from), message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id, name, arguments: args }] } },
    { type: "custom", customType: "tool_execution_start", id: `s-${id}`, timestamp: at(from), data: { toolCallId: id, toolName: name, startedAt: at(from) } },
    { type: "message", id: `r-${id}`, timestamp: at(clock), message: { role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text: output }], details, isError } },
  ];
};
const run = (id, command, more) => call(id, "bash", { command }, more);
/** A chat in a folder of its own: another chat at work in one makes its files anybody's. */
function chat(n, title, entries) {
  const cwd = join(SCRATCH, `under-reply-${n}`), dir = `${SESSIONS}/-under-reply-${n}`;
  mkdirSync(join(cwd, "out"), { recursive: true });
  mkdirSync(dir, { recursive: true });
  const id = `019ff400-0000-7000-0000-0000000007e${n}`;
  const path = `${dir}/2026-08-21T02-00-00-000Z_${id}.jsonl`;
  writeFileSync(path, `${currentFormat([{ type: "session", id, cwd, title }, ...entries]).map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  return { cwd, path };
}
const put = (path, bytes, ms) => { writeFileSync(path, bytes); utimesSync(path, new Date(ms), new Date(ms)); };

// A script draws two pictures and names neither. The earlier reply has its own.
const drew = [];
const draw = (id, command, more) => { const entries = run(id, command, more); drew.push(clock - 1_000); return entries; };
const MADE = "Script fixture Zinnia";
const made = chat(1, MADE, [
  user("u1", "Plot the first week."),
  ...draw("c1", "python plot.py --week 1"),
  reply("e1", say("The first week is plotted.")),
  user("u2", "And the second. Then check it."),
  ...call("c2", "write", { path: "src/plot.ts", content: "x" }, { output: "Successfully wrote 1 bytes to src/plot.ts", details: { resolvedPath: "/p/src/plot.ts" } }),
  ...run("c3", "npm run lint", { output: "boom\n\n[exit code 1]", details: { exitCode: 1 }, isError: true }),
  // omp's own trace of a script: the pipe hides that the tests failed, the trace does not.
  ...run("c4", "npm test 2>&1 | tail -3", { output: "3 failed", details: { trace: { v: 1, status: 0, script: "npm test 2>&1 | tail -3", units: [{ at: 0, line: 1, bytes: 23, nodes: [
    { k: "and_or", lo: 0, hi: 23, state: "ok" }, { k: "pipeline", lo: 0, hi: 23, p: 0, state: "ok" },
    { k: "simple", lo: 0, hi: 13, p: 1, state: "fail", runs: 1, st: 1, fails: 1 }, { k: "simple", lo: 16, hi: 23, p: 1, state: "ok", runs: 1, st: 0, fails: 0 },
  ] }] } } }),
  ...run("c5", "npm run lint"),
  ...draw("c6", "cd web && npm test && python plot.py --week 2"),
  reply("e2", say("The second week is plotted.")),
]);
put(join(made.cwd, "out", "week-1.png"), solidPng(300, 200, [30, 120, 220]), drew[0]);
put(join(made.cwd, "out", "week-2.png"), solidPng(300, 200, [220, 120, 30]), drew[1]);
put(join(made.cwd, "out", "older.png"), solidPng(30, 20, [0, 0, 0]), STARTED - 60_000);

// Its only check, which failed, is far above the page a chat opens on.
const LONG = "Long fixture Marigold";
chat(2, LONG, [
  user("u1", "Refactor all of it."),
  ...run("first", "cargo test", { output: "2 failed\n\n[exit code 101]", details: { exitCode: 101 }, isError: true }),
  ...Array.from({ length: 160 }, (_, n) => run(`c${n}`, `ls src/${n}`, { ms: 500 })).flat(),
  reply("e1", say("Refactored.")),
]);

const PAGED = "Paged fixture Aster";
chat(4, PAGED, [
  user("first", "What is next?"), reply("plan", "Check the reports."),
  user("begin", "List the files."),
  ...Array.from({ length: 16 }, (_, i) => run(`dir${i}`, `ls src/${i}`, { output: `report-${i}.js` })).flat(),
  reply("report", `${say("Listed the files.")}\n\n${say("Found the reports.")}`),
]);

// Each script might leave a file behind. None of them did. Pulse knows
// that by the second visit, not when it first has to set the rows out.
const SCANS = "Empty fixture Cedar";
chat(5, SCANS, Array.from({ length: 4 }, (_, n) => [
  user(`ask-${n}`, `Which way to station ${n}?`),
  ...run(`scan-${n}`, `python scan.py --station ${n}`),
  reply(`answer-${n}`, `Report for station ${n}. The station is open in both directions. The last train leaves for the city at midnight.`),
]).flat());

const LIVE = "Live fixture Gentian";
const live = chat(3, LIVE, [user("u1", "hi"), reply("e1", say("Hello."))]);
writeFileSync(join(live.cwd, "sum.test.mjs"), 'import test from "node:test"; test("adds", () => {});\n');
writeFileSync(join(live.cwd, "draw.mjs"), 'import { writeFileSync } from "node:fs"; writeFileSync("out/chart.svg", `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><circle r="4" cx="4" cy="4"/></svg>`);\n');

const webApp = await startWebApp({ base: BASE });
let browser;
try {
  browser = await launchBrowser();
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: SHOTS ? 2 : 1, isMobile: true, hasTouch: true });
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error).slice(0, 160)));
  const shot = async (name) => { if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: join(SHOTS, `${name}.png`) }); } };

  // The answers about files wait here until the measurement wants them.
  let holding = false;
  let paging = false, earlier;
  const held = new Map(), asked = [];
  await page.setRequestInterception(true);
  page.on("request", (request) => {
    if (paging && /\/api\/history.*[?&]before=/.test(request.url())) { earlier = request; return; }
    if (request.url().endsWith("/api/changed-files") && request.method() === "POST") {
      const { sessionPath, reply: id } = JSON.parse(request.postData());
      asked.push(`${sessionPath}#${id}`);
      if (holding) { held.set(id, request); return; }
    }
    void request.continue();
  });
  const until = async (what, met, timeout = 20_000) => {
    const end = Date.now() + timeout;
    for (;;) {
      const value = await met();
      if (value) return value;
      if (Date.now() > end) { check(what, false, "timed out"); return null; }
      await wait(50);
    }
  };
  const openChat = async (needle) => {
    await showSessionsList(page);
    await page.waitForFunction((n) => [...document.querySelectorAll("[data-testid='session-row']")].some((row) => row.textContent.includes(n)), { timeout: 20_000 }, needle);
    await page.evaluate((n) => [...document.querySelectorAll("[data-testid='session-row']")].find((row) => row.textContent.includes(n)).click(), needle);
    await page.waitForSelector("[data-testid='composer-input']", { timeout: 20_000 });
  };
  /**
   * Where each paragraph on screen is in every frame while `change` happens and for a second after: the farthest any moved, in px.
   * Only what is on screen before counts, whichever side of the change it is on.
   */
  const movement = async (change) => {
    await page.evaluate(() => {
      const view = document.querySelector(".chat-scroll").getBoundingClientRect();
      const lines = [...document.querySelectorAll("[data-testid='chat-message'] p, [data-testid='turn-footer']")]
        .filter((line) => { const { top, bottom } = line.getBoundingClientRect(); return bottom > view.top && top < view.bottom; });
      const first = lines.map((line) => line.getBoundingClientRect().top);
      const seen = window.movement = { lines: lines.length, frames: 0, most: 0, on: true };
      requestAnimationFrame(function frame() {
        seen.frames += 1;
        lines.forEach((line, index) => { seen.most = Math.max(seen.most, line.isConnected ? Math.abs(line.getBoundingClientRect().top - first[index]) : Infinity); });
        if (seen.on) requestAnimationFrame(frame);
      });
    });
    await change();
    await wait(1_000);
    return page.evaluate(() => { window.movement.on = false; return window.movement; });
  };
  const still = (name, { lines, frames, most }) => check(name, lines > 0 && frames > 10 && most <= 0.5, `${most} px over ${frames} frames, ${lines} lines`);
  const files = () => page.evaluate(() => [...document.querySelectorAll("[data-testid='made-file']")].map((row) => row.textContent));
  const checks = () => page.evaluate(() => [...document.querySelectorAll("[data-testid='turn-checks']")].map((line) => line.textContent));
  /** The chat as it stays: all it asked for has been answered, but for the two answers that are held, and nothing moves. */
  const settled = async () => {
    await page.waitForSelector(".chat-scroll:not(.opacity-0)");
    await page.waitForNetworkIdle({ idleTime: 300, concurrency: 2, timeout: 5_000 }).catch(() => undefined);
    await atRest(page);
  };

  await openPairedPage(page, webApp.url, TOKEN, { waitUntil: "domcontentloaded" });

  // ── files nobody named, arriving under a reader at the end ────────────────
  holding = true;
  await openChat(MADE);
  await until("the last reply's files are asked for once it is on screen", () => held.has("e2"));
  await settled();
  check("nothing is claimed before the computer has said so", (await files()).length === 0);
  check("the reader is at the end", await page.evaluate(() => { const view = document.querySelector(".chat-scroll"); return view.scrollHeight - view.scrollTop - view.clientHeight < 2; }));
  await shot("waiting");
  still("nothing moves for a reader at the end when a file arrives", await movement(async () => {
    held.get("e2").continue();
    await until("the file a script made is listed", async () => (await files()).length === 1);
  }));
  check("and says how it was found", (await files())[0]?.startsWith("week-2.pngChanged by a command · "), (await files()).join(" | "));
  await shot("file");

  // ── the same for a reader further up, between two replies ─────────────────
  await until("the reply before it asks as well", () => held.has("e1"));
  await page.evaluate(() => document.querySelectorAll("[data-testid='turn-footer']")[0].scrollIntoView({ block: "center" }));
  await settled();
  still("nothing moves for a reader between two replies when a file arrives above", await movement(async () => {
    held.get("e1").continue();
    await until("the first reply lists its own file", async () => (await files()).length === 2);
  }));
  check("each file is under the reply whose command ran at that time", (await files())[0]?.startsWith("week-1.png"), (await files()).join(" | "));
  await shot("between");

  // ── what was checked ──────────────────────────────────────────────────────
  check("a turn that changed no code and checked nothing says nothing, the other says what failed", (await checks()).join() === "1 of 3 checks failed", (await checks()).join());
  await page.evaluate(() => document.querySelector("[data-testid='turn-checks-toggle']").scrollIntoView({ block: "center" }));
  await atRest(page);
  await page.click("[data-testid='turn-checks-toggle']");
  await page.waitForSelector("[data-testid='turn-check']", { timeout: 5_000 });
  const rows = await page.evaluate(() => [...document.querySelectorAll("[data-testid='turn-check']")].map((row) => row.textContent));
  check("each check is there with how its last run ended, also behind a pipe", rows.join(" | ") === "npm testFailed · exit 1 | npm run lintPassed | npm testPassed · in web", rows.join(" | "));
  await shot("checks");
  await page.evaluate(() => document.querySelector("[data-testid='turn-check'] button").click());
  check("a tap shows what it printed", await page.waitForFunction(() => /3 failed/.test(document.querySelector("[data-testid='turn-check'] [data-testid='tool-detail']")?.textContent ?? ""), { timeout: 5_000 }).then(() => true, () => false));
  await shot("check-output");

  // ── the next visit, and a turn longer than a page ─────────────────────────
  holding = false;
  const before = asked.length;
  await openChat(LONG);
  await page.waitForFunction(() => [...document.querySelectorAll("[data-testid='chat-message'] p")].some((line) => line.textContent.startsWith("Refactored.")), { timeout: 20_000 });
  check("a check above the page the chat opened on is found", await page.waitForFunction(() => document.querySelector("[data-testid='turn-checks']")?.textContent === "1 check failed", { timeout: 20_000 }).then(() => true, () => false), (await checks()).join());
  await openChat(MADE);
  await until("the files are there again", async () => (await files()).length > 0);
  // A reply asks once it has been near for DWELL_MS, 250 ms (under-reply.ts).
  await wait(600);
  check("the folder is looked through once for each reply", asked.slice(before).every((one) => !one.startsWith(made.path)), asked.join(" "));

  // Leave part way through a page once the computer has said that the
  // folder is empty. Measure both sides of the space, not just the anchor.
  await openChat(SCANS);
  await until("the computer was asked about the script", () => asked.some(one => one.endsWith("#answer-2")));
  await settled();
  const spread = () => page.evaluate(() => ["answer-2", "ask-3"].map(id =>
    Math.round(document.querySelector(`[data-entry-id="${id}"]`).getBoundingClientRect().top)));
  await page.mouse.move(197, 416);
  await page.mouse.wheel({ deltaY: -105 });
  await page.waitForFunction(() => {
    const s = document.querySelector(".chat-scroll");
    return s.scrollHeight - s.clientHeight - s.scrollTop > 90;
  });
  await atRest(page);
  const was = await spread();
  await openChat(MADE);
  await settled();
  await openChat(SCANS);
  await settled();
  const now = await spread();
  check("the reply and the next question both keep their places on return",
    was.every((y, i) => y > 60 && y < 660 && Math.abs(y - now[i]) <= 2), `${was} then ${now} px`);
  check("an empty folder still claims no file", (await files()).length === 0);

  // Only the last few calls fit on the first page. Open a result, then
  // let the phone find the beginning of the same run above it.
  paging = true;
  await openChat(PAGED);
  const title = '.chat-scroll:not(.opacity-0) [data-testid="turn-work-title"]';
  await page.waitForSelector(title, { visible: true });
  await page.evaluate(() => { document.querySelector('.chat-scroll').scrollTop = 1; });
  await until("a request for the start of the run", () => earlier);
  await atRest(page);
  await page.tap(title);
  const step = '[data-testid="tool-row"]';
  await page.waitForSelector(step, { visible: true });
  await atRest(page);
  await page.tap(step);
  const result = '[data-testid="work-step-detail"]';
  await page.waitForSelector(result, { visible: true });
  await atRest(page);
  const seen = await page.$eval(result, el => el.textContent);
  const line = '[data-entry-id="report"] p';
  const top = () => page.$eval(line, el => Math.round(el.getBoundingClientRect().top));
  const start = await top();
  paging = false;
  await earlier.continue();
  await page.waitForSelector('[data-entry-id="begin"]');
  await atRest(page);
  const end = await top();
  const kept = await page.evaluate((selector, text) => document.querySelector(selector)?.textContent === text, result, seen);
  check("the open result stays open when the rest of its run arrives", kept, `first line of the reply ${start} to ${end} px`);
  check("the reply below it stays in place", Math.abs(end - start) <= 1, `${start} to ${end} px`);
  if (kept) {
    await page.tap('[data-testid="work-more"]');
    await page.waitForFunction(() => document.querySelector('[data-testid="work-steps"]')?.textContent.includes('src/0'));
    check("the earlier commands are available without closing the result", await page.$eval(result, el => el.textContent) === seen);
  }

  // ── a real turn, whose end the reader watches ─────────────────────────────
  await openChat(LIVE);
  await settled();
  const rpc = (command, params) => fetch(`${BASE}/api/rpc`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify({ sessionPath: live.path, command, params }) }).then((r) => r.json());
  const model = await testModel({ base: BASE, token: TOKEN, sessionPath: live.path });
  await rpc("set_model", { provider: model.provider, modelId: model.id });
  holding = true;
  held.clear();
  await page.focus("[data-testid='composer-input']");
  await page.keyboard.type("Use the bash tool to run `node --test sum.test.mjs | tail -2; node draw.mjs`");
  await page.click("[data-testid='composer-send-btn']");
  await until("the real turn ends and asks for its files", () => held.size > 0, 90_000);
  // The view glides to the end of the new reply first.
  await page.waitForFunction(() => {
    const view = document.querySelector(".chat-scroll"), key = `${view.scrollTop} of ${view.scrollHeight}`;
    const frames = window.glide?.key === key && view.scrollHeight - view.scrollTop - view.clientHeight < 2 ? window.glide.frames + 1 : 0;
    window.glide = { key, frames };
    return frames >= 15;
  }, { timeout: 10_000, polling: "raf" });
  await atRest(page);
  check("the real check behind a pipe is known", (await checks()).at(-1) === "1 check passed", (await checks()).join());
  still("nothing moves when the files of a turn that just ended arrive", await movement(async () => {
    for (const request of held.values()) request.continue();
    await until("the file the real command drew is listed", async () => (await files()).some((file) => file.startsWith("chart.svg")));
  }));
  await shot("live");

  check("no page errors", pageErrors.length === 0, pageErrors[0] ?? "");
} catch (error) {
  check("suite ran to completion", false, String(error?.stack ?? error));
} finally {
  await browser?.close();
  webApp.stop();
}

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures);
