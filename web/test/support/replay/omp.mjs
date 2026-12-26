// A stand-in for omp: one conversation, as omp runs it and as omp writes it.
//
// The shapes (entry fields, event order, what is written when) follow omp
// 19.4 and files it wrote; every word in them is invented. `rows` is the
// answer the phone has to arrive at: each row omp made, in the order it made
// them, with `gone` set once omp itself took one off the conversation.
import { clock, prng } from "./browser.mjs";

const COMMON_PROMPTS = ["continue", "go on", "yes"];
const TOOLS = ["bash", "read", "edit", "grep"];

/** How a provider names its replies: most give an id with the first token, some late, some never. */
export const PROVIDERS = [
  { api: "anthropic-messages", provider: "anthropic", model: "synthetic-opus", names: "first" },
  { api: "google-generative-ai", provider: "google", model: "synthetic-flash", names: "late" },
  { api: "openai-completions", provider: "local", model: "synthetic-local", names: "end" },
  { api: "openai-responses", provider: "openai", model: "synthetic-gpt", names: "late", signs: true },
];

export class SimOmp {
  /** Bytes of the session file, one record per line. */
  lines = [];
  size = 0;
  /** Changes on every write, as the file's mtime does. */
  version = 0;
  /** The last line is still being written: readers see its first half and no newline. */
  torn = false;
  rows = [];
  leaf = null;
  running = false;
  /** Prompts taken but not started. */
  waiting = [];
  steering = [];
  followUp = [];
  /** The chat this one is a copy of, as it was left. */
  original = null;
  emit = () => { };

  #provider;
  #made = 0;
  #stamp = 0;
  #byId = new Map();
  /** Lines made but not flushed: omp appends after it has told its listeners. */
  #unwritten = [];
  /** Rows a tree move leaves behind once the next entry is written. */
  #abandoned = [];
  #phase = "ask";
  #reply = null;
  #calls = [];
  #retrying = 0;
  /** When each prompt from the phone came, by command. */
  #taken = new Map();
  /** How those that never got a row ended: "ran", "withdrawn" from the queue, or "lost" with the process. */
  #ends = new Map();
  /** Those the process had in hand as it died: when, and whether the daemon went with it. */
  #cut = new Map();
  /** When the last turn ended. */
  #stopped = 0;
  /** Calls that had come to an end, though the process died before it wrote how. */
  lost = new Set();
  /** Commands of the last turn whose outcome is still to be told: omp gets to it once its queue has moved on. */
  #owed = [];
  /** The first row of the running turn. */
  #turnFrom = 0;

  constructor(provider) {
    this.#provider = provider;
    this.#write({ type: "title", title: "Synthetic", updatedAt: "2026-01-01T00:00:00Z", v: 1 });
    this.#write({ type: "session", version: 3, id: "synthetic", timestamp: "2026-01-01T00:00:00Z", cwd: "/synthetic" });
  }

  get idle() {
    return !this.running && this.waiting.length === 0;
  }
  /** The reply being written, if any. */
  get live() {
    return this.#reply;
  }
  /** Rows the conversation holds now, oldest first. */
  truth() {
    return this.rows.filter((row) => !row.gone && !row.fleeting);
  }

  // ---- the file ------------------------------------------------------------

  #write(entry) {
    const text = JSON.stringify(entry);
    // One unit per byte: every string here is ASCII, so offsets match the daemon's.
    this.lines.push({ entry, text, start: this.size, end: this.size + text.length + 1 });
    this.size += text.length + 1;
    this.version += 1;
  }
  #id() {
    this.#made += 1;
    return `e${String(this.#made).padStart(5, "0")}`;
  }
  /** Append an entry under the leaf. `soon` leaves it for the next step, after its event went out. */
  #append(entry, { id = this.#id(), soon = false, keepLeaf = false } = {}) {
    const line = { ...entry, id, parentId: entry.parentId === undefined ? this.leaf : entry.parentId, timestamp: this.#now() };
    this.#byId.set(id, line);
    if (!keepLeaf) this.leaf = id;
    for (const row of this.#abandoned) row.gone = true;
    this.#abandoned = [];
    if (entry.message?.role === "assistant" || entry.message?.role === "user" || entry.customType === "provider_refusal") for (const row of this.rows) if (row.fleeting && row.uid !== id) row.gone = true;
    this.#unwritten.push(line);
    if (!soon) this.flush();
    return line;
  }
  flush() {
    this.torn = false;
    for (const line of this.#unwritten) this.#write(line);
    this.#unwritten = [];
  }
  #now() {
    // omp stamps milliseconds; two replies never share one here, so a start time names one reply.
    this.#stamp = Math.max(this.#stamp + 1, clock.now);
    return new Date(this.#stamp).toISOString();
  }
  /** omp rewrites the file in place to mark retries and drop old output; every later offset moves. */
  rewrite(change) {
    this.flush();
    const entries = this.lines.map((line) => line.entry);
    this.lines = [];
    this.size = 0;
    entries.forEach((entry, index) => {
      const next = change(entry, index, entries.length);
      if (next !== entry && next.id) this.#byId.set(next.id, next);
      this.#write(next);
    });
  }

  /**
   * Another omp has the chat open, so this one goes on in a file of its own: the same lines under a header of its own,
   * which moves every offset. Lines not written yet are written there only.
   */
  copy() {
    if (this.original) return false;
    // Where omp had moved to without writing anything there, this file never says.
    const lines = [...this.lines], branch = new Set();
    for (let entry = lines.findLast((line) => line.entry.id)?.entry; entry; entry = this.#byId.get(entry.parentId)) branch.add(entry.id);
    const rows = this.rows.filter((row) => branch.has(row.uid) && !row.fleeting);
    this.original = { lines, size: this.size, version: this.version, torn: false, rows, running: false, live: null, truth: () => rows };
    this.rewrite((entry) => entry.type === "session" ? { ...entry, id: "synthetic-copy", parentSession: "synthetic" } : entry);
    return true;
  }

  // ---- rows ----------------------------------------------------------------

  #row(id, role, extra) {
    const row = { uid: id, seq: this.rows.length, role, gone: false, command: null, key: null, started: null, ...extra };
    this.rows.push(row);
    return row;
  }

  // ---- the agent, one small step at a time -----------------------------------

  /** Take the next step. `r` in [0, 1) decides which, so a schedule is a list of numbers. */
  step(r) {
    const { size } = this;
    this.flush();
    const roll = prng(Math.floor(r * 2 ** 32)), owed = this.#owed.splice(0);
    // Nothing a model or a tool does is over in no time, and the phone tells some things apart by when they were.
    clock.freeze(300);
    if (!this.running) this.#rest(roll);
    else if (this.#phase === "ask") this.#start(roll);
    else if (this.#phase === "reply") this.#grow(roll);
    else this.#work(roll);
    for (const command of owed) this.#tellOutcome(command, "completed");
    // Only a line of this step can be half there: one that readers have seen whole stays so.
    if (this.#unwritten.length === 0 && this.size > size && roll() < 0.05) this.torn = true;
  }
  /** Run whole steps until nothing is left to do. */
  finish(r) {
    const roll = prng(Math.floor(r * 2 ** 32));
    for (let guard = 0; !this.idle && guard < 400; guard++) this.step(guard < 200 ? roll() : 0.999 * roll());
    this.flush();
  }

  /** `steps` tool calls in one turn, written straight to the file: the long unattended run a chat is reopened on. */
  haul(steps, r) {
    if (!this.idle) return;
    const roll = prng(Math.floor(r * 2 ** 32)), { api, provider, model } = this.#provider;
    const asked = this.#id();
    this.#row(asked, "user", { words: `haul ${asked}` });
    this.#append({ type: "message", message: { role: "user", content: [{ type: "text", text: `haul ${asked}` }], timestamp: clock.now } }, { id: asked });
    for (let i = 0; i < steps; i++) {
      // Every line has a time of its own. In no time at all, the last of them would be from after what comes next.
      clock.freeze(10);
      const id = this.#id(), call = { type: "toolCall", id: `call-${id}`, name: TOOLS[i % TOOLS.length], arguments: { command: `run ${id}` } };
      this.#now();
      this.#row(id, "assistant", { key: `response:msg-${id}` });
      this.#append({ type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "t " }, call], api, provider, model, stopReason: "toolUse", timestamp: this.#stamp, responseId: `msg-${id}` } }, { id });
      const name = { toolCallId: call.id, toolName: call.name };
      this.#append({ type: "custom", customType: "tool_execution_start", data: { ...name, startedAt: new Date(clock.now).toISOString(), args: call.arguments } });
      this.#append({ type: "message", message: { role: "toolResult", ...name, content: [{ type: "text", text: `out ${id}` }], isError: roll() < 0.1, timestamp: clock.now } });
    }
  }

  #rest(roll) {
    const prompt = this.waiting.shift();
    if (prompt) {
      this.#begin(prompt, roll);
      if (this.waiting.length === 0) return;
      this.steering.push(...this.waiting.splice(0));
      return this.#announceQueue();
    }
    const x = roll();
    // Nobody at the computer writes in the same moment as the phone, which is how a command's message is known.
    if (x < 0.66) {
      clock.freeze(Math.max(0, Math.max(0, ...this.#taken.values()) + 3_000 - clock.now));
      return this.#begin({ text: this.#words(roll), command: null }, roll);
    }
    if (x < 0.76) return void this.#append({ type: "title_change", title: `Synthetic ${this.#made}` });
    if (x < 0.84) return void this.#append({ type: "model_change", model: `${this.#provider.provider}/${this.#provider.model}`, role: "default" });
    if (x < 0.92) {
      // A background job reported: it wakes the agent without a user row.
      this.#append({ type: "custom_message", customType: "async-result", content: "synthetic job finished", display: true, details: { jobs: [] } });
      return this.#begin(null, roll);
    }
    const id = this.#id();
    this.#row(id, "assistant");
    this.#append({ type: "custom_message", customType: "synthetic-note", content: `Note ${id}`, display: true }, { id });
    this.emit({ type: "message_end", message: { role: "custom", customType: "synthetic-note", content: `Note ${id}`, display: true, timestamp: this.#stamp } });
  }
  #words(roll) {
    return roll() < 0.3 ? COMMON_PROMPTS[Math.floor(roll() * COMMON_PROMPTS.length)] : `prompt ${this.#made} please`;
  }
  #begin(prompt, roll) {
    this.#turnFrom = this.rows.length;
    this.running = true;
    this.#phase = "ask";
    this.emit({ type: "agent_start" });
    this.emit({ type: "turn_start" });
    if (prompt) this.#hear(prompt, roll);
  }
  #hear(prompt, roll) {
    const id = this.#id(), soon = roll() < 0.3, [, name, args] = /^\/skill:(\w+) (.*)/.exec(prompt.text) ?? [];
    this.#row(id, "user", { command: prompt.command, words: prompt.text, at: clock.now });
    if (name) {
      // A skill is a message of its own kind: what the skill says, with a note of how it was asked for.
      const said = { customType: "skill-prompt", content: `Skill ${name} says a lot`, display: true, details: { name, path: "/synthetic", args, prompt: prompt.text, lineCount: 3 }, attribution: "user" };
      this.emit({ type: "message_start", message: { role: "custom", ...said, timestamp: clock.now } });
      this.emit({ type: "message_end", message: { role: "custom", ...said, timestamp: clock.now } });
      return void this.#append({ type: "custom_message", ...said }, { id, soon });
    }
    // Dated when it was made: one that waited in the queue is older than what it now stands under.
    const message = { role: "user", content: [{ type: "text", text: chip(prompt) }], timestamp: prompt.at ?? clock.now, attribution: "user" };
    this.emit({ type: "message_start", message });
    this.emit({ type: "message_end", message });
    this.#append({ type: "message", message }, { id, soon });
  }
  /** One per prompt, once it is over (rpc-prompt-results.ts). */
  #tellOutcome(command, status) {
    this.emit({ type: "prompt_result", id: `pulse-prompt:${command}`, commandId: command, agentInvoked: true, status, sessionSettled: this.idle });
  }

  #start() {
    const { api, provider, model } = this.#provider;
    this.#now();
    const message = { role: "assistant", content: [], api, provider, model, usage: { input: 1, output: 1, totalTokens: 2 }, stopReason: "stop", timestamp: this.#stamp };
    const id = this.#id();
    const row = this.#row(id, "assistant", { started: `started:${JSON.stringify([api, provider, model, this.#stamp])}`, key: `response:msg-${id}` });
    this.#reply = { id, row, message, steps: 0 };
    this.#phase = "reply";
    this.emit({ type: "message_start", message: snapshot(message) });
  }

  #grow(roll) {
    const reply = this.#reply, { message } = reply, { content } = message;
    reply.steps += 1;
    const { names, signs } = this.#provider;
    if ((names === "first" || (names === "late" && reply.steps > 2)) && !message.responseId) message.responseId = `msg-${reply.id}`;
    const x = roll();
    if (content.length === 0 && x > 0.97) return this.#overflow();
    const last = content.at(-1);
    const words = roll() < 0.05 ? `${"filler ".repeat(700)}${reply.steps} ` : `w${reply.steps} `;
    if (content.length > 0 && x < 0.3) return this.#end_reply(roll);
    let type;
    if (content.length === 0 && x < 0.65) {
      content.push({ type: "thinking", thinking: `t${reply.steps} `, thinkingSignature: "sig" });
      type = "thinking_delta";
    } else if (last?.type === "thinking" && x < 0.5) {
      last.thinking += words;
      type = "thinking_delta";
    } else if (x < 0.75 && !content.some((part) => part.type === "toolCall")) {
      if (last?.type === "text") last.text += words;
      else content.push({ type: "text", text: words, ...(signs ? { textSignature: JSON.stringify({ v: 1, id: `item-${reply.id}` }) } : {}) });
      type = "text_delta";
    } else {
      const name = TOOLS[Math.floor(roll() * TOOLS.length)];
      content.push({ type: "toolCall", id: `call-${reply.id}-${content.length}`, name, arguments: { command: `run ${reply.id}` } });
      type = "toolcall_delta";
    }
    this.emit({ type: "message_update", message: snapshot(message), assistantMessageEvent: { type } });
  }

  /** The context did not fit: omp compacts and asks again, and says nothing of it in the file. */
  #overflow() {
    const { message, row } = this.#reply;
    Object.assign(message, { stopReason: "error", errorMessage: "synthetic context overflow" });
    row.fleeting = true;
    if (!message.responseId) row.key = null;
    this.#reply = null;
    this.#phase = "ask";
    this.emit({ type: "message_end", message: snapshot(message) });
    this.#append({ type: "compaction", summary: "Synthetic summary", tokensBefore: 90_000, tokensAfter: 9_000, firstKeptEntryId: this.leaf });
  }
  #end_reply(roll) {
    const reply = this.#reply, { message, row } = reply;
    const x = roll();
    const calls = message.content.filter((part) => part.type === "toolCall");
    const failed = x < 0.06, stopped = x >= 0.06 && x < 0.1, refused = x >= 0.1 && x < 0.11;
    if (failed) Object.assign(message, { stopReason: "error", errorMessage: "synthetic overload" });
    else if (stopped) Object.assign(message, { stopReason: "aborted", errorMessage: "Request was aborted" });
    else if (refused) Object.assign(message, { stopReason: "error", errorMessage: "Refusal (synthetic): blocked" });
    else message.stopReason = calls.length > 0 ? "toolUse" : "stop";
    // An interrupted reply often never got its id.
    if (!message.responseId && !failed && !stopped) message.responseId = `msg-${reply.id}`;
    if (!message.responseId) row.key = null;
    this.#reply = null;
    this.emit({ type: "message_end", message: snapshot(message) });
    if (refused) {
      // omp shows a refused reply once, keeps it out of the file and writes down that it was refused.
      const { role: _role, stopReason: _reason, ...said } = message;
      row.refused = true;
      this.#append({ type: "custom", customType: "provider_refusal", data: { ...said, stopType: "refusal", category: "synthetic", duration: 1 } }, { id: reply.id });
      if (roll() < 0.5) return this.#stop();
      // Another model takes the turn over.
      this.#phase = "ask";
      return;
    }
    const entry = this.#append({ type: "message", message: snapshot(message) }, { id: reply.id, soon: roll() < 0.3 });
    if (failed && roll() < 0.6 && this.#retrying < 3) {
      this.#retrying += 1;
      this.emit({ type: "auto_retry_start", attempt: this.#retrying, maxAttempts: 3, delayMs: 100, errorMessage: message.errorMessage });
      this.#phase = "ask";
      return;
    }
    if (failed || stopped) return this.#stop();
    if (this.#retrying > 0) {
      this.#retrying = 0;
      this.emit({ type: "auto_retry_end", success: true, attempt: 1 });
      this.#markRetries(entry.id);
    }
    this.#calls = calls.map((call) => ({ call, state: "new" }));
    this.#phase = "work";
    if (calls.length === 0) this.#next(false, roll);
  }
  /** omp notes on each attempt a retry replaced, rewriting the file to say so. */
  #markRetries(success) {
    this.rewrite((entry, index, count) => index > count - 12 && entry.id !== success && entry.message?.stopReason === "error" && !entry.message.retryRecovery
      ? { ...entry, message: { ...entry.message, retryRecovery: { status: "recovered", kind: "backoff", attempt: 1 } } } : entry);
  }

  #work(roll) {
    const open = this.#calls.filter((job) => job.state !== "done");
    if (open.length === 0) return this.#next(true, roll);
    const job = open[Math.floor(roll() * open.length)], { call } = job;
    const name = { toolCallId: call.id, toolName: call.name };
    if (job.state === "new") {
      job.state = "going";
      this.emit({ type: "tool_execution_start", ...name, args: call.arguments, intent: "Synthetic" });
      this.#append({ type: "custom", customType: "tool_execution_start", data: { ...name, startedAt: new Date(clock.now).toISOString(), args: call.arguments, intent: "Synthetic" } });
      return;
    }
    if (roll() < 0.4) {
      job.progress = `${job.progress ?? ""}line ${roll().toFixed(4)}\n`;
      this.emit({ type: "tool_execution_update", ...name, args: call.arguments, partialResult: { content: [{ type: "text", text: job.progress }] } });
      return;
    }
    this.#report(job, `out ${call.id} ${roll() < 0.05 ? "bulk ".repeat(1200) : ""}`, roll() < 0.15, roll() < 0.3);
    if (open.length === 1) this.#next(true, roll);
  }
  #report(job, text, isError, soon = false) {
    job.state = "done";
    const name = { toolCallId: job.call.id, toolName: job.call.name };
    const result = { content: [{ type: "text", text }] };
    this.emit({ type: "tool_execution_end", ...name, result, isError });
    const message = { role: "toolResult", ...name, ...result, isError, timestamp: clock.now };
    this.emit({ type: "message_start", message });
    this.emit({ type: "message_end", message });
    this.#append({ type: "message", message }, { soon });
  }

  /** Between replies: steering joins here; follow-ups wait for the agent to finish. */
  #next(more, roll) {
    this.emit({ type: "turn_end", message: { role: "assistant", content: [] }, toolResults: [] });
    this.#phase = "ask";
    this.#calls = [];
    if (this.steering.length > 0) {
      const taken = this.steering.splice(0);
      this.#announceQueue();
      for (const prompt of taken) this.#hear(prompt, roll);
      return;
    }
    if (more) return;
    const next = this.followUp.shift();
    if (next) {
      this.#announceQueue();
      return this.#hear(next, roll);
    }
    this.#stop();
  }
  #stop() {
    this.#retrying = 0;
    this.#calls = [];
    this.running = false;
    this.#stopped = clock.now;
    this.emit({ type: "agent_end", messages: [], isTerminal: true, yielded: true });
    this.#owed.push(...this.rows.slice(this.#turnFrom).flatMap((row) => row.command ?? []));
    // Usage is written beside the conversation: it names the leaf, it does not become it.
    if (this.leaf) this.#append({ type: "model_usage", activeLeafId: this.leaf, usage: { input: 1, output: 1 } }, { keepLeaf: true });
    // What was steered at a turn that has just ended starts the next one.
    if (this.steering.length > 0 || this.followUp.length > 0) {
      this.waiting.push(...this.steering.splice(0), ...this.followUp.splice(0));
      this.#announceQueue();
    }
  }

  // ---- what people do to it --------------------------------------------------

  /** A prompt from the phone. `delivery` only matters while the agent works. */
  take(prompt, delivery) {
    this.#taken.set(prompt.command, clock.now);
    // An extension's own command runs beside whatever omp is at.
    if (prompt.text.startsWith("/note")) return void this.#ends.set(prompt.command, "ran");
    Object.assign(prompt, { at: clock.now, item: `q${this.#taken.size}` });
    if (this.idle) {
      this.flush();
      this.#begin(prompt, prng(this.#made));
      this.flush();
    } else if (!this.running) this.waiting.push(prompt);
    else {
      (delivery === "queue" ? this.followUp : this.steering).push(prompt);
      this.#announceQueue();
    }
  }
  queue() {
    const { steering, followUp } = this;
    return {
      steering: steering.map(chip), steeringIds: steering.map(({ item }) => item),
      followUp: followUp.map(chip), followUpIds: followUp.map(({ item }) => item), liveSteered: 0,
    };
  }
  /** One of them is taken back. Null when omp has taken it already. */
  withdraw(item) {
    const queue = [this.steering, this.followUp].find((prompts) => prompts.some((prompt) => prompt.item === item));
    if (!queue) return null;
    const [prompt] = queue.splice(queue.findIndex((other) => other.item === item), 1);
    this.#ends.set(prompt.command, "withdrawn");
    this.#announceQueue();
    this.#tellOutcome(prompt.command, "aborted");
    return prompt;
  }
  /** Why a prompt will never have a row, or null. */
  fate(command) {
    return this.#ends.get(command) ?? null;
  }
  #announceQueue() {
    this.emit({ type: "queue_update", ...this.queue() });
  }
  /** Stop: a reply is cut short where it stands, a tool's result says so. */
  abort() {
    if (!this.running) return;
    this.flush();
    if (this.#reply) {
      const { message, row, id } = this.#reply;
      Object.assign(message, { stopReason: "aborted", errorMessage: "Request was aborted" });
      if (!message.responseId) row.key = null;
      this.#reply = null;
      this.emit({ type: "message_end", message: snapshot(message) });
      this.#append({ type: "message", message: snapshot(message) }, { id });
    }
    for (const job of this.#calls) if (job.state !== "done") this.#report(job, "Aborted", true);
    this.#stop();
  }
  /** The process dies, of itself or with the daemon. What it had not written is gone, and so is its queue. */
  crash(withDaemon = false) {
    const unwritten = new Set(this.#unwritten.map((line) => line.id));
    // A forwarded receipt is terminal too (CommandLedger::open_after).
    // Re-stamping it on the next restart made a valid row lookup look like
    // evidence about a different interruption.
    for (const command of this.#taken.keys()) {
      if (!this.#cut.has(command) && this.progress(command).state !== "completed") this.#cut.set(command, { at: clock.now, withDaemon });
    }
    for (const row of this.rows) if (unwritten.has(row.uid) && row.command) this.#ends.set(row.command, "lost");
    for (const row of this.rows) if (row.uid === this.#reply?.id || unwritten.has(row.uid)) row.gone = row.isCut = true;
    for (const { message } of this.#unwritten) if (message?.role === "toolResult") this.lost.add(message.toolCallId);
    this.leaf = this.lines.findLast(({ entry }) => entry.id && entry.type !== "model_usage")?.entry.id ?? null;
    // Of a tree move only omp knew until it wrote on the new branch: the file still ends on the one before.
    const branch = new Set();
    for (let id = this.leaf; id; id = this.#byId.get(id)?.parentId) branch.add(id);
    for (const row of this.rows) if (branch.has(row.uid)) row.gone = false;
    for (const { command } of [...this.waiting.splice(0), ...this.steering.splice(0), ...this.followUp.splice(0)]) this.#ends.set(command, "lost");
    this.#unwritten = this.#abandoned = [];
    this.#calls = [];
    this.#owed = [];
    this.#reply = null;
    this.#retrying = 0;
    this.torn = this.running = false;
    // Whoever writes next has seen it stop.
    clock.freeze(3_000);
  }
  /** How far a prompt has got: `ReceiptState`, as the daemon learns it from omp. Null for one that never came. */
  progress(command) {
    const createdAt = this.#taken.get(command), row = this.rows.find((other) => other.command === command);
    if (createdAt === undefined) return null;
    // src/server/http/receipts.rs as an agent exits, src/authority/command_ledger.rs as the next daemon starts.
    const cut = this.#cut.get(command);
    if (cut) return { createdAt, updatedAt: cut.at, ...(cut.withDaemon ? { state: "forwarded", code: "agent_accepted_outcome_untracked" } : { state: "completed", code: "agent_interrupted", error: "Synthetic" }) };
    const end = this.#ends.get(command);
    if (end) return { createdAt, updatedAt: createdAt, state: "completed", ...(end === "ran" ? {} : { code: "agent_aborted", error: "Synthetic" }) };
    // `running` is only for the one its turn began with: what omp takes on the way stays `received` until the end.
    if (row && !(this.running && row.seq >= this.#turnFrom)) return { createdAt, updatedAt: Math.max(row.at, this.#stopped), state: "completed" };
    return row?.seq === this.#turnFrom ? { createdAt, updatedAt: row.at, state: "running" } : { createdAt, updatedAt: createdAt, state: "received" };
  }
  /** `/tree`: go back to before one of the user's own messages. `noted` is the phone's "Go here", which writes a marker. */
  move(r, noted) {
    if (!this.idle) return;
    this.flush();
    const asked = this.truth().filter((row) => row.role === "user");
    if (asked.length < 2) return;
    const row = asked[1 + Math.floor(r * (asked.length - 1))];
    this.#abandoned = this.truth().filter((other) => other.seq >= row.seq);
    this.leaf = this.#byId.get(row.uid).parentId;
    if (noted) this.#append({ type: "custom", customType: "omp-pulse-goto", data: {} });
  }
  /** Compaction shortens what the model reads; the conversation keeps every row. */
  compact() {
    if (!this.idle || !this.leaf) return;
    this.flush();
    this.emit({ type: "auto_compaction_start", reason: "threshold" });
    this.#append({ type: "compaction", summary: "Synthetic summary", tokensBefore: 90_000, tokensAfter: 9_000, firstKeptEntryId: this.leaf });
    this.emit({ type: "auto_compaction_end", aborted: false });
  }
  /** Old tool output is dropped from the file to save room: it shrinks under every held offset. */
  prune() {
    if (!this.idle) return;
    this.rewrite((entry, index, count) => index < count - 6 && entry.message?.role === "toolResult"
      ? { ...entry, message: { ...entry.message, content: [{ type: "text", text: "[pruned]" }], prunedAt: 1 } } : entry);
  }
}

/** A prompt as omp's queue lists it, and as it will say it: a template stands there written out, a skill as it was typed. */
export function chip({ text }) {
  return text.startsWith("/review") ? `Look over${text.slice(7)} with care` : text;
}

function snapshot(message) {
  return { ...message, content: message.content.map((part) => ({ ...part })) };
}
