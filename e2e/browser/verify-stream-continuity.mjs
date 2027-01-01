#!/usr/bin/env node
// Hold a real rpc-ui turn between tokens. Neither a second viewer nor the
// original viewer returning via the drawer may depend on the next token.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { launchBrowser } from "../lib/env.mjs";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { chooseInChatMenu } from "../lib/chat-nav.mjs";
import { recordPainted, takePainted } from "../lib/painted.mjs";

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: tmp,
  OMP_PULSE_TEST_SESSIONS: sessions, PI_CODING_AGENT_DIR: agentDir } = process.env;
assert(token && tmp && sessions === join(tmp, "data/omp/sessions") && agentDir === join(tmp, "agent")
  && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && new URL(base).port !== "7682", "run through e2e/run.sh e2e/browser/verify-stream-continuity.mjs");
const model = { provider: "pulsefixture", id: "resume-test" };
const prefix = "Amber checks are running. I will compare the build report with the expected result.";
const suffix = " I found a file to check.";
const answer = "Jade: the file check is complete. "
  + Array.from({ length: 25 }, (_, i) => `The retry limit for task ${i + 1} was respected.`).join(" ");
const resume = Promise.withResolvers();
const read = Promise.withResolvers();
const finish = Promise.withResolvers();
const settled = Promise.withResolvers();
const predict = Promise.withResolvers();
const suggestion = "Compare the retry limits with those in the previous build report.";
let predictions = 0;
let prompts = 0;
const provider = createServer(async (req, res) => {
  if (req.method !== "POST" || !req.url.endsWith("/chat/completions")) return res.writeHead(404).end();
  let body = "";
  for await (const chunk of req) body += chunk;
  const { messages, tools } = JSON.parse(body);
  const main = tools?.some(t => t.function?.name === "read") && JSON.stringify(messages).includes("SILVER-PROBE-42");
  const hasResult = messages.at(-1)?.role === "tool";
  const part = main ? hasResult ? 2 : 1 : 0;
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const frame = (delta, reason = null) => res.write(`data: ${JSON.stringify({
    id: `chatcmpl-probe-${part}`, object: "chat.completion.chunk", created: 1, model: model.id,
    choices: [{ index: 0, delta, finish_reason: reason }],
  })}\n\n`);
  if (JSON.stringify(messages.at(-1)).includes("NO_PREDICTION")) {
    predictions++;
    await predict.promise;
    frame({ role: "assistant", content: suggestion });
    frame({}, "stop");
  } else if (!main) {
    frame({ role: "assistant", content: "Stream continuity fixture" });
    frame({}, "stop");
  } else if (!hasResult && ++prompts === 1) {
    frame({ role: "assistant", reasoning_content: "Check the saved report before comparing the build results." });
    frame({ content: prefix });
    await resume.promise;
    frame({ content: suffix });
    await read.promise;
    frame({ tool_calls: [{ index: 0, id: "check", type: "function", function: {
      name: "read", arguments: JSON.stringify({ path: "report.txt" }),
    } }] });
    frame({}, "tool_calls");
  } else {
    frame({ role: "assistant", content: answer });
    await finish.promise;
    frame({}, "stop");
    settled.resolve();
  }
  res.end("data: [DONE]\n\n");
});
await once(provider.listen(0, "127.0.0.1"), "listening");
let browser;
try {
  const config = join(agentDir, "config.yml");
  writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), composer: { predictions: true } }));
  writeFileSync(join(agentDir, "models.yml"), JSON.stringify({ providers: { [model.provider]: {
    baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, auth: "none", api: "openai-completions",
    models: [{ id: model.id, name: "Stream continuity fixture", reasoning: false }],
  } } }));
  const project = join(tmp, "project");
  const dir = join(sessions, "--resume-fixture--");
  mkdirSync(project);
  mkdirSync(dir);
  const id = crypto.randomUUID(), timestamp = new Date().toISOString();
  const sessionPath = join(dir, `2026-10-15T01-00-00-000Z_${id}.jsonl`);
  const rows = [
    { type: "session", version: 3, id, timestamp, cwd: project, title: "Stream continuity fixture" },
    { type: "message", id: "u1", parentId: null, timestamp, message: { role: "user", content: "Check the build name.", timestamp: Date.now() } },
  ];
  writeFileSync(sessionPath, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const post = async (route, payload) => {
    const res = await fetch(base + route, { method: "POST", signal: AbortSignal.timeout(45_000),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ sessionPath, ...payload }) });
    const result = await res.json();
    assert(res.ok && result.ok, `${payload.command ?? route}: ${res.status}`);
    return result.data;
  };
  const rpc = (command, params = {}) => post("/api/rpc", { command, params });
  const checkModel = async () => {
    const { provider, id } = (await rpc("get_state")).model;
    assert.deepEqual({ provider, id }, model, "refusing to prompt without the loopback model");
  };
  await rpc("set_model", { provider: model.provider, modelId: model.id });
  await checkModel();
  writeFileSync(join(project, "report.txt"), "Test result: green.\n");
  browser = await launchBrowser();
  const open = async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(10_000);
    await page.setViewport({ width: 411, height: 891, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true });
    await openPairedPage(page, `${base}/app/#s=${encodeURIComponent(sessionPath)}`, token, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('.chat-scroll:not(.opacity-0) [data-testid="chat-message"]', { visible: true });
    return page;
  };
  const find = (page, text) => page.waitForFunction(expected => {
    const rows = [...document.querySelectorAll('.chat-scroll:not(.opacity-0) [data-testid="reply-text"]')];
    const matching = rows.filter(node => node.textContent.includes(expected));
    return matching.length === 1 && matching[0];
  }, {}, text);
  const first = await open();
  await checkModel();
  const prompt = post("/api/prompt", { commandId: crypto.randomUUID(), text: "SILVER-PROBE-42. Read the local report.txt." });
  await find(first, prefix);
  const second = await open();
  await find(second, prefix);
  await first.bringToFront();
  await chooseInChatMenu(first, "session-new-chat");
  await first.waitForSelector('.chat-scroll', { hidden: true });
  // The outgoing screen still covers Home during the navigation animation.
  const menu = '[data-screen="home"]:not([inert]) [data-testid="new-session-menu"]';
  await first.waitForSelector(menu, { visible: true });
  await first.$eval(menu, el => el.click());
  const row = '[data-testid="session-switcher"][data-open] [data-testid="session-row"]';
  await first.waitForSelector(row, { visible: true });
  // Keep the model paused. A reply that has already rendered here should
  // be readable on its first frame back, not behind a transparent scroller
  // until two more samples agree on its height. A stream may never do that.
  await first.$eval(row, (el, expected) => {
    el.click();
    requestAnimationFrame(function look() {
      const chat = document.querySelector(".chat-scroll");
      if (!chat?.textContent.includes(expected)) return requestAnimationFrame(look);
      window.__firstLive = {
        opacity: getComputedStyle(chat).opacity,
        outline: !!document.querySelector('[data-testid="chat-opening-skeleton"]'),
      };
    });
  }, prefix);
  const before = await find(first, prefix);
  const firstFrame = await (await first.waitForFunction(() => window.__firstLive)).jsonValue();
  console.log("First frame with the live reply on return:", firstFrame);
  assert.ok(firstFrame.outline || firstFrame.opacity === "1", "a rendered reply is not hidden on a blank screen");
  resume.resolve();
  await find(first, prefix + suffix);
  read.resolve();
  const final = await find(first, answer);

  // The phone is following with the editor focused. At the end of
  // the turn Steer / Queue goes and the reply's Copy button takes its place.
  // Count the frames in between too: one of them used the old editor height.
  const input = '[data-testid="composer-input"]';
  const modes = '[data-testid="send-mode"]';
  await recordPainted(first);
  await first.waitForFunction(() => window.__painted.length >= 4 && window.__painted.slice(-4).every(f => f.shown && Math.abs(f.distance) <= 1));
  await takePainted(first);

  // The model is waiting. Only the space taken by the editor and the
  // tabs can change. Watch every paint, not just the settled bottom.
  const change = async (action, focused) => {
    await action();
    await first.waitForSelector(modes, focused ? { visible: true } : { hidden: true });
    await first.waitForFunction(hidden => document.documentElement.hasAttribute("data-keyboard-active") === hidden, {}, focused);
    const now = await first.evaluate(() => performance.now());
    await first.waitForFunction(t => window.__painted.filter(f => f.time > t).length >= 4, {}, now);
    return (await takePainted(first)).filter(f => f.shown).map(f => f.distance);
  };
  // Padding follows the editor. Inheriting its changing height right down
  // to the text made Chromium recalculate styles across the whole history.
  const clearance = () => first.$eval(".chat-scroll > :first-child", content => ({
    padding: parseFloat(getComputedStyle(content).paddingBottom),
    reply: getComputedStyle(content.querySelector('[data-testid="reply-text"]')).getPropertyValue("--composer-height"),
  }));
  const compactEditor = await clearance();
  const opening = await change(() => first.tap(input), true);
  const tallEditor = await clearance();
  console.log("Editor clearance on focus:", compactEditor, tallEditor);
  const closing = await change(() => first.$eval(input, el => el.blur()), false);
  // Also reach the end between focus and the frame which hides the tabs.
  // The old test occasionally hit this order and waited forever at -55.
  const again = await change(() => first.$eval(input, el => {
    el.focus();
    queueMicrotask(() => {
      const chat = document.querySelector(".chat-scroll");
      chat.scrollTop = chat.scrollHeight;
    });
  }), true);
  console.log("Live end at focus, blur and focus at the bottom (px):", opening.join(", "), "/", closing.join(", "), "/", again.join(", "));
  for (const paints of [opening, closing, again]) {
    assert.ok(paints.length >= 4 && paints.every(px => Math.abs(px) <= 2), "the live reply stays against the editor as focus changes");
  }
  finish.resolve();
  await Promise.all([prompt, settled.promise]);
  assert.ok(tallEditor.padding > compactEditor.padding, "the transcript makes room for the editor");
  assert.equal(tallEditor.reply, compactEditor.reply, "changing the editor height leaves the text styles alone");
  await first.waitForSelector('[data-testid="turn-copy"]', { visible: true });
  await first.waitForSelector(modes, { hidden: true });
  await first.waitForFunction(() => window.__painted.length >= 4 && window.__painted.slice(-3).every(f => Math.abs(f.distance) <= 1));
  // The suggestion can arrive after the footer settles. Its inline hint
  // wraps onto another line on some phones. Count that first paint as well.
  const compact = await first.$eval(input, node => node.getBoundingClientRect().height);
  predict.resolve();
  const ghost = '[data-testid="composer-reply-ghost"]';
  await first.waitForSelector(ghost, { visible: true });
  await first.waitForSelector('[data-testid="composer-reply-hint"]', { visible: true });
  assert.ok(await first.$eval(input, (node, height) => node.getBoundingClientRect().height > height, compact), "the prediction wraps in the focused editor");
  const wrapped = await first.evaluate(() => performance.now());
  await first.waitForFunction(since => window.__painted.filter(f => f.time > since).length >= 3, {}, wrapped);
  const gaps = (await takePainted(first)).filter(f => f.shown).map(f => f.distance);
  console.log("End of the reply relative to the editor (px):", gaps.join(", "));
  assert.ok(gaps.length && gaps.every(px => Math.abs(px) <= 2), "the reply stays against the editor as the turn ends");
  await first.waitForFunction(() => !document.querySelector('[data-testid="composer-stop"]'));
  await first.waitForFunction(() => [...document.querySelectorAll('.chat-scroll [data-entry-id]')]
    .some(el => el.textContent.includes("Jade: the file check is complete.")));
  const intact = await first.evaluate((a, b) => {
    const replies = [...document.querySelectorAll('.chat-scroll [data-testid="reply-text"]')];
    return a.isConnected && b.isConnected && ["Amber", "Jade"].every(word => replies.filter(el => el.textContent.includes(word)).length === 1);
  }, before, final);
  assert.ok(intact, "a live reply was duplicated or replaced on commit");
  assert.equal(await first.$eval(`${ghost} span`, node => node.textContent), suggestion);
  const placement = await first.evaluate((sel, field) => {
    const ghost = document.querySelector(sel).getBoundingClientRect();
    const box = document.querySelector(field).getBoundingClientRect();
    return Math.abs(box.left - ghost.left) <= 1 && Math.abs(box.top - ghost.top) <= 1
      && Math.abs(box.height - ghost.height) <= 1;
  }, ghost, input);
  assert.ok(placement, "the reply must occupy the editor, not a separate row");
  // The centre of a wrapped prediction can hit the Accept button. Tap
  // the first line of the field itself, as distinct from accepting it.
  const point = await first.$eval(input, node => {
    const { left, top } = node.getBoundingClientRect();
    return { x: left + 10, y: top + 17 };
  });
  await first.touchscreen.tap(point.x, point.y);
  await first.waitForSelector('[data-testid="composer-reply-hint"]', { visible: true });
  assert.equal(await first.$eval(input, node => node.value), "", "focus must not accept the prediction");
  // IME commitText uses insertText without a normal desktop keydown.
  await first.keyboard.sendCharacter(" ");
  await first.waitForFunction((sel, expected) => document.querySelector(sel)?.value === expected, {}, input, suggestion);
  assert.equal(await first.$eval(input, node => document.activeElement === node), true);
  await first.keyboard.type(" Please.");
  assert.equal(await first.$eval(input, node => node.value), `${suggestion} Please.`);
  await first.waitForSelector(ghost, { hidden: true });
  // The first-use Space tip is gone. Keep the actual reply accessible on a
  // touchscreen, with a draft already in the field, even after a cold open.
  const own = "Check Windows as well.";
  const picker = '[data-testid="composer-replies"]';
  const option = '[data-testid="composer-reply-choice"]';
  await first.keyboard.down("Control");
  await first.keyboard.press("a");
  await first.keyboard.up("Control");
  await first.keyboard.sendCharacter(own);
  await first.waitForFunction((sel, text) => document.querySelector(sel)?.value === text, {}, input, own);
  await first.waitForSelector(picker, { visible: true });
  await chooseInChatMenu(first, "session-new-chat");
  await first.waitForSelector(menu, { visible: true });
  assert.equal(await first.$(picker), null);
  await first.$eval(menu, el => el.click());
  await first.waitForSelector(row, { visible: true });
  await first.$eval(row, el => el.click());
  await first.waitForSelector(picker, { visible: true });
  assert.equal(await first.$eval(input, node => node.value), own);
  await first.reload({ waitUntil: "domcontentloaded" });
  await first.waitForSelector(picker, { visible: true });
  await first.tap(input);
  await first.tap(picker);
  await first.waitForSelector(option, { visible: true });
  assert.equal(await first.$eval(option, node => node.textContent), suggestion);
  assert.ok(await first.$eval(option, node => node.closest('[role="menu"]').getBoundingClientRect().bottom <=
    document.querySelector('[data-testid="composer-card"]').getBoundingClientRect().top), 'the choices do not cover the draft');
  assert.equal(await first.$eval(input, node => node.value), own);
  await first.tap(option);
  await first.waitForFunction((sel, text) => document.querySelector(sel)?.value === text, {}, input, `${own}\n\n${suggestion}`);
  await first.waitForSelector(option, { hidden: true });
  assert.equal(await first.$eval(input, node => document.activeElement === node), true);
  await first.keyboard.down("Control");
  await first.keyboard.press("a");
  await first.keyboard.up("Control");
  await first.keyboard.press("Backspace");
  await first.waitForSelector(ghost, {visible:true});
  assert.equal(await first.$eval(`${ghost} span`, node => node.textContent), suggestion);
  console.log("ok: touch recall after typing, chat switch, reload and deletion; no extra prediction or send");
  assert.equal(predictions, 1, "two viewers must not generate two predictions");
  assert.equal(prompts, 1);
  console.log("ok: paused joins, drawer return, tool execution and finalisation preserve the live replies");
} finally {
  resume.resolve(); read.resolve(); finish.resolve(); predict.resolve();
  await browser?.close();
  provider.closeAllConnections();
  provider.close();
}
