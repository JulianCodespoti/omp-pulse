#!/usr/bin/env node
// The phone is killed after its outbox commits the first send, but before
// Home hears about it. On the next visit, try any draft it still offers.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { launchBrowser } from "../lib/env.mjs";
import { readSessionEntries } from "../lib/session-file.mjs";
import { atRest, until } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: scratch,
  OMP_PULSE_TEST_SESSIONS: sessions, PI_CODING_AGENT_DIR: agent } = process.env;
assert(token && scratch && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && new URL(base).port !== "7682"
  && agent === join(scratch, "agent") && sessions === join(scratch, "data", "omp", "sessions")
  && JSON.parse(readFileSync(join(agent, "config.yml"), "utf8")).modelRoles.default === "pulsefixture/scripted",
"run through e2e/run.sh with the scripted model");
const home = '[data-screen="home"]:not([inert])';
const input = `${home} [data-testid="new-session-input"]`;
const send = `${home} [data-testid="new-session-send"]:enabled`;
const prompt = "Reply with exactly: ECHO271";
const browser = await launchBrowser();
const posts = [], errors = [];
async function open(context, route) {
  const page = await context.newPage();
  await page.setViewport({ width: 393, height: 880, isMobile: true, hasTouch: true });
  page.on("pageerror", error => errors.push(error.name));
  page.on("request", r => {
    if (new URL(r.url()).pathname !== "/api/prompt" || r.method() !== "POST") return;
    const { commandId, sessionPath } = JSON.parse(r.postData());
    posts.push({ commandId, sessionPath });
  });
  await openPairedPage(page, `${base}/app/#${route}`, token, { waitUntil: "domcontentloaded" });
  return page;
}
function saved(file) {
  assert(resolve(file).startsWith(resolve(sessions) + sep));
  return (readSessionEntries(file) ?? []).filter(row => row.type === "message" && ["user", "assistant"].includes(row.message.role));
}
try {
  const phone = await browser.createBrowserContext();
  const page = await open(phone, "new=1");
  await page.waitForSelector(input); await atRest(page);
  await page.click(input); await page.keyboard.sendCharacter(prompt);
  await page.waitForSelector(send);
  await page.evaluate((button, prompt) => {
    const request = navigator.locks.request.bind(navigator.locks);
    navigator.locks.request = async (name, ...args) => {
      const result = await request(name, ...args);
      if (name.startsWith("omp-pulse-outbox:") && result?.state === "saved" && result.text === prompt) {
        window.committed = result.sessionPath;
        await new Promise(() => {});
      }
      return result;
    };
    document.querySelector(button).click();
  }, send, prompt);
  const file = await (await page.waitForFunction(() => window.committed)).jsonValue();
  await page.close();
  assert.equal(posts.length, 0, "saved locally, not yet sent");

  const again = await open(phone, "new=1");
  await again.waitForSelector(`${input}:enabled`); await atRest(again);
  const offered = await again.$eval(input, field => field.value) === prompt && !!await again.$(send);
  if (offered) await again.$eval(send, button => button.click());
  await until("the first reply", () => saved(file).some(row => row.message.role === "assistant"), { timeout: 30_000 });
  if (offered) await until("the retry", () => posts.length >= 2);
  const files = new Set([file, ...posts.map(post => post.sessionPath)]);
  for (const path of files) await until("reply", () => saved(path).some(row => row.message.role === "assistant"));
  const outcome = { offered, posts: posts.length, commands: new Set(posts.map(post => post.commandId)).size,
    files: files.size, copies: [...files].flatMap(saved).filter(row => row.message.role === "user").length, errors };
  console.log(outcome);
  assert.deepEqual(outcome, { offered: false, posts: 1, commands: 1, files: 1, copies: 1, errors: [] });
  const route = `s=${encodeURIComponent(file)}`;
  const other = await open(await browser.createBrowserContext(), route);
  const expected = saved(file).map(row => row.id);
  for (const client of [other, await open(phone, route)]) {
    await client.waitForFunction(ids => ids.every(id => document.querySelector(`.chat-scroll [data-entry-id="${id}"]`)), {}, expected);
    assert.deepEqual(await client.$$eval('.chat-scroll [data-testid="chat-message"]', rows => rows.map(row => row.dataset.entryId)), expected);
  }

  // An ordinary successful send. Cleanup has to precede opening the chat,
  // but the cleared form used to flash and slide away instead of the draft.
  const fresh = await open(await browser.createBrowserContext(), "new=1");
  const viewport = height => fresh.setViewport({ width: 411, height, isMobile: true, hasTouch: true, deviceScaleFactor: 2.625 });
  await viewport(840);
  await fresh.waitForSelector(input);
  await atRest(fresh);
  await fresh.tap(input);
  await viewport(444);
  const lines = "Check the receipt and the discount.\n".repeat(8) + prompt;
  await fresh.keyboard.sendCharacter(lines);
  await fresh.waitForSelector(send);
  await atRest(fresh);
  const before = await fresh.$eval(input, node => {
    const transition = document.startViewTransition.bind(document);
    // Chromium has captured the outgoing page when it calls update. A
    // mutation before that capture need not make it into the picture.
    const picture = () => ({ height: node.clientHeight, letters: node.value.length,
      suggestions: !!document.querySelector('[aria-label="Suggestions"]') });
    document.startViewTransition = update => transition(() => {
      window.outgoing = picture();
      return update();
    });
    return picture();
  });
  await fresh.tap(send);
  await viewport(840);
  await fresh.waitForSelector("[data-user-turn]", { visible: true });
  await atRest(fresh);
  const outgoing = await fresh.evaluate(() => window.outgoing);
  console.log("New chat before Send and as the chat slides in:", before, outgoing);
  assert.equal(before.letters, lines.length);
  assert.deepEqual(outgoing, before, "the first prompt stays on screen until the chat takes its place");
  await openPairedPage(fresh, `${base}/app/#new=1`, token, { waitUntil: "domcontentloaded" });
  await fresh.waitForSelector(`${input}:enabled`);
  assert.equal(await fresh.$eval(input, node => node.value), "", "another new chat starts empty");
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
