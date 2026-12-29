#!/usr/bin/env node
// A local model whose answers follow from the prompt, so a suite can drive a
// real omp child without an account, a bill or a network.
//
// Suites used the developer's own sign-in. On any other machine (hosted CI, a
// fresh clone) omp had no model at all, refused to start a child, and suites
// about the composer or the slash palette failed for a reason that had nothing
// to do with them. So they ran only by hand, and regressions shipped.
//
// `e2e/with-test-daemon.sh --scripted-model` starts this beside an isolated
// agent directory. The suites do not know it is there: they ask for things in
// plain English that a real model also understands (set OMP_PULSE_TEST_MODEL
// to use one). A new kind of request needs a rule in `answer` below.
//
//   node e2e/lib/scripted-model.mjs <agent-dir>   # writes models.yml, serves until killed

import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SCRIPTED_MODEL = { provider: "pulsefixture", id: "scripted" };

const textOf = (content) =>
  typeof content === "string"
    ? content
    : (content ?? []).map((part) => part.text ?? "").join("\n");

/** Arguments for `tool` that satisfy its schema: `values`, then a plain word for any other required text. */
function fill(tool, values) {
  const { properties = {}, required = [] } = tool.parameters ?? {};
  const args = Object.fromEntries(Object.entries(values).filter(([key]) => key in properties));
  for (const key of required) {
    if (!(key in args) && properties[key]?.type === "string") args[key] = "Scripted step";
  }
  return args;
}

const say = (text, pace = 0) => ({ text, pace });
const call = (tool, values, text) => ({ text, call: { name: tool.name, args: fill(tool, values) } });

/**
 * What the model says next, from the conversation alone: no state is kept, so
 * a restarted child or a second viewer gets the same answer.
 *
 * @returns {{ text: string, pace: number } | { text?: string, call: { name: string, args: object } }}
 *   `pace` is the pause between lines in ms, for turns that must be seen running
 */
export function answer(messages, tools = []) {
  const asked = messages.findLastIndex((m) => m.role === "user");
  const prompt = textOf(messages[asked]?.content);
  const results = messages.slice(asked + 1).filter((m) => m.role === "tool").length;
  const tool = (name) => tools.find((t) => t.function?.name === name)?.function;
  // omp's own side requests (titles, summaries, suggestions) offer no tools.
  if (tools.length === 0) return say("Scripted fixture");

  // Exercise the real omp tool bridge with synthetic, recognisable data. No
  // model inference is involved and no knowledge lives in this fixture.
  const lesson = /Fixture notebook: (save|search|read|source|history|revise|late)\b/.exec(prompt)?.[1];
  if (lesson) {
    if (results) return say("Fixture complete.");
    const [name, input] = {
      save: ["pulse_learn", { action: "save", title: "Checks/Synthetic", text: "Check the quartz fixture before starting." }],
      search: ["pulse_lookup", { action: "search", query: "quartz" }],
      read: ["pulse_lookup", { action: "read", id: 1 }],
      source: ["pulse_lookup", { action: "source", id: 1 }],
      history: ["pulse_lookup", { action: "history", query: "blueberry" }],
      revise: ["pulse_learn", { action: "save", id: 1, revision: 1, title: "Checks/Synthetic", text: "Use the clean quartz fixture." }],
      late: ["pulse_learn", { action: "save", id: 1, revision: 1, title: "Checks/Synthetic", text: "A stale edit." }],
    }[lesson];
    return tool(name) ? call(tool(name), input) : say(`Unavailable: ${name}`);
  }

  // One message for each number, as an agent works: `Say "…" and run `…``, `Note (or Finish) the tasks "…", "…"`, `Say "…"`.
  if (prompt.includes("Do these in order")) {
    const step = prompt.split(/\s(?=\d+\. )/).slice(1)[results] ?? "";
    const [, says] = /say "([^"]+)"/i.exec(step) ?? [], [, runs] = /run `([^`]+)`/i.exec(step) ?? [];
    const [, does] = /^\d+\. (note|finish) the tasks/i.exec(step) ?? [], tasks = [...step.matchAll(/"([^"]+)"/g)].map(([, task]) => task);
    if (runs) return call(tool("bash"), { command: runs }, says);
    if (does) return call(tool("todo"), /note/i.test(does) ? { op: "init", items: tasks } : { op: "done", task: tasks });
    return say(says ?? "Done.");
  }

  const background = /call the bash tool exactly once with command `([^`]+)` and async: true/i.exec(prompt);
  if (background && tool("bash")) {
    return results === 0 ? call(tool("bash"), { command: background[1], async: true }) : say("started");
  }

  const first = /use the bash tool to run `([^`]+)`/i.exec(prompt);
  if (first && tool("bash") && results === 0) return call(tool("bash"), { command: first[1] });

  const delegated = /spawn exactly one subagent\. Tell it: ([^.]+)\./i.exec(prompt);
  if (delegated && tool("task")) {
    if (results > 0) return say("DONE");
    const task = delegated[1];
    const { properties } = tool("task").parameters;
    if (!properties.tasks) return call(tool("task"), { task, prompt: task, assignment: task, agent: "task" });
    const item = fill({ parameters: properties.tasks.items }, { task, prompt: task, assignment: task, solutionSpace: "one reply" });
    return call(tool("task"), { context: "Scripted fixture", tasks: [item] });
  }

  const question = /use the ask tool to ask me: "([^"]+)"/i.exec(prompt);
  if (question && tool("ask")) {
    if (results > 0) return say("Thanks.");
    const title = question[1];
    return tool("ask").parameters.properties.html
      ? call(tool("ask"), { html: `<form><fieldset><legend>${title}</legend><label><input type="radio" name="answer" value="yes"> Yes</label><label><input type="radio" name="answer" value="no"> No</label></fieldset></form>` })
      : call(tool("ask"), { questions: [{ id: "answer", question: title, options: [{ label: "Yes" }, { label: "No" }] }] });
  }

  // Plan mode: write the plan, propose it, and once it is approved (a new
  // prompt that names the plan file) run its one step.
  const plan = "print-date";
  if (prompt.includes("Write the plan file, then propose it") || prompt.includes(`${plan}-plan.md`)) {
    const steps = [
      () => call(tool("write"), { path: `local://${plan}-plan.md`, content: "# Print today's date\n\n1. Run `date` once.\n" }),
      () => (tool("propose") ? call(tool("propose"), { slug: plan, title: plan }) : call(tool("bash"), { command: `propose ${plan}` })),
      () => call(tool("bash"), { command: "date" }),
      () => say("done"),
    ];
    const approved = prompt.includes(`${plan}-plan.md`) ? 2 : 0;
    return steps[Math.min(approved + results, steps.length - 1)]();
  }

  const upTo = /(?:from )?1 (?:to|through) (\d+)/i.exec(prompt);
  if (upTo) {
    const last = Math.min(Number(upTo[1]), 1000);
    return say(Array.from({ length: last }, (_, i) => i + 1).join("\n"), 40);
  }

  const exact = /reply with (?:exactly|only)(?: the| one)?(?: single)?(?: word)?:? "?([\w-]+)/i.exec(prompt);
  if (exact) {
    // A subagent hands its answer back through `yield`; text alone gets a reminder.
    const back = tool("yield");
    return back && results === 0 ? call(back, { result: { data: exact[1] }, data: exact[1], status: "success" }) : say(exact[1]);
  }

  return say("Done.");
}

/**
 * No model answers in a millisecond. Without this a turn was over before the
 * phone could show it running, which no suite about a running turn can use.
 */
const THINKING_MS = 800;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function stream(res, model, reply) {
  // One of its own, as every service gives: the app takes a second reply under the
  // same id for the first, and did not show it being written.
  const id = `chatcmpl-${crypto.randomUUID()}`;
  const frame = (delta, finish_reason = null) =>
    res.write(`data: ${JSON.stringify({
      id, object: "chat.completion.chunk", created: 1, model,
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  await pause(THINKING_MS);
  if (reply.call) {
    const { name, args } = reply.call;
    if (reply.text) frame({ role: "assistant", content: reply.text });
    frame({ role: "assistant", tool_calls: [{ index: 0, id: `call_${crypto.randomUUID()}`, type: "function",
      function: { name, arguments: JSON.stringify(args) } }] });
    frame({}, "tool_calls");
  } else {
    frame({ role: "assistant", content: "" });
    for (const line of reply.text.split(/(?<=\n)/)) {
      // Stop aborts the request; a stream nobody reads must end with it.
      if (res.destroyed) return;
      frame({ content: line });
      if (reply.pace) await pause(reply.pace);
    }
    frame({}, "stop");
  }
  res.end("data: [DONE]\n\n");
}

export async function startScriptedModel() {
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || !req.url.endsWith("/chat/completions")) return res.writeHead(404).end();
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { model, messages, tools } = JSON.parse(body);
      const reply = answer(messages, tools);
      console.log(JSON.stringify({ at: Date.now(), asked: textOf(messages.findLast((m) => m.role === "user")?.content).slice(-200),
        tools: tools?.length ?? 0, reply: reply.call?.name ?? reply.text.slice(0, 60) }));
      await stream(res, model, reply);
    } catch (error) {
      console.log(`scripted model: ${error}`);
      if (!res.headersSent) res.writeHead(400);
      res.end(String(error));
    }
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}

/**
 * Make the scripted models the only ones this agent directory knows. Every one
 * gives the same answers; the named ones let the model picker show releases in
 * order and a thinking level, which omp works out from the id.
 */
export function installScriptedModel(agentDir, baseUrl) {
  const { provider, id } = SCRIPTED_MODEL;
  writeFileSync(join(agentDir, "models.yml"), JSON.stringify({ providers: { [provider]: {
    baseUrl, auth: "none", api: "openai-completions",
    models: [
      { id, name: "Scripted fixture", reasoning: true },
      { id: "claude-opus-4-1", name: "Claude Opus 4.1", reasoning: true },
      { id: "claude-opus-4-5", name: "Claude Opus 4.5", reasoning: true },
      { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true },
    ].map((model) => ({ ...model, contextWindow: 200_000, maxTokens: 32_000 })),
  } } }));
  const config = join(agentDir, "config.yml");
  const spec = `${provider}/${id}`;
  writeFileSync(config, JSON.stringify({
    ...JSON.parse(readFileSync(config, "utf8")),
    modelRoles: { default: spec, smol: spec, slow: spec },
  }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const agentDir = process.argv[2];
  if (!agentDir) throw new Error("usage: scripted-model.mjs <agent-dir>");
  const { baseUrl } = await startScriptedModel();
  installScriptedModel(agentDir, baseUrl);
  console.log("ready");
}
