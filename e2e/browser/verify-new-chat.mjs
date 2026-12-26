#!/usr/bin/env node
// A new chat is on screen with its first message at once, whatever the computer
// is doing, and its agent is the one that omp would have started for it.
//
// Starting one used to wait for a whole omp to boot, for its model to be set and
// for the message to be taken in: 0.9 to 10.6 s on the owner's phone between the
// tap on Send and the chat (telemetry, December 2026). With every agent busy it
// was refused.
//
// Runs under e2e/with-test-daemon.sh with real omp children, answered by the
// scripted model. Exit code = number of failures.

import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { chooseInChatMenu, showSessionsList } from "../lib/chat-nav.mjs";
import { launchBrowser, startWebApp } from "../lib/env.mjs";
import { readSessionEntries } from "../lib/session-file.mjs";
import { atRest, until } from "../lib/wait.mjs";

const BASE = process.env.OMP_PULSE_TEST_BASE;
const TOKEN = process.env.OMP_PULSE_TEST_TOKEN;
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
if (!BASE || !TOKEN || !AGENT_DIR) {
  console.error("run through e2e/with-test-daemon.sh --scripted-model");
  process.exit(2);
}

/** What the tap on Send may take until the message is drawn in its chat. On a laptop with nothing else to do it takes 45 ms, on one tenth of it 300, and it was 2,000. */
const ON_SCREEN_MS = 500;
/** And until its agent has it: 130 ms, and 1,000. */
const WITH_AGENT_MS = 1_500;

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures++;
};

// A person's default model has an effort of its own as a rule. omp forgets it for a file that it is told to open.
const config = join(AGENT_DIR, "config.yml");
writeFileSync(config, JSON.stringify({
  ...JSON.parse(readFileSync(config, "utf8")),
  modelRoles: { default: "pulsefixture/claude-opus-4-5:high", smol: "pulsefixture/scripted" },
}));

const api = async (path, body) => {
  const response = await fetch(`${BASE}/api/${path}`, {
    method: body ? "POST" : "GET", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
  const reply = await response.json();
  if (!response.ok) throw new Error(`${path}: ${JSON.stringify(reply)}`);
  return reply;
};
const counter = async (name) => (await api("status")).metrics.counters[name] ?? 0;

function answeredSession(file) {
  const entries = readSessionEntries(file);
  const answer = entries?.find(({ message }) => message?.role === "assistant")?.message;
  if (answer) return { answer, entries };
}

/** The state of a chat that omp makes by itself, without Pulse. */
async function madeByOmp(cwd) {
  const omp = spawn(process.env.OMP_BIN || "omp", ["--mode", "rpc-ui", "--cwd", cwd, "--no-title"], { stdio: ["pipe", "pipe", "ignore"] });
  try {
    const lines = createInterface({ input: omp.stdout }), waiting = new Map();
    lines.on("line", (line) => {
      try {
        const frame = JSON.parse(line);
        if (frame.type === "response") waiting.get(frame.id)?.(frame);
      } catch { /* Not a frame. */ }
    });
    const call = (type, params = {}) => new Promise((resolve, reject) => {
      waiting.set(type, (frame) => frame.success ? resolve(frame.data) : reject(new Error(`omp ${type}: ${frame.error}`)));
      omp.stdin.write(`${JSON.stringify({ id: type, type, ...params })}\n`);
    });
    await call("negotiate_protocol", { protocolVersion: 2 });
    await call("new_session");
    return await call("get_state");
  } finally {
    omp.kill();
  }
}
/** What the person can tell two chats apart by, before anything is said in them. An omp before 19 reports no configured level. */
const settings = ({ model, thinkingLevel, configuredThinkingLevel = thinkingLevel, steeringMode, followUpMode, interruptMode, autoCompactionEnabled, messageCount, queuedMessageCount, planMode, goal, loop }) =>
  JSON.stringify({ model: model && `${model.provider}/${model.id}`, thinkingLevel, configuredThinkingLevel, steeringMode, followUpMode, interruptMode, autoCompactionEnabled, messageCount, queuedMessageCount, planMode, goal, loop });

const cwd = process.env.HOME;
const webApp = await startWebApp({ base: BASE });
const browser = await launchBrowser();
const page = await browser.newPage();
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
const pageErrors = [];
page.on("pageerror", (error) => pageErrors.push(String(error).slice(0, 200)));
const HOME = "[data-screen='home']:not([inert])";

const { cap } = (await api("status")).child_stats, answeredAt = [];
/** The agent of a chat is left alone in its first 5 s (`MIN_CHILD_LIFETIME_MS`). Nobody begins chats faster than there are slots, but this does. */
const roomForAnother = () => until("a slot", () => answeredAt.length < cap || Date.now() - answeredAt.at(-cap) > 5_500);

/** The new chat's message box, focused. */
async function beginWriting() {
  await atRest(page);
  if (!(await page.$(`${HOME} [data-testid='new-session-input']`))) {
    await chooseInChatMenu(page, "session-new-chat");
    await page.waitForSelector(`${HOME} [data-testid='new-session-input']`);
  }
  await atRest(page);
  await page.click("[data-testid='new-session-input']");
}

/** Taps Send. Resolves to when that was, when `said` was drawn in its chat, in ms from the tap, and the path of that chat. */
async function send(said) {
  await page.waitForSelector(`${HOME} [data-testid='new-session-send']:enabled`);
  const [at, shown] = await page.evaluate((said) => new Promise((resolve, reject) => {
    const tapped = performance.now(), at = Date.now();
    const look = () => {
      const now = performance.now() - tapped;
      const turn = [...document.querySelectorAll("[data-screen='chat']:not([inert]) [data-user-turn]")].find((node) => node.textContent.includes(said));
      const box = turn?.getBoundingClientRect();
      if (box?.height > 0 && box.top < innerHeight && turn.checkVisibility({ opacityProperty: true })) resolve([at, Math.round(now)]);
      else if (now > 30_000) reject(new Error("the chat never showed its message"));
      else requestAnimationFrame(look);
    };
    document.querySelector("[data-screen='home'] [data-testid='new-session-send']").click();
    requestAnimationFrame(look);
  }), said);
  return { at, shown, chat: decodeURIComponent(await page.evaluate(() => /#s=(.+)$/.exec(location.hash)[1])) };
}
const drawn = (text) => page.waitForFunction((text) => document.querySelector("[data-screen='chat']:not([inert])")?.textContent.includes(text), { timeout: 30_000 }, text);

try {
  // 1. Pulse names the chat and writes its first line. For omp that must be a new chat like its own.
  const { sessionPath } = await api("new", { cwd });
  const ours = (await api("rpc", { sessionPath, command: "get_state", params: {} })).data;
  const theirs = await madeByOmp(cwd);
  check("a new chat is to omp what one of its own is", settings(ours) === settings(theirs), `${settings(ours)} | ${settings(theirs)}`);
  check("that is the default model at its own effort", ours.model.id === "claude-opus-4-5" && ours.thinkingLevel === "high", settings(ours));
  check("omp knows the chat by the name that the phone was given", sessionPath.endsWith(`_${ours.sessionId}.jsonl`) && ours.sessionFile === sessionPath, `${ours.sessionId} ${ours.sessionFile}`);

  // 2. A chosen model is there before the first turn.
  const chosen = (await api("new", { cwd, start: { model: { provider: "pulsefixture", id: "claude-sonnet-4-5" }, thinkingLevel: "low" } })).sessionPath;
  await api("prompt", { commandId: crypto.randomUUID(), sessionPath: chosen, text: "Reply with exactly: chosen" });
  const { answer: first, entries: initial } = await until("its answer", () => answeredSession(chosen));
  answeredAt.push(Date.now(), Date.now());
  const level = initial.findLast((entry) => entry.type === "thinking_level_change")?.thinkingLevel;
  check("the first turn runs on the model and the effort that were chosen", first.model === "claude-sonnet-4-5" && level === "low", `${first.model} ${level}`);

  // 3. On the phone, a few times: from the second one on the app has its parts loaded.
  await openPairedPage(page, webApp.url, TOKEN, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-testid='new-session-screen'], [data-testid='session-actions']", { timeout: 30_000 });
  const times = [], had = [];
  // The last two are sent while the agent is still starting, by somebody who is quick.
  for (const [word, awaited] of Object.entries({ one: "ready", two: "ready", three: "ready", four: "started", five: "started" })) {
    const [spares, ready, used] = [await counter("child_spare"), await counter("child_spare_ready"), await counter("child_spare_used")];
    await roomForAnother();
    await beginWriting();
    const said = `Reply with exactly: ${word}-back`;
    await page.keyboard.type(said);
    await until(`an agent to be ${awaited} for it`, async () => awaited === "ready" ? await counter("child_spare_ready") > ready : await counter("child_spare") > spares);
    const { at, shown, chat } = await send(said);
    times.push(shown);
    const { entries } = await until("the answer", () => answeredSession(chat));
    answeredAt.push(Date.now());
    had.push(Date.parse(entries.find(({ message }) => message?.role === "user").timestamp) - at);
    await drawn(`${word}-back`);
    const [started, taken] = [await counter("child_spare") - spares, await counter("child_spare_used") - used];
    if (started !== 1 || taken !== 1) check("one agent starts while the message is written, and answers it", false, `${started} started, ${taken} taken`);
  }
  const usual = (all) => all.slice(1).sort((a, b) => a - b)[1];
  check("the chat is on screen with its message at once", usual(times) <= ON_SCREEN_MS, `${times.join(", ")} ms`);
  check("and its agent has the message soon after", usual(had) <= WITH_AGENT_MS, `${had.join(", ")} ms`);

  // 4. Nothing of that waits for the computer: the same without any connection to it.
  const before = await counter("child_spare");
  await roomForAnother();
  await beginWriting();
  const said = "Reply with exactly: reconnected";
  await page.keyboard.type(said);
  await until("the computer to have named the chat", async () => await counter("child_spare") > before);
  await atRest(page);
  await page.setOfflineMode(true);
  const { shown, chat } = await send(said);
  check("it is without a connection too", shown <= 2 * ON_SCREEN_MS, `${shown} ms`);
  check("and the computer has nothing of it yet", !existsSync(chat));
  await page.setOfflineMode(false);
  await drawn("reconnected");
  const { entries: reconnected } = await until("the message to arrive", () => answeredSession(chat), { timeout: 30_000 });
  answeredAt.push(Date.now());
  check("the message goes out with the connection back, once", reconnected.filter(({ message }) => message?.role === "user").length === 1);

  // 5. Somebody writes, and thinks better of it.
  const folder = dirname(chat), chats = readdirSync(folder).filter((name) => name.endsWith(".jsonl")).length;
  const spares = await counter("child_spare");
  await roomForAnother();
  await beginWriting();
  await page.keyboard.type("No");
  await until("an agent for it", async () => await counter("child_spare") > spares);
  for (const _ of "No") await page.keyboard.press("Backspace");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-testid='new-session-screen'], [data-testid='session-actions']", { timeout: 30_000 });
  check("a chat nobody began leaves nothing behind", readdirSync(folder).filter((name) => name.endsWith(".jsonl")).length === chats);

  // 6. Every agent is at work: the message waits in its chat, which can be left and found again.
  const atWork = await Promise.all(Array.from({ length: cap }, async () => {
    const { sessionPath } = await api("new", { cwd });
    await api("prompt", { commandId: crypto.randomUUID(), sessionPath, text: "Count from 1 to 1000, one number per line. Nothing else." });
    return sessionPath;
  }));
  // One of them can have to wait for the agent of an earlier chat.
  const isRunning = (sessionPath) => api("rpc", { sessionPath, command: "get_state", params: {} }).then(({ data }) => data.isStreaming, () => false);
  await until("every agent to be at work", async () => (await Promise.all(atWork.map(isRunning))).every(Boolean), { timeout: 30_000, every: 250 });
  await beginWriting();
  const held = "Reply with exactly: patience";
  await page.keyboard.type(held);
  const waiting = await send(held);
  check("with every agent at work the chat opens all the same", waiting.shown <= 2 * ON_SCREEN_MS, `${waiting.shown} ms`);
  await drawn("Waiting for an agent");
  await beginWriting();
  await showSessionsList(page);
  const row = `[data-testid='session-switcher'][data-open] [data-testid='session-row'][data-session-path='${waiting.chat}']`;
  const listed = await page.waitForSelector(row, { timeout: 10_000 }).then((found) => found.evaluate((node) => node.textContent), () => "");
  check("a chat whose message waits is in the list, by its words", listed.includes(held), listed);
  await api("abort", { sessionPath: atWork[0] });
  const { answer: reply } = await until("an agent for it", () => answeredSession(waiting.chat), { timeout: 40_000 });
  check("and is answered once an agent is free", reply.content.some(({ text }) => text === "patience"), JSON.stringify(reply.content));
  check("no page errors", pageErrors.length === 0, pageErrors.join("; "));
} catch (error) {
  check("the suite runs to its end", false, String(error.stack ?? error).slice(0, 600));
} finally {
  await browser.close();
  await webApp.stop?.();
}
process.exit(failures);
