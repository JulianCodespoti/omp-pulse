#!/usr/bin/env node
// A message taken back from omp must not reappear as a local "Queued"
// row for the rest of the turn. Hold the turn open, even on a slow machine.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { startDesktopOmp } from "../lib/desktop-omp.mjs";
import { launchBrowser } from "../lib/env.mjs";
import { chatOn } from "../lib/second-daemon.mjs";
import { atRest, until } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: tmp, OMP_PULSE_TEST_SESSIONS: sessions,
  OMP_PULSE_TEST_STATE_DIR: stateDir, PI_CODING_AGENT_DIR: agent } = process.env;
assert(tmp && token && sessions === join(tmp, "data", "omp", "sessions") && stateDir === join(tmp, "state") && agent === join(tmp, "agent")
  && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && new URL(base).port !== "7682", "use e2e/run.sh with the local model");
const model = { provider: "pulsefixture", id: "withdrawal" };
let finish;
const provider = createServer(async (req, res) => {
  if (req.method !== "POST" || !req.url.endsWith("/chat/completions")) return res.writeHead(404).end();
  let body = "";
  for await (const chunk of req) body += chunk;
  const { messages, tools } = JSON.parse(body);
  const prompt = tools?.length ? JSON.stringify(messages.findLast(m => m.role === "user")?.content) : "";
  const id = `chatcmpl-${crypto.randomUUID()}`;
  const frame = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk",
    created: 1, model: model.id, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  if (prompt?.includes("HOLD57")) {
    frame({ role: "assistant", content: "First half." });
    await finish.promise;
    frame({ content: " Second half." });
  } else frame({ role: "assistant", content: prompt?.includes("TWIN31") ? "One answer." : "Fixture ready." });
  frame({}, "stop");
  res.end("data: [DONE]\n\n");
});
const input = '[data-testid="composer-input"]', chip = '[data-testid="queued-message"][data-kind="followUp"]';
const prompt = "HOLD57", remote = "Removed by my neighbour", own = "Removed by me", twin = "TWIN31";
const browsers = [], observations = [];
async function send(page, text, queue = false) {
  await page.click(input);
  await page.keyboard.sendCharacter(text);
  if (queue) await page.locator('[data-testid="send-mode"] [data-value="queue"]').click();
  await page.click(input);
  const posted = page.waitForResponse(res => new URL(res.url()).pathname === "/api/prompt");
  await page.keyboard.press("Enter");
  assert.equal((await (await posted).json()).ok, true);
  await page.waitForFunction(s => document.querySelector(s)?.value === "", {}, input);
}
async function withdraw(page, edit = false, index = 0) {
  const answer = page.waitForResponse(r => new URL(r.url()).pathname === "/api/rpc" && JSON.parse(r.request().postData() ?? "null")?.command === "remove_queued_message");
  await page.$$eval(`${chip} summary`, (els, i) => { if (!els[i].parentElement.open) els[i].click(); }, index);
  await page.$$eval(`${chip} button[aria-label="${edit ? "Edit" : "Remove queued message"}"]`, (els, i) => els[i].click(), index);
  const { data } = await (await answer).json();
  assert.equal(data?.removed, true);
  return data.commandId;
}
async function exercise(owner, sessionPath) {
  finish = Promise.withResolvers();
  const posts = [];
  const phone = async browser => {
    const page = await browser.newPage();
    await page.setViewport({ width: 393, height: 880, isMobile: true, hasTouch: true });
    page.on("request", r => {
      if (new URL(r.url()).pathname === "/api/prompt" && r.method() === "POST") posts.push(JSON.parse(r.postData()));
    });
    await openPairedPage(page, `${base}/app/#s=${encodeURIComponent(sessionPath)}`, token, { waitUntil: "domcontentloaded" });
    await page.waitForSelector(input);
    await atRest(page);
    return page;
  };
  const pages = await Promise.all(browsers.map(phone));
  const [a, b] = pages;
  const both = fn => Promise.all(pages.map(fn));
  const held = count => both(p => p.waitForFunction((s, n) => document.querySelectorAll(s).length === n, {}, chip, count));
  const record = async (step, count) => {
    await held(count);
    await both(p => atRest(p));
    const extras = await both(p => p.evaluate(words => {
      const rows = document.querySelectorAll('[data-kind="outbox"], [data-testid="queued-delivered-summary"], .chat-scroll [data-testid="chat-message"]');
      return [...rows].filter(el => el.dataset.kind === "outbox" || el.dataset.testid === "queued-delivered-summary" || words.some(text => el.textContent.includes(text)))
        .map(el => el.querySelector('[role="status"]')?.textContent ?? el.dataset.testid);
    }, [remote, own, twin]));
    console.log(owner, step, "held", count, "extra", JSON.stringify(extras));
    observations.push(...extras.flat().map(text => `${owner} ${step}: ${text}`));
  };
  await send(b, prompt);
  await both(p => p.waitForFunction(() => document.querySelector(".chat-scroll")?.textContent.includes("First half.")));
  await send(a, remote, true);
  await held(1);
  const first = await withdraw(b);
  await record("other phone", 0);
  await send(a, own, true);
  await held(1);
  const second = await withdraw(a);
  await record("own phone", 0);
  await send(a, twin, true);
  await held(1);
  await send(b, twin, true);
  await held(2);
  // The sender misses Edit. Its copy is the first, the editor's is still queued.
  await a.close();
  const third = await withdraw(b, true);
  await b.waitForFunction((s, text) => document.querySelector(s)?.value === text, {}, input, twin);
  pages[0] = await phone(browsers[0]);
  await record("reopened", 1);
  assert.equal(await pages[0].$eval(input, el => el.value), "");
  assert.deepEqual([first, second, third], posts.slice(1, 4).map(p => p.commandId));
  if (owner === "child") {
    const receipt = async id => (await (await fetch(`${base}/api/receipts/${id}`, { headers: { Authorization: `Bearer ${token}` } })).json()).receipt;
    for (const id of [first, second, third]) {
      await until("the removal settled before the other turn ended", async () => (await receipt(id)).code === "queued_message_removed");
    }
    assert.equal((await receipt(posts[4].commandId)).state, "received");
  }
  // Neither reply reaches the editor. Only the item taken back for editing
  // belongs in the draft on the phone that next opens the chat.
  const discard = "Leave this out", edit = "Bring this back";
  await send(pages[0], discard, true);
  await held(2);
  await send(pages[0], edit, true);
  await held(3);
  await pages[0].close();
  await b.evaluate(() => {
    const send = window.fetch;
    window.fetch = async (input, init) => {
      const reply = await send(input, init);
      if (new URL(reply.url).pathname === "/api/rpc" && JSON.parse(init.body).command === "remove_queued_message") {
        return new Promise(() => {});
      }
      return reply;
    };
  });
  // Leave the retained twin, at index zero, in the queue throughout.
  for (const [index, editing] of [[5, false], [6, true]]) {
    assert.equal(await withdraw(b, editing, 1), posts[index].commandId);
    await b.waitForFunction((s, n) => document.querySelectorAll(s).length === n, {}, chip, 7 - index);
  }
  await b.close();
  pages[0] = await phone(browsers[0]);
  await pages[0].waitForFunction((s, word) => document.querySelector(s)?.value.includes(word), {}, input, edit);
  const draft = await pages[0].$eval(input, el => el.value);
  console.log(owner, "after losing both replies", { removed: draft.includes(discard), edited: draft.includes(edit) });
  if (draft !== edit) observations.push(`${owner}: Remove returned to the draft`);
  pages[1] = await phone(browsers[1]);
  await held(1);
  finish.resolve();
  const rows = () => readFileSync(sessionPath, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(row => row.type === "message" && ["assistant", "user"].includes(row.message.role));
  await until("the retained twin ran", () => JSON.stringify(rows().at(-1)?.message.content).includes("One answer."));
  await both(p => p.waitForFunction(() => document.querySelector(".chat-scroll")?.textContent.includes("One answer.") && !document.querySelector('[data-testid="composer-stop-btn"]')));
  const saved = rows();
  const words = text => saved.filter(row => JSON.stringify(row.message.content).includes(text)).length;
  assert.deepEqual([words(remote), words(own), words(twin), words("One answer.")], [0, 0, 1, 1]);
  assert.deepEqual([words(discard), words(edit)], [0, 0]);
  assert.deepEqual(posts.map(post => post.text), [prompt, remote, own, twin, twin, discard, edit]);
  assert(posts.every(post => post.sessionPath === sessionPath));
  await both(async p => {
    await until("both phones have the same saved messages", async () => (await p.$$('.chat-scroll [data-entry-id]')).length >= saved.length);
    assert.deepEqual(await p.$$eval('.chat-scroll [data-testid="chat-message"]', els => els.map(e => e.dataset.entryId)), saved.map(row => row.id));
    await p.close();
  });
}
await once(provider.listen(0, "127.0.0.1"), "listening");
let desktop;
try {
  writeFileSync(join(agent, "models.yml"), JSON.stringify({ providers: { [model.provider]: {
    baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, auth: "none", api: "openai-completions",
    models: [{ id: model.id, name: "Queue fixture", reasoning: false }],
  } } }));
  const sessionPath = chatOn({ sessions, scratch: tmp }, "A held reply", 1);
  const rpc = async (command, params = {}) => (await fetch(`${base}/api/rpc`, { method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ sessionPath, command, params }) })).json();
  assert((await rpc("set_model", { provider: model.provider, modelId: model.id })).ok);
  assert.equal((await rpc("get_state")).data?.model?.id, model.id);
  browsers.push(await launchBrowser(), await launchBrowser());
  await exercise("child", sessionPath);
  desktop = await startDesktopOmp({ tmp, stateDir, sessionDir: join(sessions, "-terminal"), model });
  await desktop.type("Start the test");
  await until("the terminal owner", () => desktop.ends() === 1, { timeout: 60000 });
  await exercise("terminal", desktop.sessionPath);
  assert.deepEqual(observations, [], "a withdrawn prompt still appears on the phone");
} finally {
  finish?.resolve();
  desktop?.stop();
  provider.close();
  await Promise.all(browsers.map(browser => browser.close()));
}
