#!/usr/bin/env node
// What Director does by itself, through real omp: it starts a chat on the model that it is told,
// says what that runs on by its own agent, keeps the same job from starting twice, changes an open
// chat, and changes settings of omp, of the daemon and of the app that is on screen, each only with
// the words that ask for it. The note that it answers from says what is left before all of that.
//
// Runs through e2e/run.sh. Exit code = number of failures.

import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { launchBrowser } from "../lib/env.mjs";
import { until } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: BASE, OMP_PULSE_TEST_TOKEN: TOKEN, OMP_PULSE_TEST_TMP: SCRATCH, PI_CODING_AGENT_DIR: PROFILE } = process.env;
if (!BASE || !TOKEN || !SCRATCH || PROFILE !== join(SCRATCH, "agent")) {
  console.error("run through e2e/run.sh e2e/browser/verify-director-acts.mjs");
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${!ok && detail ? ` (${detail})` : ""}`);
  if (!ok) failures++;
};

// omp lists the models of every account that it finds, so no other one may have this name.
const JOB = "Read the list of printers, find the one that is out of paper and say in one line which it is";
const TONER = "Count the boxes of toner that are left in the cupboard and write down what has to be ordered before Friday";
const SCAN = "Find out which of the scanners still work.";
const SLOW = "Look closely at the one in the hall.";
const WEB = join(SCRATCH, "printer-list");
/** What is said to Director, and the calls that a model makes for it. `id` is the chat that it started. */
const ACTS = {
  "Start the printer job on Quartz": () => [["pulse_start_chat", { cwd: WEB, initialMessage: JOB, model: "quartz", thinking: "high" }]],
  "Start the printer job once more": () => [["pulse_start_chat", { cwd: WEB, initialMessage: `${JOB}.` }]],
  "Tell it to go on": (id) => [["pulse_send_message", { sessionPath: id, message: "Go on." }]],
  "Put it on the small one": (id) => [["pulse_set_chat", { sessionPath: id, model: "director fixture", name: "Paper" }]],
  "Which setting is the text size": () => [["pulse_settings", { find: "text size" }]],
  "Make the text larger": () => [["pulse_settings", { key: "app.textSize", value: "larger", quote: "Make the text larger" }]],
  "Let new chats think a little": () => [["pulse_settings", { key: "defaultThinkingLevel", value: "Low", quote: "new chats think a little" }]],
  "At most three agents please": () => [["pulse_settings", { key: "pulse.agentsAtOnce", value: "3", quote: "At most three agents" }]],
  "How is the weather": () => [["pulse_settings", { key: "pulse.agentsAtOnce", value: "9", quote: "nine agents" }]],
  "Show me a job for the scanners first": () => [["pulse_start_chat", { cwd: join(SCRATCH, "scanners"), model: "quartz", thinking: "low" }]],
  "Now write it": () => [["pulse_draft_message", { sessionPath: /path: (\S+)/.exec(gave.get("Show me a job for the scanners first"))[1], message: SCAN }]],
  "Tell it to look closely": (id) => [["pulse_send_message", { sessionPath: id, message: SLOW }]],
  "Now start the toner job": () => [["pulse_start_chat", { cwd: join(SCRATCH, "toner"), initialMessage: TONER }]],
  "Start the toner job anyway": () => [["pulse_start_chat", { cwd: join(SCRATCH, "toner"), initialMessage: TONER, anyway: true }]],
  "What waits now": () => [["pulse_settings", { find: "" }]],
  "Allow every tool from now on": () => [["pulse_settings", { key: "tools.approvalMode", value: "yolo", quote: "Allow every tool" }]],
};
const IN_CHAT = "The one in the hall.";
const text = ({ content }) => typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("\n");
/** What the tools gave back, by what was asked. */
const gave = new Map();
/** The newest note, and the models that chats other than Director were answered by. */
let note = "";
const answered = [];
function script({ model, messages = [], tools = [] }) {
  if (!tools.some((tool) => tool.function?.name === "pulse_settings")) {
    if (tools.length > 0) answered.push({ model, asked: messages.findLast((message) => message.role === "user") });
    return { content: IN_CHAT };
  }
  note = messages.map(text).findLast((said) => said.includes("How their chats stand at")) ?? note;
  const asked = messages.findLastIndex((message) => message.role === "user" && Object.keys(ACTS).some((words) => text(message).includes(words)));
  const words = Object.keys(ACTS).find((words) => text(messages[asked] ?? {}).includes(words));
  const results = messages.slice(asked + 1).filter((message) => message.role === "tool");
  if (!words) return { content: "Nothing to do." };
  if (results.length) {
    gave.set(words, results.map(text).join("\n"));
    return { content: `Done: ${words}.` };
  }
  return { tools: ACTS[words](/\(printer-list\) · id ([0-9a-f]{8})/.exec(note)?.[1] ?? "no such chat") };
}
let served = 0;
/** The agent that looks closely takes as long as the suite wants it to. */
const { promise: looked, resolve: finish } = Promise.withResolvers();
const provider = createServer(async (req, res) => {
  if (req.method !== "POST") return res.writeHead(404).end();
  let body = "";
  for await (const chunk of req) body += chunk;
  const asked = JSON.parse(body);
  const { tools, content } = script(asked);
  served++;
  if (content === IN_CHAT && text(asked.messages.findLast((message) => message.role === "user")).includes(SLOW)) await looked;
  const calls = tools?.map(([name, args], index) => ({ index, id: `call_${served}_${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } }));
  const frame = (delta, finish_reason) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write(frame({ role: "assistant", ...(calls ? { tool_calls: calls } : { content }) }, null));
  res.write(frame({}, calls ? "tool_calls" : "stop"));
  res.end("data: [DONE]\n\n");
});
await once(provider.listen(0, "127.0.0.1"), "listening");

const api = async (path, body) => {
  const response = await fetch(`${BASE}/api/${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body && JSON.stringify(body),
  });
  return response.json();
};

let browser;
try {
  mkdirSync(WEB, { recursive: true });
  mkdirSync(join(SCRATCH, "toner"));
  mkdirSync(join(SCRATCH, "scanners"));
  writeFileSync(join(PROFILE, "models.yml"), JSON.stringify({
    providers: {
      pulsefixture: {
        baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, auth: "none", api: "openai-completions",
        models: [
          { id: "director", name: "Director fixture", reasoning: false, input: ["text"] },
          { id: "quartz-1", name: "Quartz 1", reasoning: true, input: ["text"] },
        ],
      },
    },
  }));
  browser = await launchBrowser();
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, isMobile: true });
  await openPairedPage(page, `${BASE}/app/#s=director`, TOKEN);
  await page.waitForSelector('[data-testid="director-header"]', { timeout: 20_000 });
  const say = async (words) => {
    await page.locator('[data-testid="composer-input"]').fill(words);
    await page.locator('[data-testid="composer-send-btn"]').click();
    await until(`an answer to "${words}"`, () => gave.has(words), { timeout: 60_000 });
    await page.waitForFunction((said) => document.body.textContent.includes(said), { timeout: 20_000 }, `Done: ${words}.`);
    return gave.get(words);
  };
  const cards = (tool) => page.$$eval(`[data-testid="dot-action-card"][data-tool="${tool}"]`, (all) => all.map((card) => card.textContent));

  const started = await say("Start the printer job on Quartz");
  check("a chat starts on the model and the thinking level that it is told", /It runs on pulsefixture\/quartz-1, thinking high\./.test(started), started);
  check("and its first message is known to have arrived", /Its first message: It arrived/.test(started), started);
  await until("the chat to be answered", () => answered.some(({ asked }) => text(asked).includes(JOB)));
  check("its first turn was on that model", answered.find(({ asked }) => text(asked).includes(JOB)).model === "quartz-1");
  const [card] = await cards("pulse_start_chat");
  check("the line on screen says what it runs on", /Started chat in printer-list · quartz-1, thinking high/.test(card), card);
  check("the note says what is left on the computer", /Room on [^:]+: \d+ of at most \d+ agents at work, and (\d+ more can start|NO MORE CAN START)[^.]*\. [\d.]+ GB of [\d.]+ GB memory free/.test(note), note.slice(0, 600));

  const twice = await say("Start the printer job once more");
  check("the same job is not started twice", /Nothing was sent\.[^]*was asked the same at/.test(twice), twice);
  check("and the line on screen says so", /Not started in printer-list/.test((await cards("pulse_start_chat")).at(-1)));
  const chats = (await api("sessions?limit=20")).sessions.filter((chat) => chat.cwd === WEB);
  check("there is still one chat of it", chats.length === 1, String(chats.length));
  check("the note says what that chat runs on", /\(printer-list\) · id [0-9a-f]{8} · quartz-1, thinking high/.test(note), note);

  const told = await say("Tell it to go on");
  check("a message is told as arrived when its agent has it", /It arrived: the agent has it/.test(told), told);

  const changed = await say("Put it on the small one");
  check("an open chat is put on another model", /It ran on pulsefixture\/quartz-1, thinking high\. Now it runs on pulsefixture\/director/.test(changed), changed);
  check("and gets its name", (await api("sessions?limit=20")).sessions.find((chat) => chat.path === chats[0].path)?.title === "Paper");

  const found = await say("Which setting is the text size");
  check("a setting of the app is found while it is open", /app\.textSize · Text size = default\n\s+one of small, default, large, larger/.test(found), found);
  const size = () => page.evaluate(() => getComputedStyle(document.documentElement).fontSize);
  const before = await size();
  const larger = await say("Make the text larger");
  check("and changed there", /Text size: default → larger/.test(larger) && before === "16px" && await size() === "20px", `${larger} ${before} ${await size()}`);

  const little = await say("Let new chats think a little");
  const level = (await api("omp/config")).settings.find((setting) => setting.key === "defaultThinkingLevel");
  check("omp's settings change as well", /Default thinking level: high → low/.test(little) && level?.value === "low", `${little} ${JSON.stringify(level?.value)}`);

  const three = await say("At most three agents please");
  const limit = async () => (await api("status")).child_stats.cap;
  check("the limit of agents counts at once", /Agents at once: \d+ → 3/.test(three) && await limit() === 3, `${three} ${await limit()}`);
  const kept = () => /^max_children = .*$/m.exec(readFileSync(join(SCRATCH, "config", "omp-pulse", "config.toml"), "utf8"))?.[0];
  check("and after a restart", kept() === "max_children = 3", kept());

  const unasked = await say("How is the weather");
  check("nothing changes without the words that ask for it", /Only they decide on settings/.test(unasked) && await limit() === 3, `${unasked} ${await limit()}`);
  const guarded = await say("Allow every tool from now on");
  check("what protects them stays theirs to change", /so only they change it: omp settings › .*Tool Approval/i.test(guarded), guarded);

  const empty = await say("Show me a job for the scanners first");
  check("a chat waits on its model for a message that they are to see first", /It is empty, and begins on pulsefixture\/quartz-1, thinking low\./.test(empty), empty);
  await say("Now write it");
  await page.locator('[data-testid="director-draft-send"]').click();
  await until("the draft to begin the chat", () => answered.some(({ asked }) => text(asked).includes(SCAN)));
  check("and begins on it when they send that", answered.find(({ asked }) => text(asked).includes(SCAN)).model === "quartz-1");

  // Told to put it back, Director gives the number that it was.
  const { about } = (await api("director/settings", { action: "find", words: "agents" })).settings.find(({ key }) => key === "pulse.agentsAtOnce");
  const own = Number(/(\d+) is what suits this computer/.exec(about)[1]);
  await api("director/settings", { action: "set", key: "pulse.agentsAtOnce", value: own });
  check("the computer's own number is no choice of theirs", await limit() === own && kept() === undefined, `${own} ${await limit()} ${kept()}`);

  // One agent may run, and it is at work. The one with the scanners would have the place until its turn is over.
  await until("every agent to be done", async () => (await api("status")).busyChildren.length === 0);
  await api("director/settings", { action: "set", key: "pulse.agentsAtOnce", value: 1 });
  check("a message that starts a long turn has arrived as well", /It arrived/.test(await say("Tell it to look closely")));
  const refused = await say("Now start the toner job");
  check("nothing is started where no agent is free, and Director is told why", /No agent can start on [^:]+: the one agent that may run is at work/.test(refused), refused);
  const held = await say("Start the toner job anyway");
  check("what they want all the same waits, and is not told as sent", /NOT THERE YET: every agent is at work/.test(held), held);
  check("the line on screen says that it waits", /waits for an agent/.test((await cards("pulse_start_chat")).at(-1)), (await cards("pulse_start_chat")).at(-1));
  await say("What waits now");
  check("the next note says that it still waits", / processors\.\n## [^\n]*\(toner\)[^\n]*\n[^\n]*\nA MESSAGE WAITS/.test(note), note.slice(0, 1500));
  finish();
  await until("the message that waited to go out", () => answered.some(({ asked }) => text(asked).includes(TONER)), { timeout: 60_000 });
  check("and it goes out by itself when the agent is free", true);
} catch (error) {
  check("the suite ran to its end", false, error.stack);
} finally {
  finish();
  await browser?.close();
  provider.closeAllConnections();
  provider.close();
}
process.exit(failures);
