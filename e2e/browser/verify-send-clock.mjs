#!/usr/bin/env node
// A phone corrects its clock while the first send waits for the link. A
// second device is watching, and the last tap is in a different chat.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { showSessionsList } from "../lib/chat-nav.mjs";
import { launchBrowser } from "../lib/env.mjs";
import { chatOn } from "../lib/second-daemon.mjs";
import { atRest, until } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: scratch,
  OMP_PULSE_TEST_SESSIONS: sessions, PI_CODING_AGENT_DIR: agent } = process.env;
assert(token && scratch && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && new URL(base).port !== "7682"
  && agent === join(scratch, "agent") && sessions === join(scratch, "data", "omp", "sessions"), "run through e2e/run.sh with the scripted model");
const titles = ["Across the bay", "At the station"], replies = ["We got there.", "We are waiting."];
const chats = titles.map((name, i) => chatOn({ sessions, scratch }, name, 2 + i, replies[i]));
const prompts = ["ORANGE81", "BLUE65", "PINK53", "GREEN69"].map(word => `Reply with exactly: ${word}`);
const posts = [], errors = [], ids = new Set();
const input = '[data-testid="composer-input"]', rows = '.chat-scroll [data-testid="chat-message"], [data-testid="queued-message"], [data-testid="queued-earlier-summary"], [data-testid="queued-delivered-summary"]';
function saved(file) {
  return readFileSync(file, "utf8").split("\n").slice(0, -1).map(line => JSON.parse(line))
    .filter(row => row.type === "message" && ["user", "assistant"].includes(row.message.role));
}
function written() {
  return chats.map(file => saved(file).filter(row => row.message.role === "user").slice(1).map(({ message: { content } }) =>
    1 + prompts.indexOf(typeof content === "string" ? content : content.map(part => part.text ?? "").join(""))));
}
const browser = await launchBrowser();
async function phone() {
  const page = await (await browser.createBrowserContext()).newPage();
  await page.setViewport({ width: 393, height: 880, isMobile: true, hasTouch: true });
  page.on("request", r => {
    if (new URL(r.url()).pathname !== "/api/prompt" || r.method() !== "POST") return;
    const { commandId, sessionPath, text } = JSON.parse(r.postData());
    posts.push([chats.indexOf(sessionPath), 1 + prompts.indexOf(text)]);
    ids.add(commandId);
  });
  page.on("pageerror", error => errors.push(error.name));
  await openPairedPage(page, `${base}/app/#s=${encodeURIComponent(chats[0])}`, token, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('.chat-scroll [data-entry-id="a0000002"]');
  await atRest(page);
  return page;
}
async function switchTo(page, i) {
  await showSessionsList(page);
  const row = await page.waitForFunction(title => [...document.querySelectorAll('[data-testid="session-switcher"][data-open] [data-testid="session-row"]')]
    .find(item => item.textContent.includes(title)), {}, titles[i]);
  await row.evaluate(el => el.click());
  await page.waitForFunction(text => document.querySelector('.chat-scroll')?.textContent.includes(text), {}, replies[i]);
  await atRest(page);
}
async function send(page, i) {
  await page.click(input);
  await page.keyboard.sendCharacter(prompts[i - 1]);
  const button = await page.waitForSelector('[data-testid="composer-send-btn"]:enabled');
  await button.evaluate(el => el.click());
  await page.waitForFunction(sel => document.querySelector(sel)?.value === "", {}, input);
}
async function compare(page, i) {
  await page.bringToFront();
  const actual = () => page.$$eval(rows, elements => elements.map(el => el.dataset.entryId ?? el.dataset.testid));
  const expected = saved(chats[i]).map(row => row.id);
  await until("all saved messages in file order, no echo or waiting chip", async () => JSON.stringify(await actual()) === JSON.stringify(expected)).catch(() => {});
  await atRest(page);
  assert.deepEqual(await actual(), expected);
}
try {
  for (const sessionPath of chats) {
    const rpc = async (command, params = {}) => {
      const response = await fetch(`${base}/api/rpc`, {
        method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ sessionPath, command, params }),
      });
      assert(response.ok, `${command}: ${response.status}`);
      const result = await response.json();
      assert(result.ok, command);
      return result.data;
    };
    await rpc("set_model", { provider: "pulsefixture", modelId: "scripted" });
    const { model } = await rpc("get_state");
    assert.equal(`${model.provider}/${model.id}`, "pulsefixture/scripted");
  }
  const observer = await phone(), sender = await phone();
  await sender.evaluate(() => {
    const fetch = window.fetch;
    window.fetch = async (input, init) => {
      if (!window.release && init?.method === "POST" && new URL(input.url ?? input, location.href).pathname === "/api/prompt") {
        await new Promise(resolve => { window.release = resolve; });
      }
      return fetch(input, init);
    };
    window.savedNow = Date.now;
  });
  await send(sender, 1);
  await sender.waitForFunction(() => !!window.release);
  // Stay below the 60 s lease on the first request: only the order of
  // the next taps is at issue, not recovery of an abandoned upload.
  await sender.evaluate(() => { Date.now = () => window.savedNow() + 20_000; });
  await send(sender, 2);
  await sender.evaluate(() => { Date.now = window.savedNow; });
  await send(sender, 3);
  await switchTo(sender, 1);
  await send(sender, 4);
  assert.equal(posts.length, 0);
  await sender.evaluate(() => window.release());
  await until("four commands", () => posts.length >= 4, { timeout: 25_000 });
  await until("four user messages", () => written().flat().length >= 4, { timeout: 25_000 }).catch(() => {});
  console.log({ posts, file: written(), commands: ids.size, errors });
  assert.deepEqual(posts, [[0, 1], [0, 2], [0, 3], [1, 4]]);
  assert.equal(ids.size, 4);
  assert.deepEqual(written(), [[1, 2, 3], [4]]);
  await until("both replies saved", () => chats.every(file => saved(file).at(-1).message.role === "assistant"));
  await compare(sender, 1);
  await compare(observer, 0);
  await switchTo(observer, 1);
  await compare(observer, 1);
  await sender.bringToFront();
  await switchTo(sender, 0);
  await compare(sender, 0);
  assert.deepEqual(written(), [[1, 2, 3], [4]]);
  assert.equal(posts.length, 4);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
