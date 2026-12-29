// A stand-in for the daemon: what one open chat receives, in the orders the
// real one can produce. Each rule names the source it copies; the encoders are
// followed closely because most of what goes wrong on the phone starts with a
// frame that was legal to send.
import { clock } from "./browser.mjs";

/** src/server/http/history.rs HISTORY_FORWARD_LIMIT and src/sessions/watcher.rs BATCH_LIMIT. */
const FORWARD_LIMIT = 200;
/** src/server/ws.rs: positions one client is tracked at, one per chain. */
const CHAIN_SLOTS = 4;
const QUEUE_BYTES = 1024 * 1024;
const COMPRESS_FROM = 4096;

// ---- src/sessions/jsonl/page.rs ------------------------------------------------

function readBackward(omp, before, limit) {
  const { extent } = fileView(omp);
  const end = before === null ? extent : Math.min(before, extent);
  const complete = omp.torn ? omp.lines.length - 1 : omp.lines.length;
  let last = -1;
  while (last + 1 < complete && omp.lines[last + 1].end <= end) last += 1;
  let slots = limit, endOffset = extent;
  if (omp.torn && end === extent) {
    // The unfinished line takes a slot, returns nothing and hands back its own start.
    slots -= 1;
    endOffset = omp.lines.at(-1).start;
  }
  const first = Math.max(0, last + 1 - slots);
  const entries = last < first ? [] : omp.lines.slice(first, last + 1).map((line) => line.entry);
  const oldest = entries.length > 0 ? omp.lines[first].start : null;
  return { entries, nextBefore: oldest === 0 ? null : oldest, endOffset };
}

function readForward(omp, after) {
  const { extent, newline } = fileView(omp);
  if (after >= extent) return { entries: [], endOffset: extent };
  // An offset inside a line skips what is left of it: half a record does not parse.
  const complete = omp.torn ? omp.lines.length - 1 : omp.lines.length;
  let first = omp.lines.findIndex((line) => line.start >= after);
  if (first < 0) first = complete;
  const taken = omp.lines.slice(first, Math.min(complete, first + FORWARD_LIMIT));
  const endOffset = taken.length === FORWARD_LIMIT ? taken.at(-1).end : Math.max(after, newline);
  return { entries: taken.map((line) => line.entry), endOffset };
}

/** `resolve_offset`: a cursor that names its line is good for as long as the file has that line. */
function resolve(omp, offset, id, edge) {
  if (id === null) return offset;
  const line = omp.lines.find((other) => other.entry.id === id);
  return line ? line[edge] : null;
}

/** How far the file reaches for a reader now, and where its last complete line ends. */
function fileView(omp) {
  if (!omp.torn) return { extent: omp.size, newline: omp.size };
  const { start, text } = omp.lines.at(-1);
  return { extent: start + Math.ceil(text.length / 2), newline: start };
}

/** The last bytes before an offset, which is where a line ended when it was reached. */
function mark(omp, offset) {
  const line = omp.lines.findLast((other) => other.end <= offset);
  return line ? `${offset - line.end}:${line.text.slice(-63)}` : "";
}

// ---- src/server/ws.rs: one client's queue ----------------------------------------

/** src/server/http/socket.rs TAIL_BATCHES. */
const TAIL_BATCHES = 5;

class Viewer {
  visible = true;
  /** Sent ahead of the queue, in order: the bundle, replays, heartbeats, a tail that was skipped. */
  direct = [];
  greeted = false;
  #queue = [];
  #bytes = 0;
  #chains = [];
  /** An order to refetch waits: there is never a second one. */
  #ordered = false;
  /** Until the phone answers that it reads, everything is dropped and the order stays. */
  #isAsked = false;
  /** Something nobody says again was lost while the page was hidden. */
  #missed = false;
  /** Where the lines begin that were passed by while nobody looked. */
  #skipped = null;
  /** Something was thrown away, and nothing may say it again for a while: `Outgoing::Live`. */
  #owesLive = false;
  #live;
  #tail;

  constructor(path, cap, cut, limit, { live, tail }) {
    this.path = path;
    this.#live = live;
    this.#tail = tail;
    this.cap = cap;
    this.cut = cut;
    this.limit = limit;
  }
  get #isFull() {
    return this.#queue.length >= this.cap || this.#bytes >= QUEUE_BYTES;
  }
  get headroom() {
    return !this.#ordered && !this.#isFull;
  }
  push(frame) {
    if (this.#isAsked || this.#missed) {
      this.#owesLive = true;
      return;
    }
    // Nobody sees the reply grow.
    if (!this.visible && frame.key !== null) return;
    const at = frame.key === null ? -1 : this.#queue.findIndex((entry) => entry.frame.key === frame.key);
    if (at >= 0) {
      this.#bytes += frame.text.length - this.#queue[at].frame.text.length;
      // Newest value in the oldest place: its base was never delivered, so it goes out whole.
      this.#queue[at] = { frame, collapsed: true };
    } else {
      this.#queue.push({ frame, collapsed: false });
      this.#bytes += frame.text.length;
    }
    while (this.#queue.length > this.cap || this.#bytes > QUEUE_BYTES) {
      const drop = this.#queue.findIndex((entry) => entry.frame !== frame && entry.frame.key !== null);
      if (drop < 0) {
        if (this.visible || this.#ordered) return this.#overflow("queue overflow");
        this.#clear();
        this.#missed = true;
        return;
      }
      this.#bytes -= this.#queue[drop].frame.text.length;
      this.#queue.splice(drop, 1);
      this.#owesLive = true;
    }
  }
  #clear() {
    this.#queue = [];
    this.#bytes = 0;
    this.#ordered = false;
    this.#owesLive = true;
  }
  /** Everything pending is gone; one order to refetch is left in its place. */
  resync(reason) {
    this.#clear();
    this.#missed = false;
    this.#skipped = null;
    this.#order(reason);
  }
  #order(reason) {
    const frame = resyncFrame(reason);
    this.#queue.push({ frame, collapsed: false });
    this.#bytes += frame.text.length;
    this.#ordered = true;
  }
  #overflow(reason) {
    this.resync(reason);
    this.#isAsked = true;
  }
  fullToResync() {
    if (!this.#ordered) this.#overflow("queue full");
  }
  hide() {
    this.visible = false;
    this.#owesLive = true;
  }
  show() {
    this.visible = true;
    if (this.#missed) this.resync("hidden");
  }
  /** The watcher passed the file by from here on. */
  skip(from) {
    if (!this.#ordered && !this.#missed) this.#skipped = Math.min(from, this.#skipped ?? from);
  }
  /** Lines moved, and the order to read them again is on its way. */
  rewritten() {
    this.#skipped = null;
  }
  /** What was skipped, a batch to a frame; one that is too long is ordered instead. */
  #bringTail() {
    let from = this.#skipped;
    this.#skipped = null;
    for (let batch = 0; batch < TAIL_BATCHES; batch++) {
      const { entries, endOffset } = this.#tail(from);
      if (entries.length > 0) this.direct.push(JSON.stringify({ type: "entries", from, to: endOffset, entries }));
      if (entries.length < FORWARD_LIMIT) return;
      from = endOffset;
    }
    if (this.#ordered) return;
    if (this.#queue.length < this.cap) this.#order("hidden");
    else this.resync("hidden");
  }
  /** The next frame as this client gets it: a delta only on the exact text it extends. */
  take() {
    if (this.direct.length > 0) return this.direct.shift();
    // Here a phone reads each frame as it is sent, so it answers at once.
    this.#isAsked = false;
    if (this.visible && this.#skipped !== null) {
      this.#bringTail();
      if (this.direct.length > 0) return this.direct.shift();
    }
    const entry = this.#queue.shift();
    if (!entry) {
      if (!this.visible || !this.#owesLive) return null;
      this.#owesLive = false;
      this.#chains = [];
      return this.#live();
    }
    const { frame, collapsed } = entry;
    this.#bytes -= frame.text.length;
    const at = this.#chains.findIndex(([key]) => key === frame.key);
    const inStep = frame.delta && !collapsed && at >= 0 && this.#chains[at][1] === frame.delta.base;
    if (frame.seq === 0) {
      this.#chains = [];
      this.#ordered = false;
    } else if (frame.key !== null && !frame.key.startsWith("partial:")) {
      if (at >= 0) this.#chains[at][1] = frame.seq;
      else {
        if (this.#chains.length === CHAIN_SLOTS) this.#chains.shift();
        this.#chains.push([frame.key, frame.seq]);
      }
    }
    return inStep ? frame.delta.text : frame.text;
  }
}

const resyncFrame = (reason) => ({ seq: 0, key: null, delta: null, text: JSON.stringify({ type: "resync", reason }) });

// ---- src/server/delta.rs -----------------------------------------------------------

function streamed(message) {
  let text = "", thinking = "", generated = 0;
  const shape = [];
  for (const part of message.content) {
    if (part.type === "text") {
      text += part.text;
      generated += part.text.length;
      if (part.text) shape.push("text");
    } else if (part.type === "thinking") {
      thinking += part.thinking;
      generated += part.thinking.length;
      if (part.thinking) shape.push("thinking");
    } else shape.push(`${part.type}:${part.id}`);
  }
  return { text, thinking, generated, shape: shape.join("|") };
}

function edit(old, next) {
  let cut = 0;
  while (cut < old.length && cut < next.length && old[cut] === next[cut]) cut += 1;
  return cut === old.length ? { a: next.slice(cut) } : { k: cut, a: next.slice(cut) };
}

// ---- the daemon itself --------------------------------------------------------------

/** A chat no agent has been heard in. */
const IDLE = { revision: 0, bindingEpoch: 0, owner: { kind: "none" }, turn: "idle", confidence: "confirmed", connection: "connected", activity: null, capabilities: { read: true, send: true } };

export class SimDaemon {
  /** Events omp sent that the router has not reached. File changes race them. */
  inbox = [];
  viewers = new Map();
  #omp;
  /** The file omp writes. */
  #path;
  /** The chat its events were last routed to: they reach the router after the files have changed. */
  #here;
  /** What is known of the original omp left for a copy. */
  #left = null;
  /** The original prompt and destination, not whether omp saved it. */
  #sentTo = new Map();
  #cap;
  #owner;
  /** Null once the process that had the chat is gone, until the next one is started. */
  #pid = 7;
  #pids = 7;
  #instance = "daemon-1";
  /** Whether a run has begun that has not ended (src/omp/child/monitor.rs). */
  #running = false;
  #binding = 1;
  #revision = 1;
  #turn = "idle";
  #activity = null;
  #seq = 0;
  #epoch = 0;
  #chains = new Map();
  #stamped = null;
  #sequence = 0;
  #cut = null;
  #tails = new Map();
  #watching = true;
  #marked = null;
  #lastEntries = null;

  constructor({ omp, path, owner, cap }) {
    this.#omp = omp;
    this.#path = this.#here = path;
    this.#owner = owner;
    this.#cap = cap;
    omp.emit = (event) => this.#hear(event);
  }

  /** The desktop link (extensions/omp-pulse-control.ts): with nobody looking, tokens become marks. */
  #hear(event) {
    // Only an omp the daemon started tells how each prompt ended. That of one taken back, or told of when the next
    // run has begun, is about that prompt alone.
    if (event.type === "prompt_result") {
      if (this.#owner === "child") this.inbox.push(this.#running ? { ...event, type: "prompt_settled" } : event);
      return;
    }
    if (event.type === "agent_start") this.#running = true;
    else if (event.type === "agent_end") this.#running = false;
    if (this.#owner === "bridge" && event.type === "message_update" && !this.#watching) {
      const kind = event.assistantMessageEvent?.type;
      if (!kind || kind === this.#marked) return;
      this.#marked = kind;
      this.inbox.push({ type: "message_update", message: { role: "assistant", content: [] }, assistantMessageEvent: { type: kind } });
      return;
    }
    this.#marked = null;
    this.inbox.push(event);
  }
  #audience() {
    const watching = [...this.viewers.values()].some((viewer) => viewer.visible && viewer.path === this.#path);
    if (watching === this.#watching) return;
    this.#watching = watching;
    this.#marked = null;
    if (watching && this.#omp.live && this.#owner === "bridge")
      this.inbox.push({ type: "message_update", message: { ...this.#omp.live.message, content: this.#omp.live.message.content.map((part) => ({ ...part })) } });
  }

  /** The file behind a chat: the one omp writes, or the original it left for that one. */
  file(path) {
    return path === this.#path ? this.#omp : this.#omp.original;
  }
  /** The chat omp is in. */
  get path() {
    return this.#path;
  }
  runs(path) {
    return path === this.#here && this.#turn === "running";
  }
  authority(path = this.#here) {
    return path === this.#here ? {
      daemonInstanceId: this.#instance, revision: this.#revision, bindingEpoch: this.#binding,
      owner: this.#pid === null ? { kind: "none" } : { kind: this.#owner, pid: this.#pid }, turn: this.#turn, confidence: "confirmed", connection: "connected",
      observedAt: clock.now, activity: this.#activity,
      capabilities: { read: true, stream: true, control: true, send: true, stop: true, queue: true, interrupt: true },
    } : path === this.#path || !this.#left ? { ...IDLE, daemonInstanceId: this.#instance, observedAt: clock.now } : this.#left;
  }
  #turnFields(path = this.#here) {
    const activity = path === this.#here ? this.#activity : null;
    return {
      running: this.runs(path), at: clock.now, sessionState: this.authority(path),
      now: activity && { state: activity.kind, since: activity.since, turnStartedAt: activity.turnStartedAt, tools: activity.tools, ...(activity.tool ? { tool: activity.tool } : {}) },
    };
  }

  // ---- src/bin/omp-pulse/main.rs handle_child_event ----------------------------------

  /** Route up to `n` waiting events to the sockets. */
  route(n = Infinity) {
    for (; n > 0 && this.inbox.length > 0; n--) this.#route(this.inbox.shift());
  }
  #route(event) {
    if (event.type === "session_follow") return this.#follow(event.from);
    if (event.type === "exited") return this.#exited();
    if (this.#pid === null) {
      this.#pid = this.#pids += 1;
      this.#binding += 1;
      this.#revision += 1;
    }
    this.#sequence += 1;
    this.#observe(event);
    this.#record(event);
    // A reply that grows where nobody looks is not even encoded.
    const grows = event.type === "message_update" || event.type === "tool_execution_update";
    if (this.#watchers(this.#here).some((viewer) => !grows || viewer.visible)) this.#broadcast(this.#encode(event));
    else if (event.type === "message_end" || event.type === "agent_end") this.#chains.clear();
    if (event.type === "agent_start" || event.type === "agent_end")
      this.#broadcast(this.#plain({ type: "activity", path: this.#here, ...this.#turnFields() }));
  }

  // ---- src/omp/child/follow.rs -------------------------------------------------------

  /** omp goes on in a copy, its turn with it. */
  copy() {
    const from = this.#path;
    if (!this.#omp.copy()) return;
    this.#path = from.replace(".jsonl", "-copy.jsonl");
    this.inbox.push({ type: "session_follow", from });
    if (this.#omp.running) this.inbox.push({ type: "agent_start" });
    this.#audience();
  }
  /** Whoever has the original open is led to the copy. Said again for each message sent to the original. */
  #follow(from) {
    if (this.#here === from) this.#goOver();
    this.#broadcast(this.#plain({ type: "event", event: { type: "session_binding_retired" }, ...this.#turnFields(from) }), from);
    this.#broadcast(this.#plain({ type: "event", event: { type: "session_follow", sessionPath: this.#path, reason: "continued", message: "Continued in a copy." } }), from);
  }
  #goOver() {
    this.#left = { ...this.authority(), revision: this.#revision + 1, owner: { kind: "none" }, turn: "idle", activity: null };
    this.#here = this.#path;
    this.#binding += 1;
    this.#turn = "idle";
    this.#activity = this.#cut = null;
    this.#chains.clear();
  }
  /** src/authority/session_state.rs reduce_state: a revision for every change it can see. */
  #observe(event) {
    const before = JSON.stringify([this.#turn, this.#activity]);
    const at = clock.now;
    const phase = (kind, extra = {}) => {
      if (this.#activity) this.#activity = { ...this.#activity, kind, tool: undefined, ...extra };
    };
    if (event.type === "agent_start") {
      this.#turn = "running";
      this.#activity = { source: this.#owner, kind: "thinking", observedAt: at, since: at, turnStartedAt: at, tools: 0, stale: false };
    } else if (event.type === "agent_end" && event.isTerminal !== false || event.type === "prompt_result") {
      this.#turn = "idle";
      this.#activity = null;
    } else if (event.type === "tool_execution_start") phase("tool", { tool: event.toolName, since: at });
    else if (event.type === "tool_execution_end") phase("thinking", { tools: (this.#activity?.tools ?? 0) + 1 });
    else if (event.type === "message_update") {
      const kind = event.assistantMessageEvent?.type === "thinking_delta" ? "thinking" : event.assistantMessageEvent ? "writing" : this.#activity?.kind;
      if (kind !== this.#activity?.kind) phase(kind, { since: at });
    }
    if (JSON.stringify([this.#turn, this.#activity]) !== before) this.#revision += 1;
  }
  /** src/server/ws/checkpoint.rs: what a chat opened in the middle of a turn is given. */
  /** Whether the daemon itself has heard of a reply: what it lost to `lag`, no phone can show until omp says more. */
  knows(message) {
    return this.#cut?.message?.timestamp === message.timestamp;
  }
  #record(event) {
    if (this.#turn !== "running" || event.type === "agent_start") {
      this.#cut = null;
      return;
    }
    const tool = event.type.startsWith("tool_execution_");
    const reply = event.type.startsWith("message_") && event.message?.role === "assistant";
    if (!tool && !reply) return;
    const cut = this.#cut ?? { message: null, tools: [] };
    let { message, tools } = cut;
    if (tool) {
      tools = tools.filter((other) => other.toolCallId !== event.toolCallId);
      if (event.type !== "tool_execution_end") tools = [...tools, event].slice(-8);
    } else message = event.type !== "message_end" && event.message.content.length > 0 ? event.message : null;
    this.#cut = message || tools.length > 0 ? { message, tools, sequence: this.#sequence, turnStart: this.#activity?.turnStartedAt } : null;
  }
  /** Its agent is gone, and what it was saying with it. */
  #exited() {
    this.#chains.clear();
    this.#pid = null;
    this.#binding += 1;
    this.#revision += 1;
    this.#turn = "idle";
    this.#activity = this.#cut = null;
    this.#broadcast(this.#plain({ type: "error", message: "agent process exited" }));
    this.#broadcast(this.#plain({ type: "activity", path: this.#here, ...this.#turnFields() }));
  }
  /** An omp the daemon started dies. */
  crash() {
    if (this.#owner !== "child") return;
    this.#omp.crash();
    this.#running = false;
    this.inbox.push({ type: "exited" });
  }
  /** The daemon itself is replaced: an omp it started goes with it, one on the desktop links again. */
  restart() {
    this.inbox = [];
    if (this.#owner === "child") {
      this.#omp.crash(true);
      this.#running = false;
      this.#pid = null;
    }
    const { live, running } = this.#omp;
    Object.assign(this, { viewers: new Map() });
    this.#instance = `daemon-${Number(this.#instance.slice(7)) + 1}`;
    this.#here = this.#path;
    this.#left = this.#cut = this.#stamped = this.#marked = this.#lastEntries = null;
    this.#revision = this.#binding = 1;
    this.#seq = this.#epoch = this.#sequence = 0;
    this.#watching = false;
    this.#chains.clear();
    this.#tails.clear();
    this.#turn = running ? "running" : "idle";
    this.#activity = running ? { source: this.#owner, kind: live ? "writing" : "thinking", observedAt: clock.now, since: clock.now, turnStartedAt: clock.now, tools: 0, stale: false } : null;
  }
  #encode(event) {
    const type = event.type;
    if (type === "message_start" || type === "message_end") this.#epoch += 1;
    if (type === "message_end") this.#chains.delete(event.message.responseId ?? "live");
    if (type === "turn_end" || type === "agent_end") this.#chains.clear();
    const seq = ++this.#seq;
    const text = JSON.stringify({ type: "event", event, ...this.#turnFields() });
    if (type === "tool_execution_update") return { seq, text, delta: null, key: `tool:${event.toolCallId}` };
    if (type !== "message_update") return { seq, text, delta: null, key: null };
    const id = event.message.responseId ?? "live";
    const now = streamed(event.message), known = this.#chains.get(id);
    let delta = null;
    if (known && known.shape === now.shape) {
      const frame = { type: "md", id, ...edit(known.text, now.text), ...(known.thinking === now.thinking ? {} : { th: edit(known.thinking, now.thinking) }), g: now.generated };
      if (JSON.stringify(frame).length < text.length) {
        delta = { base: known.seq, text: "" };
        if (this.#stamped !== this.#revision) {
          this.#stamped = this.#revision;
          frame.sessionState = this.authority();
        }
        delta.text = JSON.stringify(frame);
      }
    }
    this.#chains.set(id, { ...now, seq });
    return { seq, text, delta, key: `${id}#${this.#epoch}` };
  }
  #plain(frame, key = null) {
    return { seq: ++this.#seq, text: JSON.stringify(frame), delta: null, key };
  }
  #watchers(path) {
    return [...this.viewers.values()].filter((viewer) => viewer.path === path);
  }
  #broadcast(frame, path = this.#here) {
    for (const viewer of this.#watchers(path)) viewer.push(frame);
  }
  /** `broadcast::Lagged`: events are lost for good and every client is told to refetch. */
  lag() {
    this.inbox = [];
    this.#chains.clear();
    this.#cut = null;
    // The word of a copy can be lost too. Whoever has the original open is not led there then.
    if (this.#here !== this.#path) this.#goOver();
    for (const viewer of this.viewers.values()) viewer.resync("lagged");
  }

  // ---- src/sessions/watcher.rs drain -------------------------------------------------

  watch() {
    for (const path of this.#tails.keys()) this.#drain(path);
  }
  #drain(path) {
    const tail = this.#tails.get(path), omp = this.file(path);
    const { extent, newline } = fileView(omp);
    // Lines moved: the end of another one stands before the offset, or nothing does.
    if (extent < tail.offset || tail.mark !== mark(omp, tail.offset)) {
      Object.assign(tail, { offset: newline, size: extent, version: omp.version, mark: mark(omp, newline) });
      return this.#poll(path);
    }
    if (extent === tail.size && omp.version === tail.version) return;
    const rewritten = extent === tail.size;
    Object.assign(tail, { size: extent, version: omp.version });
    if (rewritten) return this.#poll(path);
    for (; ;) {
      if (!this.#hasAudience(path)) {
        const from = tail.offset;
        tail.offset = newline;
        tail.mark = mark(omp, newline);
        for (const viewer of this.#watchers(path)) viewer.skip(from);
        return;
      }
      const from = tail.offset, { entries, endOffset } = readForward(omp, from);
      tail.offset = endOffset;
      tail.mark = mark(omp, endOffset);
      if (entries.length === 0) break;
      this.#lastEntries = { path, frame: { type: "entries", from, to: endOffset, entries } };
      this.repeat();
    }
    if (omp.torn && tail.offset === newline)
      this.#broadcast(this.#plain({ type: "partial", text: omp.lines.at(-1).text.slice(0, extent - newline), offset: newline }, `partial:${newline}`), path);
  }
  #poll(path) {
    for (const viewer of this.#watchers(path)) viewer.rewritten();
    this.#broadcast(this.#plain({ type: "poll" }), path);
  }
  #hasAudience(path) {
    const looking = this.#watchers(path).filter((viewer) => viewer.visible);
    if (looking.some((viewer) => viewer.headroom)) return true;
    for (const viewer of looking) viewer.fullToResync();
    return false;
  }
  /** The same batch twice, as after a rewrite moved lines past the watcher's offset. */
  repeat() {
    if (this.#lastEntries) this.#broadcast(this.#plain(this.#lastEntries.frame), this.#lastEntries.path);
  }

  // ---- src/server/http/socket.rs handle_ws ----------------------------------------------

  attach(socket) {
    const path = socket.url.searchParams.get("session"), omp = this.file(path);
    const live = () => {
      const live = path === this.#here ? this.#live(this.#cut) : null;
      return live && JSON.stringify({ type: "live", live });
    };
    const viewer = new Viewer(path, this.#cap, path === this.#here ? this.#cut : null, Number(socket.url.searchParams.get("limit") ?? 50), { live, tail: (from) => readForward(this.file(path), from) });
    this.viewers.set(socket, viewer);
    if (!this.#tails.has(path)) {
      const { extent, newline } = fileView(omp);
      this.#tails.set(path, { offset: newline, size: extent, version: omp.version, mark: mark(omp, newline) });
    }
    this.#audience();
    return viewer;
  }
  #live(cut) {
    return cut && { sequence: cut.sequence, daemonInstanceId: this.#instance, bindingEpoch: this.#binding, message: cut.message, tools: cut.tools };
  }
  detach(socket) {
    const path = this.viewers.get(socket)?.path;
    if (!this.viewers.delete(socket)) return;
    if (this.#watchers(path).length === 0) this.#tails.delete(path);
    this.#audience();
  }
  setVisible(socket, visible) {
    const viewer = this.viewers.get(socket);
    if (!viewer || viewer.visible === visible) return;
    if (visible) viewer.show();
    else viewer.hide();
    this.#audience();
  }
  /** The next frame for this socket, or null. The bundle is read when it is sent, after the queue began to fill. */
  frame(socket) {
    const viewer = this.viewers.get(socket);
    if (!viewer) return null;
    if (!viewer.greeted) {
      viewer.greeted = true;
      const { cut, path } = viewer, omp = this.file(path);
      const { entries, nextBefore, endOffset } = readBackward(omp, null, viewer.limit);
      const live = this.runs(path) && cut?.turnStart === this.#activity?.turnStartedAt ? this.#live(cut) : null;
      viewer.direct.unshift(JSON.stringify({ type: "event", event: { type: "extension_ui_snapshot", requests: [] } }));
      viewer.direct.unshift(JSON.stringify({
        type: "bundle", live, state: null, etag: "x", interrupted: null,
        history: { entries, endOffset, fileSize: omp.size, nextBefore, sessionModelPending: false, sessionModel: {} },
        ...this.#turnFields(path),
      }));
    }
    const text = viewer.take();
    if (text === null) return null;
    return text.length < COMPRESS_FROM ? text : new TextEncoder().encode(text).buffer;
  }
  heartbeat() {
    const frame = JSON.stringify({ type: "hb", v: "replay", protocolVersion: 1, minClientProtocolVersion: 1 });
    for (const viewer of this.viewers.values()) if (viewer.greeted) viewer.direct.push(frame);
  }

  // ---- HTTP ---------------------------------------------------------------------------

  /** The answer to one request, read now. */
  answer(url, init) {
    const body = typeof init.body === "string" ? JSON.parse(init.body) : {};
    if (url.pathname === "/api/history") return this.#history(url.searchParams);
    if (url.pathname === "/api/version")
      return { protocolVersion: 1, minClientProtocolVersion: 1, releaseId: "replay", capabilities: ["receipt-session-binding-v1"] };
    if (url.pathname === "/api/prompt") {
      // Let the simulated writer take the message as before, even across a
      // restart. Its receipt names the file, never the conditional address
      // the phone had to use for the POST.
      const path = body.commandId.startsWith("after1-") ? body.sessionPath.replace(/#unchanged$/, "") : body.sessionPath;
      this.#sentTo.set(body.commandId, { path, text: body.text });
      if (path !== this.#path) this.inbox.push({ type: "session_follow", from: path });
      if (body.delivery === "interrupt") this.#omp.abort();
      this.#omp.take({ text: body.text, command: body.commandId }, body.delivery);
      return this.#receipt(body.commandId, null, body.sessionPath);
    }
    if (url.pathname.startsWith("/api/receipts/")) return this.#receipt(decodeURIComponent(url.pathname.slice("/api/receipts/".length)), url.searchParams);
    if (url.pathname === "/api/rpc" && body.command === "remove_queued_message") {
      const prompt = body.sessionPath === this.#path ? this.#omp.withdraw(body.params.itemId) : null;
      return { ok: true, data: { removed: prompt !== null, ...(prompt ? { text: prompt.text } : {}) } };
    }
    if (url.pathname === "/api/rpc" && body.command === "get_state")
      return { data: this.#pid === null ? { sessionModelPending: false, source: "file" }
        : { queuedMessages: body.sessionPath === this.#path ? this.#omp.queue() : { steering: [], followUp: [] }, sessionModelPending: false, source: "live" } };
    if (url.pathname === "/api/abort") {
      this.#omp.abort();
      return { stopped: true };
    }
    return {};
  }
  #receipt(commandId, query, requested) {
    let progress = this.#omp.progress(commandId);
    const sessionPath = this.#sentTo.get(commandId)?.path;
    // Of a prompt handed to a desktop nobody tells the daemon more than that (src/server/http/prompt.rs send_to_desktop).
    if (progress && this.#owner === "bridge") progress = { createdAt: progress.createdAt, updatedAt: progress.createdAt, state: "forwarded" };
    // The phone asks after a prompt whose answer it lost. "Never heard of it" is what makes it send again.
    const written = progress && query?.get("written") === "true" && query.get("session") === sessionPath &&
      this.#written(commandId, progress);
    return progress && {
      ok: true,
      ...written && { written },
      receipt: { commandId, sessionPath, ...progress },
      receiptBinding: { version: 1, requestedSessionPath: requested ?? sessionPath, canonicalSessionPath: sessionPath },
    };
  }
  // src/authority/receipt_proof.rs. Only the POST, receipt times and
  // complete file lines are evidence, not the simulator's command-to-row map.
  #written(commandId, progress) {
    if (!["agent_interrupted", "agent_accepted_outcome_untracked"].includes(progress.code)) return;
    const { path, text } = this.#sentTo.get(commandId), file = this.file(path);
    if (!file) return;
    let found;
    for (const { entry, start } of file.lines) {
      if (file.torn && entry === file.lines.at(-1).entry || file.lines.at(-1).end - start > 8 * 1024 * 1024) continue;
      if (entry.message?.role !== "user" || entry.message.content.map(part => part.text).join("") !== text) continue;
      const at = entry.message.timestamp;
      if (at < progress.createdAt || at > progress.updatedAt) continue;
      for (const [other, sent] of this.#sentTo) {
        if (other === commandId || sent.path !== path || sent.text !== text) continue;
        const r = this.#omp.progress(other);
        if (r && r.createdAt <= at && (r.state !== "completed" || r.updatedAt >= at)) return;
      }
      if (found || !entry.id) return;
      found = { id: entry.id, at };
    }
    return found;
  }
  #history(query) {
    const path = query.get("session"), omp = this.file(path);
    const id = query.get("id"), limit = Math.min(200, Number(query.get("limit") ?? 50));
    const cursor = ["after", "before"].find((name) => query.has(name));
    const at = cursor ? resolve(omp, Number(query.get(cursor)), id, cursor === "after" ? "end" : "start") : null;
    const page = cursor && at === null ? { entries: [], endOffset: 0, lost: true }
      : cursor === "after" ? { ...readForward(omp, at), from: at } : readBackward(omp, at, limit);
    return {
      ...page, ...(cursor === "after" ? { more: page.entries.length >= FORWARD_LIMIT } : {}),
      sessionModelPending: false, sessionModel: {}, ...this.#turnFields(path),
    };
  }
}
