// A browser with no clock of its own, for driving the real controller and store.
//
// Everything the runtime reads from the platform (timers, frames, the clock,
// sockets, fetch, IndexedDB, visibility) is replaced by an object the replay
// moves by hand, so one schedule always gives one result. Nothing under
// `web/src` is replaced: the modules are bundled once and run as shipped.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { rolldown } from "../../../node_modules/rolldown/dist/index.mjs";
import { memoryIndexedDb } from "../memory-indexeddb.mjs";
import { root } from "../react-dom.mjs";

// Rows for a new day are part of what the reader scrolls through.
process.env.TZ = "UTC";
const RealDate = Date;
const realImmediate = setImmediate;
/** One macrotask: every promise chain already started has run to its next real wait. */
export const drained = () => new Promise((done) => realImmediate(done));

const FRAME_MS = 16;

/** Small, fast and seedable; the schedule and every browser-side random come from one of these. */
export function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Timers, intervals and frames in due order. Time only moves in `advance` and `freeze`. */
class Clock {
  now = 1_700_000_000_000;
  #next = 1;
  #timers = new Map();

  setTimeout(callback, ms = 0, ...args) {
    return this.#add(callback, args, Math.max(0, Number(ms) || 0), null);
  }
  setInterval(callback, ms = 0, ...args) {
    const every = Math.max(1, Number(ms) || 0);
    return this.#add(callback, args, every, every);
  }
  /** Frames stop while the page is hidden, as a browser's do. */
  frame(callback) {
    const id = this.#add(callback, null, FRAME_MS - (this.now % FRAME_MS), null);
    this.#timers.get(id).frame = true;
    return id;
  }
  clear(id) {
    this.#timers.delete(id);
  }
  #add(callback, args, ms, every) {
    const id = this.#next++;
    this.#timers.set(id, { id, callback, args, due: this.now + ms, every, frame: false });
    return id;
  }
  #due(limit) {
    let first = null;
    for (const timer of this.#timers.values()) {
      if (timer.due > limit || (timer.frame && document.visibilityState === "hidden")) continue;
      if (!first || timer.due < first.due || (timer.due === first.due && timer.id < first.id)) first = timer;
    }
    return first;
  }
  async advance(ms) {
    const end = this.now + ms;
    for (let timer = this.#due(end); timer; timer = this.#due(end)) {
      this.now = Math.max(this.now, timer.due);
      if (timer.every === null) this.#timers.delete(timer.id);
      else timer.due = this.now + timer.every;
      timer.callback(...(timer.args ?? [this.now]));
      await drained();
    }
    this.now = end;
  }
  /** The phone slept: time passed and no page code ran. Overdue timers fire on the next `advance`. */
  freeze(ms) {
    this.now += ms;
  }
  reset() {
    this.#timers.clear();
  }
  get pending() {
    return this.#timers.size;
  }
}

export const clock = new Clock();

const listeners = () => {
  const map = new Map();
  return {
    addEventListener(type, listener) {
      const all = map.get(type) ?? [];
      if (!all.includes(listener)) map.set(type, [...all, listener]);
    },
    removeEventListener(type, listener) {
      map.set(type, (map.get(type) ?? []).filter((known) => known !== listener));
    },
    dispatchEvent(event) {
      for (const listener of map.get(event.type) ?? []) listener.call(undefined, event);
      return true;
    },
  };
};

/** What the network does with a dial, a request or a decode; one replay installs itself here. */
export const network = {
  /** @type {(socket: FakeWebSocket) => void} */
  dial() {},
  /** @type {(request: { url: URL, init: RequestInit, resolve: Function, reject: Function }) => void} */
  request() {},
  /** @type {(finish: () => void) => void} */
  decode(finish) {
    finish();
  },
};

export class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  onopen = null;
  onmessage = null;
  onerror = null;
  onclose = null;
  constructor(url) {
    this.url = new URL(String(url));
    this.readyState = FakeWebSocket.CONNECTING;
    this.binaryType = "blob";
    network.dial(this);
  }
  send(data) {
    this.sent?.(data);
  }
  close() {
    if (this.readyState >= FakeWebSocket.CLOSING) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.closed?.();
  }
}

function installGlobals() {
  const random = { next: prng(1) };
  const storage = new Map();
  const databases = new Map();
  const define = (name, value) => Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  define("window", globalThis);
  Object.assign(globalThis, listeners());
  define("location", { origin: "http://daemon.test", href: "http://daemon.test/", hash: "", search: "", pathname: "/" });
  define("document", { visibilityState: "visible", ...listeners() });
  define("navigator", { onLine: true, userAgent: "replay" });
  define("localStorage", {
    get length() { return storage.size; },
    key: (index) => [...storage.keys()][index] ?? null,
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => void storage.set(key, String(value)),
    removeItem: (key) => void storage.delete(key),
    clear: () => storage.clear(),
  });
  define("indexedDB", {
    open(name, version) {
      if (!databases.has(name)) databases.set(name, memoryIndexedDb());
      return databases.get(name).indexedDB.open(name, version);
    },
  });
  define("IDBKeyRange", {
    bound: (lower, upper, lowerOpen = false, upperOpen = false) => ({ lower, upper, lowerOpen, upperOpen }),
  });
  define("BroadcastChannel", undefined);
  define("WebSocket", FakeWebSocket);
  define("crypto", {
    randomUUID: () => Array.from({ length: 4 }, () => Math.floor(random.next() * 2 ** 32).toString(16).padStart(8, "0")).join("-"),
    getRandomValues: (array) => {
      for (let i = 0; i < array.length; i++) array[i] = Math.floor(random.next() * 256);
      return array;
    },
  });
  define("performance", { now: () => clock.now - 1_700_000_000_000 });
  define("Date", class extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(clock.now);
      else super(...args);
    }
    static now() {
      return clock.now;
    }
  });
  define("setTimeout", (callback, ms, ...args) => clock.setTimeout(callback, ms, ...args));
  define("clearTimeout", (id) => clock.clear(id));
  define("setInterval", (callback, ms, ...args) => clock.setInterval(callback, ms, ...args));
  define("clearInterval", (id) => clock.clear(id));
  define("requestAnimationFrame", (callback) => clock.frame(callback));
  define("cancelAnimationFrame", (id) => clock.clear(id));
  Math.random = () => random.next();
  AbortSignal.timeout = (ms) => {
    const controller = new AbortController();
    clock.setTimeout(() => controller.abort(new DOMException("The operation timed out.", "TimeoutError")), ms);
    return controller.signal;
  };
  define("fetch", (input, init = {}) => new Promise((resolve, reject) => {
    const signal = init.signal;
    if (signal?.aborted) return reject(signal.reason);
    const request = { url: new URL(String(input)), init, resolve, reject, settled: false };
    signal?.addEventListener("abort", () => {
      if (request.settled) return;
      request.settled = true;
      reject(signal.reason);
    }, { once: true });
    network.request(request);
  }));
  // Frames of 4 KB and over arrive compressed and decode asynchronously. Only
  // that they finish later, and in what order, matters here; the bytes do not.
  const text = new TextDecoder();
  define("DecompressionStream", class {});
  define("Blob", class {
    constructor(parts) { this.parts = parts; }
    stream() { return { pipeThrough: () => this.parts[0] }; }
  });
  define("Response", class {
    constructor(body) { this.body = body; }
    text() { return new Promise((resolve) => network.decode(() => resolve(text.decode(this.body)))); }
  });
  return { random, storage, databases };
}

let loaded = null;
let session = 0;

/** The shipped modules, bundled once per process. */
async function bundle() {
  const src = (path) => JSON.stringify(resolve(root, "web/src", path));
  const build = await rolldown({
    input: "replay",
    platform: "node",
    logLevel: "silent",
    resolve: { alias: { "@": resolve(root, "web/src") } },
    transform: { define: { "import.meta.env": JSON.stringify({ VITE_PROTOCOL_VERSION: 1, VITE_RELEASE_ID: "replay" }) } },
    plugins: [{
      name: "replay-entry",
      resolveId: (id) => (id === "replay" ? "\0replay" : null),
      load: (id) => (id === "\0replay" ? `
        export { OmpSessionController } from ${src("runtime/omp-session-controller.ts")};
        export { createOmpStore, selectIsStale, selectSessionTurn } from ${src("runtime/omp-store.ts")};
        export { projectPendingIntents } from ${src("runtime/browser-pending-presentation.ts")};
        export { pendingIntentActions } from ${src("runtime/browser-pending-actions.ts")};
        export { writtenAt } from ${src("runtime/transcript-record.ts")};
        export { filterAbandoned } from ${src("runtime/branch-view.ts")};
        export { entriesToTranscript, slotOf } from ${src("domain/messages.ts")};
        export { buildTimeline } from ${src("domain/timeline.ts")};
        export { reportChatSocket, reportLinkOk } from ${src("runtime/link-state.ts")};
      ` : null),
    }],
  });
  const directory = await mkdtemp(resolve(tmpdir(), "pulse-replay-"));
  try {
    const file = resolve(directory, "app.mjs");
    await build.write({ file, format: "esm", sourcemap: "inline", codeSplitting: false });
    const surface = installGlobals();
    return { app: await import(pathToFileURL(file).href), ...surface };
  } finally {
    await build.close();
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * The modules, with a clean phone behind them: nothing stored, nothing
 * scheduled, a fresh pairing. Module state is keyed by pairing token and
 * session path, so a new pair of each isolates one replay from the next.
 */
export async function freshPhone(seed) {
  loaded ??= await bundle();
  const { app, random, storage, databases } = loaded;
  clock.reset();
  // A whole day on: what the modules remember from the last replay is stale, and it is the same time of day for all.
  clock.now += 86_400_000;
  app.reportLinkOk();
  app.reportChatSocket("none");
  random.next = prng(seed ^ 0x5eed);
  storage.clear();
  for (const database of databases.values()) database.clear();
  document.visibilityState = "visible";
  // One length for every name: they are part of what is weighed on its way to the phone.
  const name = String(++session).padStart(8, "0");
  return {
    app, token: `token-${name}`, path: `/sessions/replay-${name}.jsonl`,
    /** The chats saved on the device, as the release before this one left them: without a word on where their rows stand. */
    age: () => {
      for (const database of databases.values()) for (const { place, ...record } of database.rows("history")) if (place) database.inject(record, "history");
    },
  };
}
