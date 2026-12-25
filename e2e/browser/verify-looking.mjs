#!/usr/bin/env node
// Looking at a chat starts no agent; tapping the message box does.
//
// The words that omp gives a colour ("ultrathink") were asked of the chat's own agent, so opening a chat started one:
// 116 of the 157 agents of two days, each about 500 MB with the whole conversation read in, one of six places taken,
// and the phone waiting 1 to 8 s for the answer. What an agent says about its project is now kept, and answers for the
// chats that have none.
//
// Chats of four projects are opened as a reader does it, before and after an agent has run there. Counted by the daemon.
//
//   e2e/run.sh e2e/browser/verify-looking.mjs
//
// Exit code = number of failures.

import { execFileSync } from "child_process";
import { mkdirSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import { launchBrowser, startWebApp } from "../lib/env.mjs";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { showSessionsList } from "../lib/chat-nav.mjs";
import { atRest, until } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: BASE, OMP_PULSE_TEST_TOKEN: TOKEN, OMP_PULSE_TEST_SESSIONS: SESSIONS, OMP_PULSE_TEST_TMP: TMP, OMP_PULSE_TEST_DAEMON_PID: DAEMON } = process.env;
if (!BASE || !TOKEN || !SESSIONS || !TMP || !DAEMON) {
  console.error("run through e2e/run.sh e2e/browser/verify-looking.mjs");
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

const PROJECTS = 4, EACH = 2;
const chats = [];
for (let project = 0; project < PROJECTS; project++) {
  const cwd = join(TMP, `looking-${project}`);
  const dir = join(SESSIONS, `-looking-${project}`);
  mkdirSync(cwd, { recursive: true });
  mkdirSync(dir, { recursive: true });
  for (let chat = 0; chat < EACH; chat++) {
    const n = project * EACH + chat;
    const id = `019ff4d0-0000-7000-8000-0000000000${(16 + n).toString(16)}`;
    const title = `Looking ${"ABCDEFGH"[n]}`;
    const file = join(dir, `2026-08-20T12-30-0${n}-000Z_${id}.jsonl`);
    writeFileSync(file, [
      { type: "session", version: 3, id, timestamp: "2026-08-20T12:30:00.000Z", cwd, title },
      { type: "message", id: "a1", parentId: null, timestamp: "2026-08-20T12:30:01.000Z", message: { role: "user", content: [{ type: "text", text: `ultrathink about ${title}` }] } },
      { type: "message", id: "a2", parentId: "a1", timestamp: "2026-08-20T12:30:02.000Z", message: { role: "assistant", content: [{ type: "text", text: `Thought about ${title}.` }] } },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    const when = new Date(Date.now() - (n + 2) * 60_000);
    utimesSync(file, when, when);
    chats.push({ title, file });
  }
}

const status = () => fetch(`${BASE}/api/status`, { headers: { Authorization: `Bearer ${TOKEN}` } }).then((r) => r.json());
// For a chat (`child_spawn`), or only to ask it something (`catalogue_fetched`).
const started = async () => {
  const { counters = {} } = (await status()).metrics;
  return { chat: counters.child_spawn ?? 0, asked: counters.catalogue_fetched ?? 0 };
};

const browser = await launchBrowser();
const webApp = await startWebApp({ base: BASE });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  const answers = [];
  page.on("requestfinished", (request) => {
    if (!request.url().endsWith("/api/rpc") || !request.postData()?.includes("get_prompt_config")) return;
    const timing = request.response().timing();
    answers.push({ chat: JSON.parse(request.postData()).sessionPath, ms: timing.receiveHeadersEnd - timing.sendStart });
  });
  // The home asks which models there are. That is no look at a chat, and it fell into the count or not by chance.
  const home = page.waitForResponse((response) => response.url().includes("/api/omp/models"), { timeout: 60_000 });
  await openPairedPage(page, webApp.url, TOKEN, { waitUntil: "domcontentloaded" });
  await home;

  const look = async ({ title, file }) => {
    const before = answers.length;
    await showSessionsList(page);
    const row = await page.waitForFunction((name) =>
      Array.from(document.querySelectorAll("[data-testid='session-row']")).find((r) => r.textContent.includes(name)), { timeout: 20_000 }, title);
    await atRest(page);
    await row.evaluate((r) => r.click());
    await page.waitForFunction((name) => Array.from(document.querySelectorAll("[data-testid='chat-message']")).some((m) => m.textContent.includes(`Thought about ${name}`)), { timeout: 20_000 }, title);
    await until(`the answer about ${title}`, () => answers.slice(before).some((answer) => answer.chat === file), { timeout: 60_000 });
    const coloured = await page.waitForSelector("[data-testid='chat-message'] [data-magic-keyword='ultrathink']", { timeout: 5_000 }).then(() => true, () => false);
    await atRest(page);
    return coloured;
  };
  const round = async (which) => {
    const from = await started(), first = answers.length;
    let coloured = 0;
    for (const chat of which) coloured += Number(await look(chat));
    const to = await started();
    const ms = answers.slice(first).map((a) => a.ms).sort((a, b) => a - b);
    const agents = (await status()).child_stats;
    const result = { looks: which.length, forChats: to.chat - from.chat, toAsk: to.asked - from.asked, coloured, medianMs: Number(ms[ms.length >> 1].toFixed(1)), slowestMs: Number(ms.at(-1).toFixed(1)), running: agents.alive, runningMb: agents.rss_mb };
    console.log(`      ${JSON.stringify(result)}`);
    return result;
  };

  console.log("first look at every project");
  const first = await round(chats);
  check("no look starts a chat's agent", first.forChats === 0, `${first.forChats} for ${first.looks} looks`);
  check("a project never seen before is asked about once at most", first.toAsk <= PROJECTS, `${first.toAsk} for ${PROJECTS} projects`);
  check("the word has its colour in every chat", first.coloured === chats.length, `${first.coloured} of ${chats.length}`);

  console.log("tapping the message box");
  await look(chats[0]);
  const resting = await started();
  await page.tap("[data-testid='composer-input']");
  const woken = await until("the tapped chat's agent", async () => (await started()).chat > resting.chat, { timeout: 60_000 }).catch(() => false);
  check("a tap on the message box starts the agent of that chat", woken && (await started()).chat === resting.chat + 1);
  await page.evaluate(() => document.activeElement?.blur());
  await until("the agents to be at rest", async () => (await status()).busyWork === false, { timeout: 30_000 });

  // The agent said its commands as it started. Once it is gone, nobody else is started to say them again.
  for (const pid of execFileSync("pgrep", ["-P", DAEMON], { encoding: "utf8" }).split("\n").filter(Boolean)) process.kill(Number(pid), "SIGTERM");
  await until("every agent to be gone", async () => (await status()).children === 0, { timeout: 30_000 });
  console.log("second look, after an agent has run");
  const second = await round([...chats].reverse());
  check("a second look starts nothing at all", second.forChats === 0 && second.toAsk === 0, `${second.forChats} for chats, ${second.toAsk} to ask`);
  check("the word still has its colour in every chat", second.coloured === chats.length, `${second.coloured} of ${chats.length}`);
} finally {
  webApp.stop();
  await browser.close();
}
process.exit(failures);
