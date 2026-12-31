#!/usr/bin/env node
// One Director for all computers: two real daemons, linked with the command line as a person
// does it. Director on the first is told of the chats of both and writes to one on the other;
// the other's page leads to Director and back; and once it takes the credential back, Director
// sees nothing of it and it has a Director of its own again.
//
// The Android app, which holds the pages of both computers, is stood in for: it only takes
// somebody from one page to the other, with what they bring along (web/src/platform/handover.ts).
//
// Runs through e2e/run.sh. Exit code = number of failures.

import { execFile } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import { launchBrowser } from "../lib/env.mjs";
import { chatOn, startSecondDaemon } from "../lib/second-daemon.mjs";
import { until } from "../lib/wait.mjs";

const {
  OMP_PULSE_TEST_BASE: BASE, OMP_PULSE_TEST_TOKEN: TOKEN, OMP_PULSE_TEST_SESSIONS: SESSIONS, OMP_PULSE_TEST_TMP: SCRATCH,
  OMP_PULSE_TEST_BIN: BIN, PI_CODING_AGENT_DIR: PROFILE,
} = process.env;
if (!BASE || !TOKEN || !SESSIONS || !SCRATCH || !BIN || PROFILE !== join(SCRATCH, "agent")) {
  console.error("run through e2e/run.sh e2e/browser/verify-one-director.mjs");
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${!ok && detail ? ` (${detail})` : ""}`);
  if (!ok) failures++;
};

// ── The model of both computers ──────────────────────────────────────────────

const ASK = "What is going on?", TELL = "Tell the printer chat to go on", SENT = "Use the new spooler.", DRAFT = "Print a test page as well.";
const text = ({ content }) => typeof content === "string" ? content : JSON.stringify(content ?? "");
/** Every question that Director was asked, as the model saw it. */
const heard = [];
function script({ messages = [], tools = [] }) {
  if (!tools.some((tool) => tool.function?.name === "pulse_send_message")) return { content: "It prints." };
  heard.push(messages.map(text).join("\n"));
  const asked = messages.findLastIndex((message) => message.role === "user" && [ASK, TELL].some((question) => text(message).includes(question)));
  const done = messages.slice(asked + 1).filter((message) => message.role === "tool").length;
  if (!text(messages[asked] ?? {}).includes(TELL)) return { content: "Two chats, on two computers." };
  if (done) return { content: "It goes on." };
  const chat = messages.map(text).join("\n").match(/## Port the printer driver \([^)]*on desk\) · id ([0-9a-f]{8})/)?.[1] ?? "no chat on desk in the note";
  return { tools: [["pulse_send_message", { sessionPath: chat, message: SENT }], ["pulse_draft_message", { sessionPath: chat, chatTitle: "Port the printer driver", message: DRAFT }]] };
}
const provider = createServer(async (req, res) => {
  if (req.method !== "POST") return res.writeHead(404).end();
  let body = "";
  for await (const chunk of req) body += chunk;
  const { tools, content } = script(JSON.parse(body));
  const calls = tools?.map(([name, args], index) => ({ index, id: `call_${heard.length}_${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } }));
  const frame = (delta, finish_reason) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "director", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.end(`${frame({ role: "assistant", ...(calls ? { tool_calls: calls } : { content }) }, null)}${frame({}, calls ? "tool_calls" : "stop")}data: [DONE]\n\n`);
});
await once(provider.listen(0, "127.0.0.1"), "listening");
writeFileSync(join(PROFILE, "models.yml"), JSON.stringify({ providers: { pulsefixture: {
  baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, auth: "none", api: "openai-completions",
  models: [{ id: "director", name: "Director fixture", reasoning: false, input: ["text"] }],
} } }));

// ── Two computers ────────────────────────────────────────────────────────────

const second = await startSecondDaemon();
// The other one by a name of its own: *.localhost is this machine.
const studio = { base: BASE, token: TOKEN, sessions: SESSIONS, scratch: SCRATCH }, desk = { ...second, base: `http://desk.localhost:${new URL(second.base).port}` };
chatOn(studio, "Fix the checkout", 40);
const driver = chatOn(desk, "Port the printer driver", 20, "Which spooler shall I use?");

async function ask({ base, token }, path, method = "GET") {
  const response = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}` } });
  return { status: response.status, ...await response.json() };
}
/** `omp-pulse …` on that computer; what it says. */
async function pulse(on, ...args) {
  const env = { ...process.env, OMP_PULSE_STATE_DIR: join(on.scratch, "state"), OMP_PULSE_TOKEN: on.token };
  return (await promisify(execFile)(BIN, args, { env })).stdout;
}

const browser = await launchBrowser();
const page = await browser.newPage();
await page.setViewport({ width: 411, height: 840, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
const pageErrors = [];
page.on("pageerror", (error) => pageErrors.push(String(error).slice(0, 200)));

const address = ({ base }) => `${base}/app/`;
/** That computer's page in the app, gone to with `hash`; `shared` is what the pages have in common. */
async function start(on, hash, shared = {}) {
  await page.evaluateOnNewDocument((mine, token, computers, shared) => {
    if (new URL(mine).origin !== location.origin) return;
    localStorage.setItem("omp-remote-token", token);
    window.went = [];
    window.shared = shared;
    window.OmpLocal = {
      state: () => JSON.stringify({ supported: false, mode: "laptop", phase: "idle", installed: false, progress: -1, appUrl: null, laptopUrl: mine, computers, downloadBytes: 0, ompVersion: "" }),
      access: () => "{}", computerStatus: () => "{}", otherChats: () => "", keepSeen: () => {}, expectChatOn: () => {}, settled: () => {},
      openChatOn: (url, path) => { window.went.push({ url, path }); return '{"ok":true}'; },
      useComputer: () => "{}", openListOn: () => "{}",
      shared: (name) => window.shared[name] ?? "",
      share: (name, value) => { window.shared[name] = value; },
    };
  }, address(on), on.token, [address(studio), address(desk)], shared);
  await page.goto("about:blank");
  await page.goto(`${address(on)}#s=${encodeURIComponent(hash)}`, { waitUntil: "domcontentloaded" });
}
/** Where the page asked the app to go, and what goes along. */
const gone = (what) => until(what, () => page.evaluate(() => window.went.length ? { ...window.went.shift(), shared: window.shared } : null));
const shows = (what) => page.waitForFunction((what) => document.body.textContent.includes(what), { timeout: 30_000 }, what);
async function say(message) {
  await page.locator("[data-testid='composer-input']").fill(message);
  await page.locator("[data-testid='composer-send-btn']").click();
}

try {
  // Linked as somebody does it: a code from the one, given to the other.
  const paired = await pulse(desk, "pair", "--role", "control");
  const [, code] = /#pair=(\w+)/.exec(paired) ?? [];
  const linked = await pulse(studio, "director", "add", `${address(desk)}#pair=${code}`);
  check("the command line links the two", linked.includes("Director looks after the chats on desk now"), linked);
  check("and lists them", /^\s+desk\s+answers/m.test(await pulse(studio, "director")));
  check("the other one says where its Director is", (await pulse(desk, "director")).includes("Director lives on 127.0.0.1"));

  await start(studio, "director");
  await page.waitForSelector("[data-testid='director-header']", { timeout: 30_000 });
  await say(ASK);
  await shows("Two chats, on two computers.");
  const note = heard.at(-1);
  check("Director is told of the chats of both", note.includes("## Fix the checkout (shop) · id") && /## Port the printer driver \(shop, on desk\) · id/.test(note), note.slice(-900));
  check("with what the other one waits for", note.includes("Which spooler shall I use?"));

  await say(TELL);
  await shows("It goes on.");
  const written = () => readFileSync(driver, "utf8");
  await until("the message to be in the other computer's chat", () => written().includes(SENT));
  await until("its agent to answer there", () => written().includes("It prints."));
  check("a message goes to a chat on the other computer, whose agent does the work", true);

  // Both tools run in one turn. If the draft reaches the ledger first, the
  // spooler message counts as intervening work, not a closed draft.
  const draft = await page.waitForSelector("[data-testid='director-draft']:has([data-testid='director-draft-send'])");
  const { title, fate, intervening } = await draft.evaluate(node => ({
    title: node.querySelector("[data-testid='director-draft-open']").textContent,
    fate: node.dataset.fate,
    intervening: !!node.querySelector("[data-testid='director-draft-since']"),
  }));
  check("a draft says which computer its chat is on", title.includes("Port the printer driver · desk"));
  check("the open draft flags intervening work only when something else arrived", fate === (intervening ? "other" : "waiting"));
  const ledger = (etag) => fetch(`${BASE}/api/director/drafts`, {
    headers: { authorization: `Bearer ${TOKEN}`, ...(etag && { "If-None-Match": etag }) },
  });
  const waiting = await ledger();
  const tag = waiting.headers.get("etag");
  check("the open draft has a validator", tag && (await waiting.json()).drafts[0]?.open);
  const same = await ledger(tag);
  check("an unchanged drawer needs no draft history", same.status === 304 && (await same.text()) === "");
  await page.locator("[data-testid='director-draft-send']").click();
  await until("the draft to be in that chat", () => written().includes(DRAFT));
  await page.waitForSelector("[data-testid='director-draft'][data-fate='sent']");
  check("the sent draft has neither a second send button nor an error", !await page.$("[data-testid='director-draft-send'], [data-testid='director-draft-error']"));
  const drafts = await until("the ledger to know", async () => {
    const { drafts } = await ask(studio, "/api/director/drafts");
    return drafts[0]?.outcome?.fate === "sent" && drafts;
  });
  check("and is known to have been sent, once", drafts.length === 1 && written().split(DRAFT).length === 2);
  const changed = await ledger(tag);
  check("a sent draft invalidates the drawer's copy", changed.status === 200 && changed.headers.get("etag") !== tag && (await changed.json()).drafts[0]?.outcome?.fate === "sent");

  await page.locator("[data-testid='director-draft-open']").click();
  let went = await gone("the app to be asked for that chat");
  check("a tap on it opens the chat on its own computer", went.url === address(desk) && went.path === driver, JSON.stringify(went));

  // From the other computer's page to Director, and back to the chat.
  await start(desk, driver);
  await shows("Which spooler shall I use?");
  await until("the page to know where Director is", async () => {
    await page.locator("[data-testid='tab-director']").click();
    return page.evaluate(() => window.went.length > 0);
  });
  went = await gone("the app to be asked for Director");
  check("the Director tab of the other computer goes to the one Director", went.url === address(studio) && went.path === "director", JSON.stringify(went));
  await start(studio, "director", went.shared);
  await shows("It goes on.");
  check("which opens where it was left", true);
  await page.locator("[data-testid='tab-chats']").click();
  went = await gone("the way back");
  check("Chats leads back to the chat that somebody came from", went.url === address(desk) && went.path === driver, JSON.stringify(went));

  // Taken back on the other computer, as in its Settings > Devices.
  const { devices } = await ask(desk, "/api/devices");
  const device = devices.find(({ name }) => name?.startsWith("Director on"));
  check("the other computer lists Director among its devices", device !== undefined, JSON.stringify(devices));
  await ask(desk, `/api/devices/${device.id}`, "DELETE");
  check("which gives it a Director of its own again", (await ask(desk, "/api/computers")).home === null);
  const refused = await ask(studio, `/api/computers/desk/history?session=${encodeURIComponent(driver)}`);
  check("and lets nothing more through", refused.status === 502 && /no longer lets/.test(refused.error), JSON.stringify(refused));
  await say(ASK);
  await until("the next note", () => heard.at(-1).split(ASK).length > 2);
  const after = heard.at(-1).split("How their chats stand").at(-1);
  check("Director is told that it is shut out, and nothing of the chats there", /NO LONGER LETS YOU IN/.test(after) && !after.includes("## Port the printer driver"), after.slice(0, 700));
  check("no page errors", pageErrors.length === 0, pageErrors.join(" | "));
} catch (error) {
  check("the suite runs to its end", false, `${String(error?.stack ?? error).slice(0, 700)} ${JSON.stringify(await page.evaluate(() => document.body.textContent.slice(0, 500)).catch(() => null))}`);
} finally {
  await browser.close();
  await second.stop();
  provider.close();
}
process.exit(failures);
