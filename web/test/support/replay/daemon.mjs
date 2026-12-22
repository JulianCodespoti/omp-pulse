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

// ---- src/server/ws.rs: one client's queue ----------------------------------------

class Viewer {
  visible = true;
  /** A tail was skipped while hidden: one resync is owed on return. */
  owed = false;
  /** Sent ahead of the queue, in order: the bundle, replays, heartbeats. */
  direct = [];
  greeted = false;
  #queue = [];
  #bytes = 0;
  #stalled = false;
  #chains = [];

  /** Something was thrown away, and nothing may say it again for a while: `take_owed_live`. */
  #owesLive = false;
  #live;

  constructor(cap, cut, limit, live) {
    this.#live = live;
    this.cap = cap;
    this.cut = cut;
    this.limit = limit;
  }
  get headroom() {
    return !this.#stalled && this.#queue.length < this.cap && this.#bytes < QUEUE_BYTES;
  }
  get waiting() {
    return this.direct.length + this.#queue.length + (this.greeted ? 0 : 1) + (this.#owesLive && this.#live() ? 1 : 0);
  }
  push(frame) {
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
      if (drop < 0) return this.resync("queue overflow");
      this.#bytes -= this.#queue[drop].frame.text.length;
      this.#queue.splice(drop, 1);
      this.#owesLive = true;
    }
  }
  /** Everything pending is gone; one order to refetch is left in its place. */
  resync(reason) {
    const frame = resyncFrame(reason);
    this.#queue = [{ frame, collapsed: false }];
    this.#bytes = frame.text.length;
    this.#stalled = true;
    this.#owesLive = true;
  }
  /** The skipped-tail recovery keeps what was queued and adds its order behind it. */
  requestResync(reason) {
    if (this.#queue.some((entry) => entry.frame.seq === 0)) return;
    if (this.#queue.length >= this.cap) return this.resync(reason);
    const frame = resyncFrame(reason);
    this.#queue.push({ frame, collapsed: false });
    this.#bytes += frame.text.length;
    this.#stalled = true;
  }
  fullToResync() {
    if (!this.#stalled) this.resync("queue full");
  }
  /** The next frame as this client gets it: a delta only on the exact text it extends. */
  take() {
    if (this.direct.length > 0) return this.direct.shift();
    const entry = this.#queue.shift();
    if (!entry) {
      const live = this.#owesLive ? this.#live() : null;
      this.#owesLive = false;
      if (live) this.#chains = [];
      return live;
    }
    const { frame, collapsed } = entry;
    this.#bytes -= frame.text.length;
    this.#stalled = false;
    const at = this.#chains.findIndex(([key]) => key === frame.key);
    const inStep = frame.delta && !collapsed && at >= 0 && this.#chains[at][1] === frame.delta.base;
    if (frame.seq === 0) this.#chains = [];
    else if (frame.key !== null && !frame.key.startsWith("partial:")) {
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

export class SimDaemon {
  /** Events omp sent that the router has not reached. File changes race them. */
  inbox = [];
  viewers = new Map();
  #omp;
  #path;
  #cap;
  #owner;
  #revision = 1;
  #turn = "idle";
  #activity = null;
  #seq = 0;
  #epoch = 0;
  #chains = new Map();
  #stamped = null;
  #sequence = 0;
  #cut = null;
  #tail = null;
  #watching = true;
  #marked = null;
  #lastEntries = null;

  constructor({ omp, path, owner, cap }) {
    this.#omp = omp;
    this.#path = path;
    this.#owner = owner;
    this.#cap = cap;
    omp.emit = (event) => this.#hear(event);
  }

  /** The desktop link (extensions/omp-pulse-control.ts): with nobody looking, tokens become marks. */
  #hear(event) {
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
    const watching = [...this.viewers.values()].some((viewer) => viewer.visible);
    if (watching === this.#watching) return;
    this.#watching = watching;
    this.#marked = null;
    if (watching && this.#omp.live && this.#owner === "bridge")
      this.inbox.push({ type: "message_update", message: { ...this.#omp.live.message, content: this.#omp.live.message.content.map((part) => ({ ...part })) } });
  }

  get running() {
    return this.#turn === "running";
  }
  authority() {
    return {
      daemonInstanceId: "daemon", revision: this.#revision, bindingEpoch: 1,
      owner: { kind: this.#owner, pid: 7 }, turn: this.#turn, confidence: "confirmed", connection: "connected",
      observedAt: clock.now, activity: this.#activity,
      capabilities: { read: true, stream: true, control: true, send: true, stop: true, queue: true, interrupt: true },
    };
  }
  #turnFields() {
    const activity = this.#activity;
    return {
      running: this.#turn === "running", at: clock.now, sessionState: this.authority(),
      now: activity && { state: activity.kind, since: activity.since, turnStartedAt: activity.turnStartedAt, tools: activity.tools, ...(activity.tool ? { tool: activity.tool } : {}) },
    };
  }

  // ---- src/bin/omp-pulse/main.rs handle_child_event ----------------------------------

  /** Route up to `n` waiting events to the sockets. */
  route(n = Infinity) {
    for (; n > 0 && this.inbox.length > 0; n--) this.#route(this.inbox.shift());
  }
  #route(event) {
    this.#sequence += 1;
    this.#observe(event);
    this.#record(event);
    if (this.viewers.size > 0) this.#broadcast(this.#encode(event));
    else if (event.type === "message_end" || event.type === "agent_end") this.#chains.clear();
    if (event.type === "agent_start" || event.type === "agent_end")
      this.#broadcast(this.#plain({ type: "activity", path: this.#path, ...this.#turnFields() }));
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
    } else if (event.type === "agent_end" && event.isTerminal !== false) {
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
  #broadcast(frame) {
    for (const viewer of this.viewers.values()) viewer.push(frame);
  }
  /** `broadcast::Lagged`: events are lost for good and every client is told to refetch. */
  lag() {
    this.inbox = [];
    this.#chains.clear();
    this.#cut = null;
    for (const viewer of this.viewers.values()) viewer.resync("lagged");
  }

  // ---- src/sessions/watcher.rs drain -------------------------------------------------

  watch() {
    const tail = this.#tail, omp = this.#omp;
    if (!tail) return;
    const { extent, newline } = fileView(omp);
    // Lines moved: the end of another one stands before the offset, or nothing does.
    if (extent < tail.offset || tail.mark !== this.#mark(tail.offset)) {
      Object.assign(tail, { offset: newline, size: extent, version: omp.version, mark: this.#mark(newline) });
      return this.#broadcast(this.#plain({ type: "poll" }));
    }
    if (extent === tail.size && omp.version === tail.version) return;
    const rewritten = extent === tail.size;
    Object.assign(tail, { size: extent, version: omp.version });
    if (rewritten) return this.#broadcast(this.#plain({ type: "poll" }));
    for (; ;) {
      if (!this.#hasAudience()) {
        tail.offset = newline;
        tail.mark = this.#mark(newline);
        for (const viewer of this.viewers.values()) {
          if (viewer.visible) viewer.requestResync("hidden");
          else viewer.owed = true;
        }
        return;
      }
      const from = tail.offset, { entries, endOffset } = readForward(omp, from);
      tail.offset = endOffset;
      tail.mark = this.#mark(endOffset);
      if (entries.length === 0) break;
      this.#lastEntries = { type: "entries", from, to: endOffset, entries };
      this.#broadcast(this.#plain(this.#lastEntries));
    }
    if (omp.torn && tail.offset === newline)
      this.#broadcast(this.#plain({ type: "partial", text: omp.lines.at(-1).text.slice(0, extent - newline), offset: newline }, `partial:${newline}`));
  }
  /** The last bytes before an offset, which is where a line ended when it was reached. */
  #mark(offset) {
    const line = this.#omp.lines.findLast((other) => other.end <= offset);
    return line ? `${offset - line.end}:${line.text.slice(-63)}` : "";
  }
  #hasAudience() {
    const looking = [...this.viewers.values()].filter((viewer) => viewer.visible);
    if (looking.some((viewer) => viewer.headroom)) return true;
    for (const viewer of looking) viewer.fullToResync();
    return false;
  }
  /** The same batch twice, as after a rewrite moved lines past the watcher's offset. */
  repeat() {
    if (this.#lastEntries) this.#broadcast(this.#plain(this.#lastEntries));
  }

  // ---- src/server/http/socket.rs handle_ws ----------------------------------------------

  attach(socket) {
    const cut = this.#cut;
    const viewer = new Viewer(this.#cap, cut, Number(socket.url.searchParams.get("limit") ?? 50),
      () => this.#cut && JSON.stringify({ type: "live", live: { sequence: this.#cut.sequence, daemonInstanceId: "daemon", bindingEpoch: 1, message: this.#cut.message, tools: this.#cut.tools } }));
    this.viewers.set(socket, viewer);
    if (!this.#tail) {
      const { extent, newline } = fileView(this.#omp);
      this.#tail = { offset: newline, size: extent, version: this.#omp.version, mark: this.#mark(newline) };
    }
    this.#audience();
    return viewer;
  }
  detach(socket) {
    if (!this.viewers.delete(socket)) return;
    if (this.viewers.size === 0) this.#tail = null;
    this.#audience();
  }
  setVisible(socket, visible) {
    const viewer = this.viewers.get(socket);
    if (!viewer || viewer.visible === visible) return;
    viewer.visible = visible;
    if (visible && viewer.owed) {
      viewer.owed = false;
      viewer.requestResync("hidden");
    }
    this.#audience();
  }
  /** The next frame for this socket, or null. The bundle is read when it is sent, after the queue began to fill. */
  frame(socket) {
    const viewer = this.viewers.get(socket);
    if (!viewer) return null;
    if (!viewer.greeted) {
      viewer.greeted = true;
      const { entries, nextBefore, endOffset } = readBackward(this.#omp, null, viewer.limit);
      const { cut } = viewer;
      const live = cut && this.#turn === "running" && cut.turnStart === this.#activity?.turnStartedAt
        ? { sequence: cut.sequence, daemonInstanceId: "daemon", bindingEpoch: 1, message: cut.message, tools: cut.tools } : null;
      viewer.direct.unshift(JSON.stringify({ type: "event", event: { type: "extension_ui_snapshot", requests: [] } }));
      viewer.direct.unshift(JSON.stringify({
        type: "bundle", live, state: null, etag: "x", interrupted: null,
        history: { entries, endOffset, fileSize: this.#omp.size, nextBefore, sessionModelPending: false, sessionModel: {} },
        ...this.#turnFields(),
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
      if (body.delivery === "interrupt") this.#omp.abort();
      this.#omp.take({ text: body.text, command: body.commandId }, body.delivery);
      return this.#receipt(body.commandId);
    }
    if (url.pathname.startsWith("/api/receipts/")) return this.#receipt(decodeURIComponent(url.pathname.slice("/api/receipts/".length)));
    if (url.pathname === "/api/rpc" && body.command === "get_state")
      return { data: { queuedMessages: this.#omp.queue(), sessionModelPending: false, source: "live" } };
    if (url.pathname === "/api/abort") {
      this.#omp.abort();
      return { stopped: true };
    }
    return {};
  }
  #receipt(commandId) {
    const progress = this.#omp.progress(commandId);
    // The phone asks after a prompt whose answer it lost. "Never heard of it" is what makes it send again.
    return progress && {
      ok: true,
      receipt: { commandId, sessionPath: this.#path, ...progress, updatedAt: clock.now },
      receiptBinding: { version: 1, requestedSessionPath: this.#path, canonicalSessionPath: this.#path },
    };
  }
  #history(query) {
    const id = query.get("id"), limit = Math.min(200, Number(query.get("limit") ?? 50));
    const cursor = ["after", "before"].find((name) => query.has(name));
    const at = cursor ? resolve(this.#omp, Number(query.get(cursor)), id, cursor === "after" ? "end" : "start") : null;
    const page = cursor && at === null ? { entries: [], endOffset: 0, lost: true }
      : cursor === "after" ? { ...readForward(this.#omp, at), from: at } : readBackward(this.#omp, at, limit);
    return {
      ...page, ...(cursor === "after" ? { more: page.entries.length >= FORWARD_LIMIT } : {}),
      sessionModelPending: false, sessionModel: {}, ...this.#turnFields(),
    };
  }
}
