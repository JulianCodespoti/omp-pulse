#!/usr/bin/env node
// One reader sees a reply start. Kill that omp while it is writing, have
// another run a shell command, then compare with a reader opening the file.
import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { launchBrowser } from "../lib/env.mjs";
import { chatOn } from "../lib/second-daemon.mjs";
import { atRest, until } from "../lib/wait.mjs";

// Only signal a process we can prove is this harness's child, in the test project.
if (process.platform !== "linux") {
  console.log("skip: /proc is needed to check the writer before stopping it");
  process.exit(0);
}
const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_SESSIONS: sessions,
  OMP_PULSE_TEST_TMP: scratch, PI_CODING_AGENT_DIR: agent, OMP_PULSE_TEST_DAEMON_PID: daemon } = process.env;
assert(scratch && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && new URL(base).port !== "7682" && token
  && sessions === join(scratch, "data", "omp", "sessions") && agent === join(scratch, "agent") && Number(daemon) > 1,
"run through e2e/run.sh with the local scripted model");
const sessionPath = chatOn({ sessions, scratch }, "A reply cut short", 2);
const records = () => readFileSync(sessionPath, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(row => row.type === "message");
const browsers = [], posts = [];
async function api(route, data) {
  const response = await fetch(`${base}/api/${route}`, {
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...data ? { method: "POST", body: JSON.stringify({ sessionPath, ...data }) } : {},
  });
  assert(response.ok, `${route}: ${response.status}`);
  return response.json();
}
const owner = async () => (await api("sessions")).sessions.find(row => row.path === sessionPath)?.sessionState?.owner;
const writer = async () => {
  const current = await owner();
  return current?.kind === "child" && current.pid;
};
async function phone() {
  const browser = await launchBrowser();
  browsers.push(browser);
  const page = await browser.newPage();
  await page.setViewport({ width: 393, height: 880, isMobile: true, hasTouch: true });
  page.on("request", req => {
    if (new URL(req.url()).pathname === "/api/prompt" && req.method() === "POST") posts.push(JSON.parse(req.postData()).sessionPath);
  });
  await openPairedPage(page, `${base}/app/#s=${encodeURIComponent(sessionPath)}`, token, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('.chat-scroll [data-entry-id="a0000002"]');
  await atRest(page);
  return page;
}
const onScreen = page => page.$eval(".chat-scroll", chat => ({
  partial: [...chat.querySelectorAll('[data-testid="reply-text"]')].some(el => el.textContent.replace(/\s/g, "").includes("12345")),
  shell: chat.innerText.includes("CEDAR184"),
  rows: [...chat.querySelectorAll('[data-testid="chat-message"]')].map(el => el.dataset.entryId || "local"),
}));

try {
  await api("rpc", { command: "set_model", params: { provider: "pulsefixture", modelId: "scripted" } });
  const { model } = (await api("rpc", { command: "get_state", params: {} })).data;
  assert.equal(`${model.provider}/${model.id}`, "pulsefixture/scripted");
  const pid = await until("first writer", writer);
  const warm = await phone();
  await warm.click('[data-testid="composer-input"]');
  await warm.keyboard.sendCharacter("Count from 1 to 300, one number per line. Nothing else.");
  const button = await warm.waitForSelector('[data-testid="composer-send-btn"]:enabled');
  await button.evaluate(el => el.click());
  await until("first words on the first phone", async () => (await onScreen(warm)).partial);
  assert.equal(records().at(-1).message.role, "user", "the reply was not saved yet");
  assert.equal(await writer(), pid);
  assert(Number.isInteger(pid) && pid > 1);
  assert.equal(realpathSync(`/proc/${pid}/cwd`), realpathSync(join(scratch, "shop")));
  assert.equal(readFileSync(`/proc/${pid}/status`, "utf8").match(/^PPid:\s+(\d+)/m)?.[1], daemon);
  process.kill(pid, "SIGKILL");
  await until("first writer retired", async () => (await owner())?.kind === "none");
  assert.match((await api("bash", { command: "printf CEDAR184" })).result.output, /CEDAR184/);
  assert.notEqual(await until("replacement writer", writer), pid);
  await until("shell result saved", () => records().at(-1).message.role === "bashExecution");
  await until("shell result on the first phone", async () => (await onScreen(warm)).shell);
  const cold = await phone();
  await until("shell result on the second phone", async () => (await onScreen(cold)).shell);
  await atRest(warm);
  await atRest(cold);
  const first = await onScreen(warm), second = await onScreen(cold);
  console.log({ first, second, posts: posts.length, file: records().map(row => row.message.role) });
  assert.deepEqual(posts, [sessionPath]);
  assert.deepEqual(second, { partial: false, shell: true, rows: records().map(row => row.id) });
  assert.deepEqual(first, second, "the first phone still shows the dead writer's reply below the new command");
} finally {
  await Promise.all(browsers.map(browser => browser.close()));
}
