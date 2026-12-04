#!/usr/bin/env node
// A scripted loopback model uses the ask schema a real omp offers. Its next
// request must carry the exact answer from the phone, not just a daemon ack.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { chromium, loadPuppeteer } from "../lib/env.mjs";
import { openPairedPage } from "../lib/browser-pairing.mjs";

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: tmp,
  OMP_PULSE_TEST_SESSIONS: sessions, PI_CODING_AGENT_DIR: agentDir, OMP_PULSE_TEST_ASK_WIRE: expectedWire } = process.env;
assert(token && tmp && sessions === join(tmp, "data/omp/sessions") && agentDir === join(tmp, "agent")
  && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && new URL(base).port !== "7682", "run through e2e/run.sh e2e/browser/verify-ask-compat.mjs");
const model = { provider: "pulsefixture", id: "ask-test" };
const prompt = "Ask for the build name.";
const buildQuestion = "What should the build be called?";
const trackQuestion = "Which release track?";
const answer = "Orchid-42";
const confirmation = "Answer received by omp.";
const html = `<form>
  <input type="hidden" name="request" value="compatibility">
  <fieldset><legend>${trackQuestion}</legend>
    <label><input type="radio" name="track" value="stable" checked> Stable</label>
    <label><input type="radio" name="track" value="nightly"> Nightly</label>
  </fieldset>
  <label>${buildQuestion}<textarea name="build" required></textarea></label>
  <label>Replica count <input type="number" name="replicas" min="1" max="5" required></label>
</form>`;
const questions = [{ id: "build", question: buildQuestion, options: [{ label: "Default build" }] }];

let schema;
let toolResult;
let protocolError;
const provider = createServer(async (req, res) => {
  if (req.method !== "POST" || !req.url.endsWith("/chat/completions")) return res.writeHead(404).end();
  try {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { messages, tools } = JSON.parse(body);
    const last = messages.at(-1);
    const ask = tools?.find(t => t.function?.name === "ask")?.function;
    let delta, reason;
    if (last.role === "tool") {
      assert.equal(last.tool_call_id, "call_build", "the model must receive the running ask's tool result");
      toolResult = last.content;
      delta = { role: "assistant", content: confirmation };
      reason = "stop";
    } else if (!ask && !messages.some(m => typeof m.content === "string" && m.content.includes(prompt))) {
      // Some versions make a title request separate from the running turn.
      delta = { role: "assistant", content: "Build name" };
      reason = "stop";
    } else {
      assert(ask, "rpc-ui session did not offer the ask tool");
      const { properties } = ask.parameters;
      schema = properties.html ? "html" : "questions";
      assert(properties[schema], "unknown ask schema");
      const args = schema === "html" ? { html } : { questions };
      delta = { role: "assistant", tool_calls: [{ index: 0, type: "function", id: "call_build",
        function: { name: "ask", arguments: JSON.stringify(args) } }] };
      reason = "tool_calls";
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const frame = (delta, finish_reason) => ({ id: "chatcmpl-pulse", object: "chat.completion.chunk", created: 1,
      model: model.id, choices: [{ index: 0, delta, finish_reason }] });
    for (const data of [frame(delta, null), frame({}, reason)]) res.write(`data: ${JSON.stringify(data)}\n\n`);
    res.end("data: [DONE]\n\n");
  } catch (error) {
    protocolError ??= error;
    res.writeHead(400).end(String(error));
  }
});

const dialog = '[data-testid="extension-dialog"]';
const testId = name => `${dialog} [data-testid="extension-dialog-${name}"]`;
const activeQuestion = `${dialog} [data-testid="ask-page"]:not([inert])`;
const waitText = (page, selector, text) => page.waitForFunction((selector, text) => {
  const element = document.querySelector(selector);
  return element?.checkVisibility() && element.innerText.includes(text);
}, {}, selector, text);
const pick = (page, selector, name, role) => page.locator(`${selector} ::-p-aria([name="${name}"][role="${role}"])`).click();
const click = (page, name) => page.locator(testId(name)).click();

async function answerFields(page) {
  await pick(page, dialog, "Nightly", "button");
  await waitText(page, `${dialog} [data-method="editor"]`, buildQuestion);
  await page.locator(testId("editor")).fill(answer);
  await click(page, "send");
  const numberField = `${dialog} [data-method="input"]`;
  await waitText(page, numberField, "Replica count");
  await page.locator(testId("input")).fill("9");
  await click(page, "send");
  // The older owner validates this field, then issues a fresh request.
  await waitText(page, numberField, "Must be at most 5");
  await page.locator(testId("input")).fill("3");
  await click(page, "send");
}

async function answerForm(page) {
  const field = `${activeQuestion} [data-testid="extension-dialog-ask-custom"]`;
  await pick(page, activeQuestion, "Nightly", "radio");
  await click(page, "next");
  await waitText(page, activeQuestion, buildQuestion);
  await page.locator(field).fill(answer);
  await click(page, "next");
  await waitText(page, activeQuestion, "Replica count");
  await page.locator(field).fill("9");
  await click(page, "next");
  // Here it is the daemon that refuses an invalid form, without reserving
  // the request or losing the other field values. Retry the same question.
  const submit = async () => {
    const [response] = await Promise.all([
      page.waitForResponse(res => res.url() === `${base}/api/panes/answer` && res.request().method() === "POST"),
      click(page, "submit"),
    ]);
    return response;
  };
  const refused = await submit();
  assert.equal(refused.status(), 400, "out-of-range form value must be correctable");
  await waitText(page, testId("error"), "must be at most 5");
  await page.locator(`${testId("review-item")} ::-p-text(Replica count)`).click();
  await page.locator(field).fill("3");
  await click(page, "next");
  const retried = await submit();
  assert.equal(retried.status(), 200, await retried.text());
  const requestId = response => JSON.parse(response.request().postData()).requestId;
  assert.equal(requestId(retried), requestId(refused), "a rejected value did not consume the native form");
}

const puppeteer = await loadPuppeteer();
await once(provider.listen(0, "127.0.0.1"), "listening");
let browser;
let stage = "configuring the loopback model";
try {
  writeFileSync(join(agentDir, "models.yml"), JSON.stringify({ providers: { [model.provider]: {
    baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, auth: "none", api: "openai-completions",
    models: [{ id: model.id, name: "Ask fixture", reasoning: false }],
  } } }));
  const project = join(tmp, "project");
  const dir = join(sessions, "--ask-fixture--");
  mkdirSync(project);
  mkdirSync(dir);
  const id = crypto.randomUUID(), timestamp = new Date().toISOString();
  const sessionPath = join(dir, `2026-10-15T01-00-00-000Z_${id}.jsonl`);
  const rows = [
    { type: "session", version: 3, id, timestamp, cwd: project, title: "Ask fixture" },
    { type: "title", title: "Ask fixture" },
    { type: "message", id: "u1", parentId: null, timestamp, message: { role: "user", content: "Check the build name.", timestamp: Date.now() } },
  ];
  writeFileSync(sessionPath, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const post = async (route, payload) => {
    const res = await fetch(base + route, { method: "POST", signal: AbortSignal.timeout(45_000),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ sessionPath, ...payload }) });
    const result = await res.json();
    assert(res.ok && result.ok, `${payload.command ?? route}: ${result.error ?? res.status}`);
    return result.data;
  };
  const rpc = (command, params = {}) => post("/api/rpc", { command, params });
  const checkModel = async () => {
    const { provider, id } = (await rpc("get_state")).model;
    assert.deepEqual({ provider, id }, model, "refusing to prompt without the loopback model");
  };
  await rpc("set_model", { provider: model.provider, modelId: model.id });
  await checkModel();
  assert((await rpc("get_model_mention_choices")).choices.some(c => c.selector === `${model.provider}/${model.id}`));
  assert((await rpc("get_prompt_config")).magicKeywords.some(k => k.word === "ultrathink"));
  assert.equal((await rpc("plan_mode", { enabled: true })).enabled, true);
  assert.equal((await rpc("plan_mode", { enabled: false })).enabled, false);
  await checkModel();

  stage = "opening the session on the phone viewport";
  browser = await puppeteer.launch({ headless: true, executablePath: chromium(), args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
  await openPairedPage(page, `${base}/app/#s=${encodeURIComponent(sessionPath)}`, token);
  await page.waitForSelector('[data-testid="composer-input"]', { visible: true });
  stage = "waiting for the real ask";
  await post("/api/prompt", { commandId: crypto.randomUUID(), text: prompt });
  await page.waitForSelector(dialog, { visible: true });
  const method = () => page.$eval(`${dialog} [data-method]`, el => el.dataset.method);
  const initialMethod = await method();
  // Both a legacy question-list and a modern native form use the phone's ask
  // sheet. Only the native form offered `html` to the model in the first place.
  const wire = schema === "questions" && initialMethod === "ask" ? "questions"
    : schema === "html" && initialMethod === "select" ? "fields"
    : schema === "html" && initialMethod === "ask" ? "form" : null;
  assert(wire, `unknown ask protocol: ${schema} tool schema, ${initialMethod} dialog`);
  if (expectedWire) assert.equal(wire, expectedWire);
  const first = wire === "questions" ? buildQuestion : trackQuestion;
  await waitText(page, dialog, first);
  stage = `replaying ${wire} after reload`;
  page.once("dialog", d => void d.accept());
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitText(page, dialog, first);
  assert.equal(await method(), initialMethod);

  stage = `submitting ${wire} and resuming the turn`;
  if (wire === "questions") {
    await click(page, "ask-other");
    await page.locator(testId("ask-custom")).fill(answer);
    await click(page, "submit");
  } else if (wire === "fields") {
    await answerFields(page);
  } else {
    await answerForm(page);
  }
  await waitText(page, "body", confirmation);
  const text = typeof toolResult === "string" ? toolResult
    : toolResult?.filter(c => c.type === "text").map(c => c.text).join("\n");
  assert.equal(typeof text, "string", "the next model request must contain omp's tool result");
  if (wire === "questions") {
    assert(text.includes(answer), text);
  } else {
    const data = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
    assert.deepEqual(data, { request: "compatibility", track: "nightly", build: answer, replicas: 3 });
  }
  await page.waitForSelector(dialog, { hidden: true });
  console.log(`ok ${wire}: ask replayed, exact answers reached omp, and the turn closed the sheet`);
} catch (error) {
  throw new Error(`Failed while ${stage}`, { cause: protocolError ?? error });
} finally {
  await browser?.close();
  provider.closeAllConnections();
  await new Promise(resolve => provider.close(resolve));
}
