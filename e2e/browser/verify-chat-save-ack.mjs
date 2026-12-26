#!/usr/bin/env node
// Kill the phone as the send reaches disk. The old draft can be the same
// words, or an earlier version with the last key not saved yet.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { launchBrowser } from "../lib/env.mjs";
import { chatOn } from "../lib/second-daemon.mjs";
import { readSessionEntries } from "../lib/session-file.mjs";
import { atRest, until } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: scratch,
  OMP_PULSE_TEST_SESSIONS: sessions, PI_CODING_AGENT_DIR: agent } = process.env;
assert(token && scratch && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && new URL(base).port !== "7682"
  && agent === join(scratch, "agent") && sessions === join(scratch, "data", "omp", "sessions")
  && JSON.parse(readFileSync(join(agent, "config.yml"), "utf8")).modelRoles.default === "pulsefixture/scripted",
"run through e2e/run.sh with the scripted model");
const input = '[data-testid="composer-input"]', send = '[data-testid="composer-send-btn"]:enabled';
const files = ["North jetty", "South jetty"].map((title, i) => chatOn({ sessions, scratch }, title, 2 + i));
const rows = file => (readSessionEntries(file) ?? []).filter(row => row.type === "message" && ["user", "assistant"].includes(row.message.role));
const posts = [], errors = [];
const browser = await launchBrowser();
async function open(context, file) {
  const page = await context.newPage();
  await page.setViewport({ width: 393, height: 880, isMobile: true, hasTouch: true });
  page.on("pageerror", error => errors.push(error.name));
  page.on("request", r => {
    if (new URL(r.url()).pathname !== "/api/prompt" || r.method() !== "POST") return;
    const { commandId, sessionPath, text } = JSON.parse(r.postData());
    posts.push({ commandId, sessionPath, text });
  });
  await openPairedPage(page, `${base}/app/#s=${encodeURIComponent(file)}`, token, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('.chat-scroll [data-entry-id="a0000002"]');
  await page.waitForSelector(input);
  await atRest(page);
  return page;
}
async function agree(page, file) {
  const ids = rows(file).map(row => row.id);
  await page.waitForFunction(last => document.querySelector(`.chat-scroll [data-entry-id="${last}"]`), {}, ids.at(-1));
  await atRest(page);
  assert.deepEqual(await page.$$eval('.chat-scroll [data-testid="chat-message"]', nodes => nodes.map(node => node.dataset.entryId)), ids);
}
async function shot(i, suffix) {
  const file = files[i], typed = `Reply with exactly: BAY${i}35`, sent = typed + suffix;
  const phone = await browser.createBrowserContext();
  const seen = await open(await browser.createBrowserContext(), file);
  const page = await open(phone, file);
  await page.click(input); await page.keyboard.sendCharacter(typed);
  await page.waitForFunction(text => Object.keys(localStorage).some(key => key.startsWith("omp-draft:") && localStorage.getItem(key) === text), {}, typed);
  await page.waitForSelector(send);
  await page.evaluate((button, sent, suffix) => {
    const request = navigator.locks.request.bind(navigator.locks);
    navigator.locks.request = async (name, ...args) => {
      const result = await request(name, ...args);
      if (name.startsWith("omp-pulse-outbox:") && result?.state === "saved" && result.text === sent) {
        window.committed = true;
        await new Promise(() => {});
      }
      return result;
    };
    if (suffix) document.execCommand("insertText", false, suffix);
    document.querySelector(button).click();
  }, send, sent, suffix);
  await page.waitForFunction(() => window.committed);
  await page.close();
  const local = () => posts.filter(post => post.sessionPath === file);
  assert.equal(local().length, 0);
  // Opening a different conversation first must not take the draft or the send.
  const away = await open(phone, files[1 - i]);
  assert.equal(await away.$eval(input, el => el.value), "");
  await until("first answer", () => rows(file).length === 4 && rows(file).at(-1).message.role === "assistant", { timeout: 30_000 });
  await away.close();
  const back = await open(phone, file);
  await agree(back, file);
  const draft = await back.$eval(input, el => el.value);
  if (draft && await back.$(send)) {
    await back.$eval(send, el => el.click());
    await until("answer to the offered draft", () => rows(file).length === 6 && rows(file).at(-1).message.role === "assistant");
  }
  await agree(back, file); await agree(seen, file);
  assert.equal(local()[0].text, sent);
  await back.close(); await seen.close();
  return { offered: !!draft, posts: local().length, ids: new Set(local().map(r => r.commandId)).size, rows: rows(file).length };
}
try {
  const result = [await shot(0, ""), await shot(1, "7")];
  console.log(result, { errors });
  assert.deepEqual(result, files.map(() => ({ offered: false, posts: 1, ids: 1, rows: 4 })));
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
