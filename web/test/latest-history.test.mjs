import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { rolldown } from "../node_modules/rolldown/dist/index.mjs";

// Exercise the production controller and store without starting Vite, a daemon,
// sockets or a provider. Only transport and unrelated model/tool side effects
// are replaced; history normalization, ledger, eviction and fencing are real.
const root = fileURLToPath(new URL("../../", import.meta.url));
const directory = await mkdtemp(resolve(tmpdir(), "pulse-latest-unit-"));
after(() => rm(directory, { recursive: true, force: true }));
const bundle = await rolldown({
  input: "history-fixture",
  plugins: [{
    name: "history-fixture",
    resolveId: (id) => id === "history-fixture" ? "\0history-fixture" : null,
    load: (id) => id === "\0history-fixture" ? `
      export { OmpSessionController } from ${JSON.stringify(resolve(root, "web/src/runtime/omp-session-controller.ts"))};
      export { createOmpStore, selectIsStale } from ${JSON.stringify(resolve(root, "web/src/runtime/omp-store.ts"))};
      export { pageOfTail, peekHotTail, tailOf } from ${JSON.stringify(resolve(root, "web/src/runtime/offline-cache.ts"))};
      export { clearTimelineMarkers, timelineMarkers } from ${JSON.stringify(resolve(root, "web/src/domain/timeline.ts"))};
      export { addMarkers } from ${JSON.stringify(resolve(root, "web/src/runtime/session-markers.ts"))};
    ` : null,
  }],
  platform: "node",
  resolve: { alias: { "@": resolve(root, "web/src") } },
  transform: { define: { "import.meta.env": JSON.stringify({ VITE_PROTOCOL_VERSION: 1, VITE_RELEASE_ID: "unit" }) } },
});
await bundle.write({ file: resolve(directory, "controller.mjs"), format: "esm", codeSplitting: false });
await bundle.close();
const { OmpSessionController, addMarkers, clearTimelineMarkers, createOmpStore, pageOfTail, peekHotTail, selectIsStale, tailOf, timelineMarkers } = await import(pathToFileURL(resolve(directory, "controller.mjs")).href);
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const path = "/tmp/synthetic.jsonl";
const entry = (n) => ({ type: "message", id: `u${n}`, parentId: n ? `u${n - 1}` : null, message: { role: "user", content: [{ type: "text", text: `u${n}` }] } });
const ids = (store) => store.getState().messages.map((message) => message.sourceEntryId);
const rows = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `u${from + i}`);

/** The whole controller. Building it asks for a page, which this process has none of; nothing here needs one afterwards. */
function build(store) {
  const { window, document } = globalThis;
  globalThis.window = globalThis.document = { visibilityState: "visible", addEventListener() {}, removeEventListener() {}, setInterval: () => 0, clearInterval() {} };
  try {
    const controller = new OmpSessionController(store, "", "http://synthetic.invalid");
    controller.upkeep.stopOfflineTicker();
    return controller;
  } finally {
    Object.assign(globalThis, { window, document });
  }
}

/**
 * A session file of the turns `u0` to `u<last>`, ten bytes a line, and a chat
 * that holds `held`, the first and last of them. Reads are answered from the
 * file, two lines a page, as the daemon answers them; `f.gate` holds an answer back.
 */
function fixture({ cap = 4, atBottom = true, held = [8, 9], last = 9 } = {}) {
  const reads = [];
  const store = createOmpStore();
  store.getState().beginSession(path);
  const controller = build(store);
  const f = {
    controller, store, reads, last, perPage: 2, gate: null,
    span: (from, to) => ({ entries: Array.from({ length: to - from + 1 }, (_, i) => entry(from + i)), nextBefore: from ? from * 10 : null, endOffset: (to + 1) * 10 }),
    /** omp appends turns, and the daemon says so. */
    grow(turns) {
      const from = (f.last + 1) * 10, { entries } = f.span(f.last + 1, f.last + turns);
      f.last += turns;
      controller.pages.takePage(entries, { from, to: from + turns * 10, isNews: true });
    },
  };
  Object.assign(controller.chat, { path, generation: 1 });
  Object.assign(controller.owner, { adoptSessionModelEntries: () => {}, adoptPlanEntries: () => {} });
  Object.assign(controller.pages, {
    windowMessages: cap, atBottom, lowerHalf: atBottom, persistCurrentTail: () => {},
    fetchHistory: async (_path, options) => {
      reads.push(options);
      const { before, after } = options, { perPage } = f;
      const page = after !== undefined
        ? { ...f.span(after / 10, Math.min(f.last, after / 10 + perPage - 1)), from: after, more: after / 10 + perPage - 1 < f.last }
        : f.span(Math.max(0, (before ?? (f.last + 1) * 10) / 10 - perPage), (before ?? (f.last + 1) * 10) / 10 - 1);
      const gate = f.gate;
      if (gate) await gate.promise;
      return f.answer ? f.answer(options, page) : page;
    },
  });
  controller.pages.takeTail(f.span(...held), true);
  // The daemon has said the file goes on, too far to read while the reader is up here.
  if (last > held[1]) controller.pages.takePage([entry(last)], { from: last * 10, to: (last + 1) * 10, isNews: true });
  if (last > held[1]) store.getState().apply({ type: "behind" });
  return f;
}

test("an earlier page still on its way cannot join the rows a jump to the newest replaced", async () => {
  const f = fixture({ atBottom: false, last: 29 });
  assert.ok(f.store.getState().evictedBottom > 0);
  const gate = f.gate = deferred();
  const old = f.controller.loadEarlier();
  f.gate = null;
  assert.equal(await f.controller.jumpToLatest(), true);
  assert.deepEqual(ids(f.store), rows(28, 29));
  gate.resolve();
  await old;
  assert.deepEqual(ids(f.store), rows(28, 29));
  assert.equal(f.store.getState().historyCursor, 280);
  assert.equal(f.controller.pages.earlierInFlight, false);
  assert.equal(f.store.getState().loadingEarlier, false);
});

test("however the file was paged, the chat holds no more than its window", async () => {
  const f = fixture({ cap: 3, atBottom: false });
  await f.controller.loadEarlier();
  assert.deepEqual(ids(f.store), rows(6, 7));
  assert.equal(f.store.getState().evictedBottom, 2);
});

test("lines the file gains before its first page is read are not the chat", () => {
  const f = fixture();
  f.store.getState().beginSession("/tmp/opening.jsonl");
  assert.equal(f.controller.pages.takePage([entry(9)], { from: 90, to: 100, isNews: true }), false);
  assert.deepEqual(ids(f.store), []);
  assert.equal(f.store.getState().historyCursor, null, "nothing invites the reader to page up from there");
  f.controller.pages.takeTail(f.span(6, 8));
  assert.deepEqual(ids(f.store), rows(6, 8));
  assert.equal(f.store.getState().transcript.heard, 100, "the chat knows that the file goes on");
});

for (const how of ["later", "resync"]) {
  test(`a partial ${how} page must not say the last message has arrived, even briefly`, async t => {
    globalThis.document = { visibilityState: "visible" };
    t.after(() => { delete globalThis.document; });
    const f = fixture({ cap: 60, last: 49 });
    f.controller.owner.seedQueuedMessages = async () => {};
    // The reader has reached the bottom of the first page, not of the chat.
    // A resync means the old byte offset no longer tells us how much follows.
    f.store.getState().apply({ type: "adrift" });
    const ends = [];
    const stop = f.store.subscribe(state => {
      if (state.evictedBottom === 0) ends.push(state.transcript.lines.at(-1)?.id);
    });
    if (how === "later") await f.controller.loadLater();
    else await f.controller.recovery.catchUp("resync");
    stop();
    const last = how === "later" ? 11 : 19;
    assert.deepEqual(ids(f.store), rows(8, last), "no jump over unread messages");
    assert.deepEqual(ends, [], "not even one notification can put the live reply below a gap");
    assert.equal(f.store.getState().evictedBottomAfter, 10 * (last + 1));
    assert.equal(await f.controller.loadLater(), true);
    assert.deepEqual(ids(f.store), rows(8, last + 2));
    assert.equal(await f.controller.jumpToLatest(), true, "an explicit jump still reaches the end");
    assert.deepEqual(ids(f.store), rows(48, 49));
    assert.equal(f.store.getState().evictedBottom, 0);
  });
}

test("an overtaken page saying more cannot reopen a gap the other read has filled", async () => {
  const f = fixture({ cap: 60, last: 19 });
  const gate = f.gate = deferred();
  const late = f.controller.loadLater();
  f.controller.pages.takeTail(f.span(8, 19));
  assert.equal(f.store.getState().evictedBottom, 0);
  gate.resolve();
  await late;
  assert.deepEqual(ids(f.store), rows(8, 19));
  assert.equal(f.store.getState().evictedBottom, 0);
});

test("an older page does not make the chat forget that newer rows follow", async () => {
  const f = fixture({ atBottom: false });
  f.store.getState().apply({ type: "behind" });
  await f.controller.loadEarlier();
  assert.ok(f.store.getState().evictedBottom > 0, "scrolling down goes on to them");
  await f.controller.loadLater();
  assert.equal(f.store.getState().evictedBottom, 0, "until the file has no more");
});

test("a jump to the newest rows gets there in a file that has got shorter, and the chat goes on with it", async () => {
  const f = fixture({ atBottom: false, last: 29 });
  assert.ok(f.store.getState().evictedBottom > 0);
  f.last = 10;
  assert.equal(await f.controller.jumpToLatest(), true);
  assert.equal(f.store.getState().evictedBottom, 0);
  f.grow(1);
  assert.deepEqual(ids(f.store), rows(9, 11));
});

test("an older page says nothing of where a rewritten file ends now", async () => {
  const f = fixture({ last: 9 });
  f.store.getState().apply({ type: "adrift" });
  await f.controller.loadEarlier();
  // Lines after the held ones moved: these are not what follows, though the offset reads as if they were.
  assert.equal(f.controller.pages.takePage([entry(12)], { from: 100, to: 110, isNews: true }), false);
  assert.deepEqual(ids(f.store), rows(6, 9));
});

for (const starts of [false, true])
  test(`frames lost far back: a reader at the end gets the newest page${starts ? ", unless he starts to scroll while it is on its way" : ""}`, async (t) => {
    globalThis.document = { visibilityState: "visible" };
    t.after(() => { delete globalThis.document; });
    const f = fixture({ cap: 60 });
    f.controller.owner.seedQueuedMessages = async () => {};
    f.last = 49;
    f.answer = (options, page) => {
      if (options.after === undefined && starts) f.controller.pages.atBottom = false;
      return page;
    };
    await f.controller.recovery.catchUp("resync");
    // Five pages of two lines each are read on the way.
    assert.deepEqual(ids(f.store), starts ? rows(8, 19) : rows(48, 49));
    assert.equal(f.store.getState().evictedBottom > 0, starts);
    assert.equal(f.reads.length, 6, "and none of them twice");
  });

test("a failed latest read cannot put a partial page in place of the reply on screen", async t => {
  const retries = [];
  globalThis.document = { visibilityState: "visible" };
  globalThis.window = { setTimeout: fn => retries.push(fn), clearTimeout() {} };
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  const f = fixture({ cap: 60 });
  const { recovery, pages, owner } = f.controller;
  owner.seedQueuedMessages = async () => {};
  f.last = 49;
  f.store.getState().apply({ type: "reply-end", reply: { id: "live:reply", role: "assistant", text: "Last reply", parts: [], startedAt: 3000 } });
  f.answer = ({ after }, page) => {
    if (after !== undefined) return page;
    // Pull down while the tail is in flight, with only the live row on screen.
    pages.viewportMetrics = () => ({ awaitsNewest: false, onScreen: () => ({ atEnd: true }) });
    throw new Error("lost tail");
  };
  assert.equal(await recovery.catchUpWithResult("ws-open"), false);
  assert.deepEqual(f.store.getState().messages.map(row => row.text), ["u8", "u9", "Last reply"]);
  assert.equal(recovery.resyncPending, true);
  assert.equal(retries.length, 1);
  recovery.skipCooldown();
  retries[0]();
  await new Promise(setImmediate);
  assert.equal(f.reads.length, 12, "five pages and the tail, twice");
  assert.equal(retries.length, 1, "a broken tail cannot cause an endless retry");
  assert.equal(recovery.resyncPending, true);
  assert.match(f.store.getState().error, /lost tail/);
  f.answer = undefined;
  await recovery.reloadHistory();
  assert.equal(recovery.resyncPending, false);
  assert.deepEqual(f.store.getState().transcript.saved.map(row => row.sourceEntryId), rows(48, 49));
});

for (const cap of [4, 60])
  test(`a reply being read has a place above the newest page (window ${cap})`, async t => {
    globalThis.document = { visibilityState: "visible" };
    t.after(() => { delete globalThis.document; });
    const f = fixture({ cap });
    const { recovery, pages, owner, live } = f.controller;
    owner.seedQueuedMessages = async () => {};
    f.last = 49;
    const message = n => ({ role: "assistant", api: "test", model: "one", provider: "test", timestamp: 1_700_000_000_000 + n, content: [{ type: "text", text: `Reply ${n}` }] });
    live.commitStreamingMessage(message(45));
    pages.viewportMetrics = () => ({ scrollHeight: 10_000, clientHeight: 500, awaitsNewest: false, onScreen: () => ({ atEnd: true }) });
    f.answer = ({ before, id }, page) => {
      if (before !== undefined) assert.equal(id, `u${before / 10}`, "find the page by id even if the file changed length");
      return { ...page, entries: page.entries.map(row => ({ ...row, message: message(Number(row.id.slice(1))) })) };
    };
    const hasReply = () => f.store.getState().messages.some(row => row.text === "Reply 45");
    assert.ok(hasReply());
    let missed = false;
    const stop = f.store.subscribe(() => { if (!hasReply()) missed = true; });
    await recovery.catchUp("resync");
    stop();
    assert.equal(missed, false, "keep the row through the whole read");
    if (cap === 4) {
      assert.deepEqual(ids(f.store), rows(44, 45));
      assert.equal(f.store.getState().evictedBottomAfter, 460);
      assert.equal(await f.controller.loadLater(), true);
      assert.deepEqual(ids(f.store), rows(44, 47));
      assert.equal(await f.controller.loadLater(), true);
      assert.deepEqual(ids(f.store), rows(46, 49));
    } else assert.deepEqual(ids(f.store), rows(44, 49), "join through the newest reply once");
    assert.equal(f.store.getState().evictedBottom, 0);
    assert.equal(f.store.getState().endOffset, 500);
  });

for (const oldEnd of [100, 2300, 2320, 10_000]) {
  test(`reopening past a gap after a rewrite: a phone at byte ${oldEnd} sees the same latest turns as a cold one`, async (t) => {
    globalThis.document = { visibilityState: "visible" };
    t.after(() => { delete globalThis.document; });
    const f = fixture({ cap: 400 });
    // The warm copy ends at u9. While away, omp prunes old output and writes 220 entries.
    f.controller.pages.takeTail({ ...f.span(8, 9), nextBefore: oldEnd - 20, endOffset: oldEnd }, true);
    f.last = 229;
    const newest = f.span(210, 229);
    assert.equal(f.controller.pages.takeTail(newest), false, "the opening page and the cached rows have no common id");
    f.answer = ({ after, id }, page) => {
      // The daemon locates u9 by id in the rewritten file, then fills one forward page.
      if (after === oldEnd && id === "u9") return { ...f.span(10, 209), from: 100, more: true };
      return page;
    };
    await f.controller.recovery.closeGap(newest);
    assert.equal(f.reads[0].id, "u9");
    assert.equal(ids(f.store).at(-1), "u229", "the file got shorter, not older");
    assert.deepEqual(ids(f.store), rows(210, 229));
    assert.equal(f.store.getState().endOffset, 2300);
    f.grow(1);
    f.perPage = 200;
    await f.controller.loadEarlier();
    await f.controller.loadEarlier();
    assert.deepEqual(ids(f.store), rows(0, 230), "read back across the gap and keep the next live row once");
  });
}

test("a resync overtaking the gap read invalidates the old socket bundle", async (t) => {
  globalThis.document = { visibilityState: "visible" };
  t.after(() => { delete globalThis.document; });
  const f = fixture({ cap: 400 });
  f.last = 229;
  f.perPage = 200;
  const tail = f.span(210, 229);
  assert.equal(f.controller.pages.takeTail(tail), false);
  const gate = f.gate = deferred();
  const opening = f.controller.recovery.closeGap(tail);
  // What the resync stands for may include a rewrite. No part of that
  // earlier bundle is a safe place to resume the next read from.
  f.last = 230;
  f.controller.recovery.skipCooldown();
  f.store.getState().apply({ type: "adrift" });
  await f.controller.recovery.catchUp("resync");
  assert.equal(f.reads.length, 1);
  f.gate = null;
  gate.resolve();
  await opening;
  assert.equal(f.reads[1]?.id, "u9", "resume after the last joined row, not the discarded bundle");
  assert.deepEqual(ids(f.store), rows(8, 230));
});

test("a socket bundle overtaken by the HTTP opening cannot rewind the phone while the next read is deferred", async (t) => {
  globalThis.document = { visibilityState: "hidden" };
  t.after(() => { delete globalThis.document; });
  const f = fixture({ held: [210, 229], last: 229, cap: 400 });
  const late = f.span(90, 109);
  assert.equal(f.controller.pages.takeTail(late), false);
  await f.controller.recovery.closeGap(late);
  assert.equal(f.reads.length, 0);
  assert.deepEqual(ids(f.store), rows(210, 229), "an unjoined page is not necessarily newer");
  globalThis.document.visibilityState = "visible";
  await f.controller.recovery.catchUp("resync");
  assert.equal(f.reads[0].id, "u229");
  assert.deepEqual(ids(f.store), rows(210, 229));
});

test("a larger socket bundle must not replace a newer HTTP opening when the phone sleeps", async t => {
  globalThis.document = { visibilityState: "hidden" };
  t.after(() => { delete globalThis.document; });
  const f = fixture({ held: [210, 229], last: 229, cap: 400 });
  const late = { ...f.span(90, 109), nextBefore: 9800, endOffset: 10000 };
  assert.equal(f.controller.pages.takeTail(late), false);
  await f.controller.recovery.closeGap(late);
  assert.equal(f.reads.length, 0);
  assert.deepEqual(ids(f.store), rows(210, 229));
  globalThis.document.visibilityState = "visible";
  await f.controller.recovery.catchUp("resync");
  assert.equal(f.reads[0].id, "u229");
});

for (const result of ["failed", "more"]) {
  test(`a larger socket bundle loses the race with HTTP before the next read says ${result}`, async t => {
    globalThis.document = { visibilityState: "visible" };
    globalThis.window = { setTimeout: () => 1, clearTimeout() {} };
    t.after(() => { delete globalThis.document; delete globalThis.window; });
    const f = fixture({ held: [210, 229], last: 229, cap: 400 });
    f.controller.opening.openingHistory = { path, generation: 1, pageApplied: true, settled: true };
    f.controller.owner.seedQueuedMessages = async () => {};
    f.answer = (_q, page) => {
      if (result === "failed") throw new Error("failed one read");
      return page;
    };
    if (result === "more") f.last = 234;
    const history = { ...f.span(90, 109), nextBefore: 9800, endOffset: 10000 };
    f.controller.frames.handleFrame({ type: "bundle", history }, 1, path);
    await new Promise(setImmediate);
    assert.equal(f.reads[0]?.id, "u229");
    assert.equal(ids(f.store).at(-1), `u${f.last}`);
    assert.ok(ids(f.store).includes("u229"));
  });
}

test("a backward read can still precede a title without an id, but a live frame cannot", async () => {
  const f = fixture({ cap: 10 });
  f.controller.pages.takeTail({ entries: [{ type: "title", title: "Example" }, { ...entry(9), parentId: "u7" }], nextBefore: 80, endOffset: 100 }, true);
  assert.equal(f.controller.pages.takePage([entry(15)], { from: 70, to: 80, isNews: true }), false);
  await f.controller.loadEarlier();
  assert.deepEqual(ids(f.store), ["u6", "u7", "u9"]);
});

test("a page that starts where the chat ends, but shares no line with it, is not what follows", () => {
  const f = fixture();
  assert.equal(f.controller.pages.takeTail({ entries: [entry(20), entry(21)], nextBefore: 100, endOffset: 120 }), false);
  assert.deepEqual(ids(f.store), rows(8, 9));
  // The file was rewritten, so the next frame's offsets are not those of the held lines either.
  assert.equal(f.controller.pages.takePage([entry(22)], { from: 100, to: 110, isNews: true }), false);
  assert.deepEqual(ids(f.store), rows(8, 9));
});

test("a live frame after pruning can start on the right byte with the wrong parent", async (t) => {
  globalThis.document = { visibilityState: "visible" };
  t.after(() => { delete globalThis.document; });
  const f = fixture({ cap: 20 });
  // An id-less title at the join says nothing about where u12 belongs.
  const joined = f.controller.pages.takePage([{ type: "title" }, entry(12), entry(13)], { from: 100, to: 130, isNews: true });
  assert.deepEqual(ids(f.store), ["u8", "u9"]);
  assert.equal(joined, false);
  assert.equal(f.store.getState().transcript.heard, 130);
  f.answer = ({ after, id }) => {
    assert.deepEqual([after, id], [100, "u9"]);
    return { ...f.span(10, 13), from: 90, endOffset: 130 };
  };
  await f.controller.recovery.catchUp("gap");
  assert.deepEqual(ids(f.store), rows(8, 13));
  assert.equal(f.controller.pages.takePage([entry(14)], { from: 130, to: 140, isNews: true }), true);
  assert.deepEqual(ids(f.store), rows(8, 14));
});

test("a real move to a parent outside the held rows still takes effect after the read by id", async (t) => {
  globalThis.document = { visibilityState: "visible" };
  t.after(() => { delete globalThis.document; });
  const f = fixture();
  const moved = { ...entry(10), parentId: "u1" };
  const reload = deferred();
  f.controller.pages.onBranchLeft = reload.resolve;
  f.answer = () => ({ entries: [moved], from: 100, endOffset: 110 });
  assert.equal(f.controller.pages.takePage([moved], { from: 100, to: 110, isNews: true }), false);
  await f.controller.recovery.catchUp("gap");
  assert.deepEqual(ids(f.store), ["u10"]);
  await reload.promise;
});

test("a reader further up keeps his rows when the conversation goes on far from an earlier turn", async (t) => {
  globalThis.document = { visibilityState: "visible" };
  t.after(() => { delete globalThis.document; });
  const f = fixture({ cap: 30, atBottom: false });
  f.controller.owner.seedQueuedMessages = async () => {};
  const onward = (line) => line.id === "u10" ? { ...line, parentId: "u8" } : line;
  f.answer = (_options, page) => ({ ...page, entries: page.entries.map(onward) });
  f.last = 19;
  f.controller.pages.takePage([onward(entry(10))], { from: 100, to: 110, isNews: true });
  await new Promise(setImmediate);
  assert.deepEqual(ids(f.store), ["u8", ...rows(10, 19)], "without the turn omp left, and without a gap");
});

test("an empty failure heard after the next message was saved does not come back under it", () => {
  const f = fixture(), at = Date.now(), next = entry(10);
  next.message.timestamp = at;
  f.controller.pages.takePage([next], { from: 100, to: 110, isNews: true });
  const fail = (startedAt) => f.store.getState().apply({
    type: "reply-end", reply: { id: `live:${startedAt}`, role: "assistant", text: "", parts: [], errorMessage: "context overflow", stopReason: "error", startedAt },
  });
  fail(at - 1000);
  assert.deepEqual(ids(f.store), rows(8, 10));
  fail(at + 1000);
  assert.equal(f.store.getState().messages.at(-1).errorMessage, "context overflow", "one that began after it is what came of it");
});

test("a jump whose page comes after the newest rows were read another way takes none of them away", async () => {
  const f = fixture({ cap: 10, atBottom: false, last: 29 });
  const gate = f.gate = deferred();
  const slow = f.controller.jumpToLatest();
  f.gate = null;
  assert.equal(await f.controller.jumpToLatest(), true);
  f.grow(1);
  assert.deepEqual(ids(f.store), rows(28, 30));
  gate.resolve();
  assert.equal(await slow, false, "nothing is missing: the reader is just taken to the end");
  assert.deepEqual(ids(f.store), rows(28, 30));
});

test("a cancelled latest visit cannot replace the visible history", async () => {
  const f = fixture({ atBottom: false, last: 29 });
  const original = f.store.getState();
  let current = true;
  const gate = f.gate = deferred();
  const latest = f.controller.jumpToLatest(() => current);
  current = false;
  gate.resolve();
  assert.equal(await latest, false);
  assert.equal(f.store.getState(), original);
});

test("a changed session rejects the old tail", async () => {
  const f = fixture({ atBottom: false, last: 29 });
  const gate = f.gate = deferred();
  const latest = f.controller.jumpToLatest();
  f.controller.chat.path = "/tmp/new.jsonl";
  f.controller.chat.generation++;
  f.store.getState().beginSession(f.controller.chat.path);
  const fresh = f.store.getState();
  gate.resolve();
  assert.equal(await latest, false);
  assert.equal(f.store.getState(), fresh);
});

test("scrolling up reads the page above and moves the cursor", async () => {
  const f = fixture();
  assert.equal(await f.controller.loadEarlier(), true);
  assert.deepEqual(ids(f.store), rows(6, 9));
  assert.equal(f.store.getState().historyCursor, 60);
  assert.equal(f.controller.pages.earlierInFlight, false);
  assert.equal(f.store.getState().loadingEarlier, false);
});

test("a page with nothing to show still moves the cursor, so the next read goes further", async () => {
  const f = fixture({ cap: 10 });
  f.answer = (options, page) => options.before === 80 ? { ...page, entries: page.entries.map(({ id, parentId }) => ({ type: "custom", customType: "note", id, parentId })) } : page;
  assert.equal(await f.controller.loadEarlier(), true);
  assert.deepEqual(ids(f.store), rows(8, 9));
  assert.equal(await f.controller.loadEarlier(), true);
  assert.deepEqual(ids(f.store), ["u4", "u5", "u8", "u9"]);
});

test("a read that fails says so and leaves the place to try again from", async () => {
  const f = fixture();
  f.answer = () => { throw new Error("offline"); };
  assert.equal(await f.controller.loadEarlier(), false);
  assert.equal(f.store.getState().error, "offline");
  assert.equal(f.store.getState().loadingEarlier, false);
  f.answer = null;
  assert.equal(await f.controller.loadEarlier(), true);
  assert.deepEqual(ids(f.store), rows(6, 9));
});

test("a reveal beyond the cap retains its target through paint, live growth and viewport reports", async () => {
  const f = fixture();
  const current = () => true;
  assert.equal(await f.controller.revealEntry("u4", current), "revealed");
  assert.deepEqual(f.reads.map((read) => read.before), [80, 60]);
  assert.deepEqual(ids(f.store), rows(4, 7));
  assert.equal(f.controller.pages.atBottom, true, "reveal does not change the reported viewport edge");
  assert.equal(f.store.getState().evictedBottom, 2);
  assert.equal(await f.controller.loadEarlier(), true);
  assert.equal(f.reads.length, 2, "auto-prefetch must not push the target out before landing");
  f.controller.setAtBottom(false);
  f.controller.setAtBottom(true);
  for (let i = 0; i < 20; i++) {
    f.grow(1);
    assert.deepEqual(ids(f.store), rows(4, 7));
  }
  assert.equal(f.reads.length, 2, "pre-landing edge reports must not trigger a tail replacement");
  f.controller.setAtBottom(false);
  f.controller.releaseRevealedEntry("u4", current);
  assert.equal(f.controller.pages.revealWindow, null);
  f.grow(1);
  assert.deepEqual(ids(f.store), rows(4, 7), "a new turn cannot join a window that stops short of it");
  assert.equal(f.store.getState().evictedBottom, 23);
});

test("a reveal asks for as much as the window can hold, in one read", async () => {
  const f = fixture({ held: [28, 29], last: 29 });
  f.perPage = 4;
  const current = () => true;
  assert.equal(await f.controller.revealEntry("u27", current), "revealed");
  assert.equal(f.reads[0].limit, 4);
  assert.deepEqual(ids(f.store), rows(24, 27));
  f.controller.releaseRevealedEntry("u27", current);
});

test("overlapping reveals share in-flight history and only the latest may retain ownership", async () => {
  const f = fixture();
  const oldCurrent = () => true;
  const newCurrent = () => true;
  const gate = f.gate = deferred();
  const first = f.controller.revealEntry("u4", oldCurrent);
  const second = f.controller.revealEntry("u4", newCurrent);
  f.gate = null;
  gate.resolve();
  assert.equal(await first, "unreachable");
  assert.equal(await second, "revealed");
  assert.deepEqual(f.reads.map((read) => read.before), [80, 60]);
  f.controller.releaseRevealedEntry("u4", oldCurrent);
  f.grow(1);
  assert.ok(ids(f.store).includes("u4"), "a stale same-entry release cannot release the newer landing");
  f.controller.releaseRevealedEntry("u4", newCurrent);
  assert.equal(f.controller.pages.revealWindow, null);
});

test("a jump to the newest rows cancels the whole reveal instead of continuing from its new cursor", async () => {
  const f = fixture({ atBottom: false, last: 29 });
  const gate = f.gate = deferred();
  const reveal = f.controller.revealEntry("u4");
  await new Promise((r) => setTimeout(r, 0));
  f.gate = null;
  assert.equal(await f.controller.jumpToLatest(), true);
  gate.resolve();
  assert.equal(await reveal, "unreachable");
  assert.deepEqual(ids(f.store), rows(28, 29));
  assert.equal(f.controller.pages.revealWindow, null);
});

for (const method of ["loadEarlier", "loadLater", "revealEntry"]) {
  test(`${method}: a switched-away-and-back generation cannot alter the new session`, async () => {
    const f = fixture({ atBottom: false, last: 29 });
    const gate = f.gate = deferred();
    const pending = f.controller[method]("u4");
    f.controller.chat.generation += 2;
    f.controller.pages.earlierInFlight = f.controller.pages.laterInFlight = false;
    f.store.getState().beginSession(path);
    f.controller.pages.takeTail(f.span(20, 21), true);
    f.store.getState().setLoadingEarlier(true);
    const fresh = f.store.getState();
    gate.resolve();
    const result = await pending;
    if (method === "revealEntry") assert.equal(result, "unreachable");
    assert.equal(f.store.getState(), fresh, "including loading and error state, not just message rows");
    assert.equal(f.controller.pages.earlierInFlight, false);
  });
}

test("cancelled reveals restore viewport policy and cannot continue paging", async () => {
  const f = fixture();
  let current = true;
  const gate = f.gate = deferred();
  const pending = f.controller.revealEntry("u4", () => current);
  current = false;
  gate.resolve();
  assert.equal(await pending, "unreachable");
  assert.equal(f.reads.length, 1);
  assert.equal(f.controller.pages.revealWindow, null);
  assert.equal(f.controller.pages.atBottom, true);
});

test("an unreachable reveal has a request bound and leaves no viewport override", async () => {
  const f = fixture({ held: [998, 999], last: 999 });
  assert.equal(await f.controller.revealEntry("missing"), "unreachable");
  assert.equal(f.reads.length, 20);
  assert.equal(f.controller.pages.revealWindow, null);
  assert.equal(f.controller.pages.atBottom, true);
});

test("scrolling back down reads the dropped span by cursor and slides the window, and up again the same", async () => {
  const f = fixture({ atBottom: false, held: [6, 9] });
  f.perPage = 4;
  assert.equal(await f.controller.loadEarlier(), true);
  assert.deepEqual(ids(f.store), rows(2, 5));
  assert.equal(f.store.getState().evictedBottom, 4);
  assert.equal(f.store.getState().evictedBottomAfter, 60, "reading forward resumes where the dropped page began");

  f.grow(2);
  assert.deepEqual(ids(f.store), rows(2, 5), "a new row cannot join a window that stops short of the newest");
  assert.equal(f.store.getState().evictedBottom, 6);

  f.reads.length = 0;
  assert.equal(await f.controller.loadLater(), true);
  assert.deepEqual(f.reads.map((read) => read.after), [60], "reaching the held end reads on; it does not reseed from the tail");
  assert.deepEqual(ids(f.store), rows(6, 9), "the far (oldest) end is shed");
  assert.equal(f.store.getState().historyCursor, 60);
  assert.equal(f.store.getState().evictedBottom, 2, "the pill stays until the newest row is reached");
  assert.equal(await f.controller.loadLater(), true);
  assert.deepEqual(ids(f.store).slice(-2), rows(10, 11));
  assert.equal(f.store.getState().evictedBottom, 0);

  const oldest = Number(ids(f.store)[0].slice(1));
  assert.equal(await f.controller.loadEarlier(), true);
  assert.equal(ids(f.store)[0], `u${oldest - 4}`, "what was shed above comes back by scrolling up");
});

test("a bottom report never reads a dropped tail back by itself", async () => {
  // A tool-heavy window renders short enough to report "at the bottom" while
  // the reader scrolls UP; reading the tail back then shed the top LoadEarlier
  // had just loaded. Only LoadLater, heading down, reads on.
  const f = fixture({ atBottom: false, held: [6, 9] });
  f.perPage = 4;
  assert.equal(await f.controller.loadEarlier(), true);
  assert.ok(f.store.getState().evictedBottom > 0);
  f.reads.length = 0;
  f.controller.setAtBottom(true);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(f.reads.length, 0);
  assert.deepEqual(ids(f.store), rows(2, 5));
});

for (const method of ["loadLater", "loadEarlier"]) {
  test(`${method}: a place the file no longer has is given up for the tail`, async () => {
    const f = fixture({ atBottom: false, last: 29 });
    f.answer = (options, page) => options.before === undefined && options.after === undefined ? page : { entries: [], lost: true };
    assert.equal(await f.controller[method](), true);
    assert.deepEqual(ids(f.store), rows(28, 29));
    assert.equal(f.store.getState().evictedBottom, 0);
  });
}

test("the tail read on opening joins the longer window painted from the cache, and reading up goes on above it", async () => {
  const f = fixture({ cap: 50, held: [4, 9] });
  f.controller.pages.takeTail(f.span(8, 9));
  assert.deepEqual(ids(f.store), rows(4, 9), "the painted rows are not shrunk to the page and read again");
  assert.equal(f.store.getState().historyCursor, 40);
  f.perPage = 4;
  assert.equal(await f.controller.loadEarlier(), true);
  assert.deepEqual(ids(f.store), rows(0, 9));
});

test("what is kept for reopening is a few screens of the newest rows, from where a read began", async () => {
  const f = fixture({ cap: 400, held: [0, 29], last: 29 });
  for (let page = 0; page < 3; page++) f.grow(30);
  const tail = tailOf(f.store.getState().transcript);
  assert.deepEqual(tail.messages.map((message) => message.sourceEntryId), rows(60, 119));
  assert.equal(tail.place.from, 600, "reading up goes on from there");
});

for (const waiting of [true, false]) {
  test(`idle history is fetched but not mounted; a scroll reuses the ${waiting ? "in-flight" : "ready"} page once`, async () => {
    const f = fixture({ cap: 10 });
    const gate = f.gate = deferred();
    f.controller.prefetchEarlier();
    f.controller.prefetchEarlier();
    assert.equal(f.reads.length, 1);
    if (!waiting) { gate.resolve(); await new Promise(resolve => setImmediate(resolve)); }
    assert.equal(f.store.getState().loadingEarlier, false);
    assert.deepEqual(ids(f.store), rows(8, 9));
    assert.equal(f.store.getState().historyCursor, 80);
    const pending = f.controller.loadEarlier();
    if (waiting) gate.resolve();
    assert.equal(await pending, true);
    assert.equal(f.reads.length, 1);
    assert.deepEqual(ids(f.store), rows(6, 9));
    assert.equal(f.store.getState().historyCursor, 60);
  });
}

for (const change of ["visit", "failure"]) {
  test(`an idle history page is discarded on ${change} change`, async () => {
    const f = fixture({ cap: 10 });
    f.answer = (_options, page) => { if (change === "failure") throw new Error("offline"); return { ...page, entries: [entry(7)] }; };
    f.controller.prefetchEarlier();
    await new Promise(resolve => setImmediate(resolve));
    f.answer = null;
    if (change === "visit") f.controller.chat.generation++;
    assert.equal(await f.controller.loadEarlier(), true);
    assert.equal(f.reads.length, 2);
    assert.deepEqual(ids(f.store), rows(6, 9));
  });
}

test("a scroll cannot apply an in-flight speculative page after the window moved", async () => {
  const f = fixture({ cap: 10, atBottom: false, last: 29 });
  const gate = f.gate = deferred();
  f.controller.prefetchEarlier();
  const loading = f.controller.loadEarlier();
  f.gate = null;
  await f.controller.jumpToLatest();
  gate.resolve();
  await loading;
  assert.deepEqual(ids(f.store), rows(28, 29));
  assert.equal(f.store.getState().historyCursor, 280);
  assert.equal(f.store.getState().loadingEarlier, false);
});

test('Timeline Edit reads one exact off-branch prompt with photos, not a truncated preview or the loaded tail', async () => {
  const f = fixture();
  const prompt = entry(2);
  prompt.message.content.push({type:'image', mimeType:'image/png', data:'blob:sha256:aaaaaaaa'});
  f.answer = () => ({ entries: [prompt] });
  const result = await f.controller.readEditablePrompt(path, 'u2', 321);
  assert.equal(result.sourceEntryId, 'u2');
  assert.equal(result.text, 'u2');
  assert.equal(result.parts[1].src, 'blob:sha256:aaaaaaaa');
  assert.deepEqual(f.reads, [{ before: 321, limit: 1 }]);
  assert.deepEqual(ids(f.store), rows(8, 9));
  assert.equal(f.store.getState().historyCursor, 80);
});

test('a stale cursor or another visit can never select a different prompt for editing', async () => {
  const f = fixture();
  assert.equal((await f.controller.readEditablePrompt(path, 'u9', null)).sourceEntryId, 'u9');
  assert.equal(await f.controller.readEditablePrompt(path, 'u3', null), null);
  assert.equal(f.reads.length, 0);
  const gate = f.gate = deferred();
  const read = f.controller.readEditablePrompt(path, 'u2', 30);
  f.controller.chat.generation++;
  gate.resolve();
  assert.equal(await read, null);
  f.gate = null;
  f.answer = () => ({ entries: [entry(1)] });
  assert.equal(await f.controller.readEditablePrompt(path, 'u2', 30), null);
  assert.equal(await f.controller.readEditablePrompt('another', 'u9', 30), null);
});

const saved = (n) => ({ id: `u${n}`, sourceEntryId: `u${n}`, role: "user", text: `u${n}`, parts: [{ kind: "text", text: `u${n}` }], createdAt: new Date(n) });
for (const [what, page, kept] of [["one that shares rows with it", [4, 6], rows(4, 6)], ["one from far on", [8, 9], rows(8, 9)]])
  test(`a copy that does not know where its rows stand is shown until a page is read: ${what}`, () => {
    const f = fixture();
    f.store.getState().beginSession("/tmp/old-copy.jsonl");
    f.store.getState().apply({ type: "page", page: pageOfTail({ messages: [saved(3), saved(4)], savedAt: 1, stale: true }) });
    assert.deepEqual(ids(f.store), rows(3, 4));
    assert.equal(tailOf(f.store.getState().transcript), null, "nor is it saved as one that knows");
    f.controller.pages.takeTail(f.span(...page));
    assert.deepEqual(ids(f.store), kept);
    assert.equal(f.store.getState().historyCursor, page[0] * 10, "reading up goes on from the page");
  });

for (const [what, messages, shown] of [["with rows shows them, and that they are old", [saved(3)], rows(3, 3)], ["with nothing to show says what went wrong", [], []]])
  test(`the computer cannot be reached: a copy of an earlier release ${what}`, async () => {
    const f = fixture(), { controller, store } = f, settled = deferred();
    store.getState().beginSession(path);
    controller.pages.fetchHistory = async () => { throw new Error("no route"); };
    Object.assign(controller.socket, { reviveSocket: () => {}, platformOffline: () => false });
    const opening = {
      generation: 1, path, cachedTail: Promise.resolve({ messages, savedAt: 7, stale: true }), startedAt: 0,
      painted: false, pageApplied: false, fallbackStarted: false, settled: false, warmTimer: null, fallbackTimer: null, resolve: settled.resolve,
    };
    controller.opening.startInitialHistoryFallback(opening);
    await settled.promise;
    assert.deepEqual(ids(store), shown);
    assert.equal(store.getState().staleHistory?.savedAt, shown.length > 0 ? 7 : undefined);
    assert.equal(store.getState().error === null, shown.length > 0, "a chat that shows nothing gives a reason");
    assert.equal(selectIsStale(store.getState()), true, "and nothing is known of where it ends");
    controller.pages.takeTail({ entries: [], nextBefore: null, endOffset: 0 });
    assert.equal(selectIsStale(store.getState()), false);
  });

const sent = (id, text) => ({ id: `local:${id}`, role: "user", text, parts: [{ kind: "text", text }], createdAt: new Date(1_000) });
const written = (text) => ({ type: "message", id: "asked", parentId: "u9", timestamp: 6_000, message: { role: "user", timestamp: 5_000, content: [{ type: "text", text }] } });
test("a command omp writes out stands above its answer, and its line takes its place", () => {
  const { store, controller } = fixture({ cap: 60 }), { apply } = store.getState();
  controller.sends.getSavedPrompts = () => [{ commandId: "a", text: "/review it", state: "forwarded", receipt: { createdAt: 4_900, updatedAt: 5_000 } }];
  apply({ type: "sent", message: sent("a", "/review it"), waits: false });
  controller.sends.hearMessage(written("Look over it with care").message, false);
  assert.deepEqual(store.getState().transcript.waiting, []);
  controller.pages.takePage([written("Look over it with care")], { from: 100, to: 110, isNews: true });
  const last = store.getState().messages.at(-1);
  assert.equal(last.slotKey, "local:a");
  assert.equal(last.text, "Look over it with care");
  assert.equal(store.getState().transcript.unsaved.length, 0);
});
for (const [when, state, receipt] of [["is still on its way", "dispatching"], ["omp got at another time", "forwarded", { createdAt: 1_000, updatedAt: 1_100 }]])
  test(`a command that ${when} is not taken for what somebody typed at the computer`, () => {
    const { store, controller } = fixture({ cap: 60 });
    controller.sends.getSavedPrompts = () => [{ commandId: "a", text: "/review it", state, receipt }];
    store.getState().apply({ type: "sent", message: sent("a", "/review it"), waits: false });
    controller.sends.hearMessage(written("something else").message, false);
    controller.pages.takePage([written("something else")], { from: 100, to: 110, isNews: true });
    assert.deepEqual(store.getState().transcript.waiting.map((message) => message.id), ["local:a"]);
  });
test("of two messages with the same words omp takes the one it got as it made its own", () => {
  const { store, controller } = fixture({ cap: 60 });
  const receipt = (createdAt) => ({ state: "received", receipt: { createdAt, updatedAt: createdAt } });
  controller.sends.getSavedPrompts = () => [{ commandId: "a", text: "Go on", ...receipt(1_000) }, { commandId: "b", text: "Go on", ...receipt(5_000) }];
  for (const id of ["a", "b"]) store.getState().apply({ type: "sent", message: sent(id, "Go on"), waits: true });
  controller.sends.hearMessage(written("Go on").message, false);
  assert.deepEqual(store.getState().transcript.unsaved.map((message) => message.id), ["local:b"]);
  // Somebody at the computer had typed the same before either was there.
  controller.sends.hearMessage({ ...written("Go on").message, timestamp: 900 }, false);
  assert.deepEqual(store.getState().transcript.waiting.map((message) => message.id), ["local:a"]);
});
test("messages omp got in the same moment each keep their place", () => {
  const { store, controller } = fixture({ cap: 60 });
  controller.sends.getSavedPrompts = () => [];
  for (const id of ["One", "Two"]) {
    store.getState().apply({ type: "sent", message: sent(id, id), waits: true });
    controller.sends.hearMessage(written(id).message, false);
  }
  controller.pages.takePage([written("One")], { from: 100, to: 110, isNews: true });
  assert.deepEqual(store.getState().transcript.unsaved.map((message) => message.id), ["local:Two"]);
});
test("a skill is known by how it was asked for", () => {
  const { store, controller } = fixture({ cap: 60 });
  controller.sends.getSavedPrompts = () => [];
  for (const [id, text] of [["a", "/skill:one it"], ["b", "/skill:two it"]]) store.getState().apply({ type: "sent", message: sent(id, text), waits: false });
  const skill = { customType: "skill-prompt", content: "A long skill", display: true, details: { name: "two", args: "it" } };
  controller.sends.hearMessage({ role: "custom", timestamp: 5_000, ...skill }, false);
  assert.deepEqual(store.getState().transcript.unsaved.map((message) => message.id), ["local:b"]);
  controller.pages.takePage([{ type: "custom_message", id: "asked", parentId: "u9", timestamp: 6_000, ...skill }], { from: 100, to: 110, isNews: true });
  assert.equal(store.getState().transcript.unsaved.length, 0);
});

for (const removed of [true, false])
  test(`Edit or Remove on a message in omp's queue ${removed ? "takes it out of the chat" : "that omp has taken already leaves it there"}`, async () => {
    const { store, controller } = fixture();
    store.getState().apply({ type: "sent", message: sent("a", "Wait"), waits: true });
    controller.execRpc = async () => ({ data: { removed, text: "Wait" } });
    await controller.removeQueuedMessage("followUp", "Wait", "item");
    assert.equal(store.getState().transcript.waiting.length, removed ? 0 : 1);
  });

for (const [which, prompts, chips, itemId, left] of [
  ["the first", [], ["one", "two"], "one", "local:b"],
  ["the second", [], ["one", "two"], "two", "local:a"],
  ["the only one, beside one that was never sent,", [{ commandId: "a", state: "failed" }, { commandId: "b", state: "received", receipt: { createdAt: 1_000 } }], ["one"], "one", "local:a"],
])
  test(`Remove on ${which} of equal messages in omp's queue takes that one out of the chat`, async () => {
    const { store, controller } = fixture();
    controller.events.noteLocalActivity = () => {};
    controller.sends.getSavedPrompts = () => prompts;
    controller.execRpc = async () => ({ data: { removed: true, text: "Go on" } });
    for (const id of ["a", "b"]) store.getState().apply({ type: "sent", message: sent(id, "Go on"), waits: true });
    controller.frames.handleFrame({ type: "event", at: 2_000, event: { type: "queue_update", steering: [], followUp: chips.map(() => "Go on"), followUpIds: chips } }, 1, path);
    await controller.removeQueuedMessage("followUp", "Go on", itemId);
    assert.deepEqual(store.getState().transcript.waiting.map((message) => message.id), [left]);
  });

test("Remove on a command omp has written out takes that one out of the chat, not one omp got since", async () => {
  const queuedMessages = { steering: [], followUp: ["Look over it with care"], followUpIds: ["item"], liveSteered: 0 };
  // An event says when omp told of its queue. An answer can hold what got there after the question.
  for (const [isAnswer, had, left] of [[false, { a: 1_000, b: 3_000 }, ["local:b"]], [true, { a: 1_000 }, []]]) {
    const { store, controller } = fixture();
    controller.events.noteLocalActivity = () => {};
    Object.assign(controller.owner, { peekSessionState: async () => ({ queuedMessages }), peekFlight: { askedAt: 500 } });
    controller.sends.getSavedPrompts = () => Object.entries(had).map(([id, createdAt]) => ({ commandId: id, text: `/review ${id}`, state: "received", receipt: { createdAt, updatedAt: createdAt } }));
    controller.execRpc = async () => ({ data: { removed: true, text: queuedMessages.followUp[0] } });
    for (const id of Object.keys(had)) store.getState().apply({ type: "sent", message: sent(id, `/review ${id}`), waits: true });
    if (isAnswer) await controller.owner.seedQueuedMessages(1, path);
    else controller.frames.handleFrame({ type: "event", at: 2_000, event: { type: "queue_update", ...queuedMessages } }, 1, path);
    assert.deepEqual(store.getState().queuedMessages.followUp, queuedMessages.followUp);
    await controller.removeQueuedMessage("followUp", queuedMessages.followUp[0], "item");
    assert.deepEqual(store.getState().transcript.waiting.map((message) => message.id), left);
  }
});

for (const [what, owner, isGone] of [["ends", { kind: "none" }, true], ["is followed by another", { kind: "child", pid: 6 }, true], ["goes on", { kind: "child", pid: 5 }, false]])
  test(`omp's queue is ${isGone ? "gone" : "still there"} when its process ${what}`, () => {
    const { store, controller } = fixture(), queued = { steering: ["Wait"], followUp: [], liveSteered: 0 };
    let asked = 0;
    controller.sends.askForOutcomes = () => { asked += 1; };
    controller.live.commitStreamingMessage = () => {};
    controller.state.sessionStateEvidence = (source) => source;
    const state = (revision, owner) => ({ sessionState: {
      daemonInstanceId: "one", revision, bindingEpoch: 1, observedAt: revision, owner, turn: "running", confidence: "confirmed", connection: "connected",
      activity: null, capabilities: { read: true, send: true, queue: true },
    } });
    assert.ok(controller.state.reconcileSessionState(path, state(1, { kind: "child", pid: 5 })));
    store.getState().setQueuedMessages(queued);
    assert.ok(controller.state.reconcileSessionState(path, state(2, owner)));
    assert.deepEqual(store.getState().queuedMessages.steering, isGone ? [] : ["Wait"]);
    assert.equal(asked, isGone ? 1 : 0, "the daemon knows what became of the messages in it");
  });

for (const [state, asks] of [["forwarded", 1], ["completed", 0]])
  test(`after lost frames omp is asked for its queue ${asks ? "while a message can be in it" : "no more once every message is done"}`, (t) => {
    globalThis.document = { visibilityState: "visible" };
    t.after(() => { delete globalThis.document; });
    const { controller } = fixture();
    let asked = 0;
    controller.recovery.catchUp = async () => {};
    controller.owner.seedQueuedMessages = async () => { asked += 1; };
    controller.sends.getSavedPrompts = () => [{ commandId: "a", sessionPath: path, text: "Wait", state }];
    controller.frames.handleFrame({ type: "resync", reason: "overflow" }, 1, path);
    assert.equal(asked, asks);
  });

for (const noteFirst of [true, false])
  test(`a note ${noteFirst ? "before" : "after"} word of the writer's death retires only the unfinished reply`, () => {
    const { store, controller } = fixture({ cap: 60 });
    controller.sends.askForOutcomes = () => {};
    const worker = (revision, pid, turn = "running", daemonInstanceId = "one") => controller.state.reconcileSessionState(path, { sessionState: {
      daemonInstanceId, revision, bindingEpoch: revision, observedAt: revision, owner: { kind: "child", pid }, turn,
      confidence: "confirmed", connection: "connected", activity: null, capabilities: { read: true, stream: true },
    } });
    const model = { role: "assistant", api: "test", provider: "test", model: "one", timestamp: 3000 };
    const reply = { ...model, content: [{ type: "text", text: "Half a" }] };
    const texts = () => [...store.getState().messages, store.getState().streamingMessage].filter(Boolean).map(row => row.text);
    const note = () => controller.pages.takePage([{
      type: "custom_message", customType: "job", id: "note", parentId: "u9", timestamp: 5000, content: "Job done", display: true,
    }], { from: 100, to: 110, isNews: true });
    assert.ok(worker(1, 5));
    controller.live.setStreamingMessage(reply, "begins");
    store.getState().apply({ type: "sent", message: sent("pending", "Wait"), waits: true });
    if (noteFirst) {
      note();
      assert.ok(texts().includes("Half a"), "a job may finish during a reply");
      assert.ok(worker(2, 5, "idle", "next"));
      assert.ok(texts().includes("Half a"), "daemon replacement is not proof of a new writer");
      assert.equal(worker(7, 9, "idle"), false, "a delayed frame from the old daemon");
      assert.ok(texts().includes("Half a"));
    }
    assert.ok(worker(3, 6, "running", "next"));
    if (!noteFirst) {
      assert.ok(texts().includes("Half a"), "the file has not moved on yet");
      note();
    }
    assert.deepEqual(texts(), ["u8", "u9", "Job done", "Wait"]);
    controller.pages.takePage([{
      type: "message", id: "saved", parentId: "note", timestamp: 6000, message: { ...reply, content: [{ type: "text", text: "Half a loaf" }] },
    }], { from: 110, to: 120, isNews: true });
    assert.deepEqual(texts(), ["u8", "u9", "Job done", "Half a loaf", "Wait"], "a saved answer always wins");
  });

test("a note overtaking the socket still leaves a place for the reply it overtook", () => {
  const { store, controller } = fixture({ cap: 60 });
  const reply = (text, at = 3000) => ({ role: "assistant", api: "test", provider: "test", model: "one", timestamp: at, content: [{ type: "text", text }] });
  const shown = () => [...store.getState().messages, store.getState().streamingMessage].filter(Boolean).map(row => row.text);
  const note = (id, parentId, timestamp) => ({ type: "custom_message", customType: "job", id, parentId, timestamp, content: id, display: true });
  controller.pages.takePage([note("One", "u9", 2000), note("Two", "One", 4000), note("Three", "Two", 5000)], { from: 100, to: 130, isNews: true });
  controller.live.setStreamingMessage(reply("Half"), "begins");
  assert.deepEqual(shown(), ["u8", "u9", "One", "Half", "Two", "Three"]);
  controller.live.setStreamingMessage(reply("Half a loaf"));
  assert.deepEqual(shown(), ["u8", "u9", "One", "Half a loaf", "Two", "Three"]);
  controller.live.commitStreamingMessage();
  assert.deepEqual(shown(), ["u8", "u9", "One", "Half a loaf", "Two", "Three"]);
  // omp can save the whole answer after reporting the jobs. The file decides.
  controller.pages.takePage([{
    type: "message", id: "saved", parentId: "Three", timestamp: 6000, message: reply("Half a loaf"),
  }], { from: 130, to: 140, isNews: true });
  assert.deepEqual(shown(), ["u8", "u9", "One", "Two", "Three", "Half a loaf"]);
  const held = store.getState().messages;
  controller.live.setStreamingMessage(reply("Another", 7000), "begins");
  controller.live.setStreamingMessage(reply("Another loaf", 7000));
  assert.equal(store.getState().messages, held, "the usual stream changes only the live row");
  assert.equal(store.getState().streamingMessage.text, "Another loaf");
});

test("a note after a crash must not wipe an earlier error that omp never writes to the file", () => {
  const { store, controller } = fixture({ cap: 60 });
  controller.live.commitStreamingMessage({
    role: "assistant", api: "test", provider: "test", model: "one", timestamp: 3000, content: [], stopReason: "error", errorMessage: "Context full",
  });
  store.getState().apply({ type: "child-ended" });
  controller.pages.takePage([{
    type: "custom_message", customType: "job", id: "note", parentId: "u9", timestamp: 5000, content: "Job done", display: true,
  }], { from: 100, to: 110, isNews: true });
  assert.deepEqual(store.getState().messages.map(row => row.errorMessage ?? row.text), ["u8", "u9", "Context full", "Job done"]);
  controller.pages.takePage([written("Again")], { from: 110, to: 120, isNews: true });
  assert.ok(!store.getState().messages.some(row => row.errorMessage));
});

test("what a dead process had begun to say does not stand under the message sent after it", () => {
  const { store, controller } = fixture({ cap: 60 });
  store.getState().apply({ type: "reply", reply: { id: "live", role: "assistant", text: "Half a", parts: [{ kind: "text", text: "Half a" }], startKey: "start:3000", startedAt: 3_000 }, begins: true });
  assert.ok(store.getState().transcript.live);
  controller.pages.takePage([written("Again")], { from: 100, to: 110, isNews: true });
  assert.equal(store.getState().transcript.live, null);
});

for (const [who, view, rowsHeld] of [
  ["who has not touched it is taken to the end", { awaitsNewest: true, onScreen: () => ({ first: "u8", last: "u9", atEnd: true }) }, rows(48, 49)],
  ["who has pulled it down keeps his rows", { awaitsNewest: false, onScreen: () => ({ first: "u8", last: "u9", atEnd: true }) }, rows(8, 11)],
])
  test(`a chat shorter than the screen went on far while the phone was away: a reader ${who}`, async () => {
    // No scroll event ever said that he is at the end.
    const f = fixture({ cap: 60, atBottom: false });
    f.controller.pages.viewportMetrics = () => view;
    Object.assign(f.controller.recovery, { catchUpWithResult: async () => { f.controller.pages.takePage(f.span(10, 11).entries, { from: 100, to: 120, after: "u9" }); return false; } });
    f.last = 49;
    const newest = f.span(48, 49);
    f.controller.pages.takeTail(newest);
    await f.controller.recovery.closeGap(newest);
    assert.deepEqual(ids(f.store), rowsHeld);
  });

for (const [what, from, known] of [["lines nobody has read", 48, false], ["nothing", 10, true]])
  test(`plan mode is ${known ? "still known" : "asked for again"} after a jump over ${what}`, () => {
    const { store, controller, span } = fixture({ cap: 60 });
    let asked = 0;
    delete controller.owner.adoptPlanEntries;
    Object.assign(controller.owner, { planEntryAt: 5, planFromReply: false, seedQueuedMessages: async () => { asked += 1; } });
    store.getState().setPlanMode({ enabled: true });
    controller.pages.takeTail(span(from, from + 1), true);
    assert.deepEqual(store.getState().planMode, known ? { enabled: true } : null);
    assert.equal(asked, known ? 0 : 1);
  });

test("a chat opened on its saved copy has the lines between its messages", (t) => {
  t.after(clearTimelineMarkers);
  const { controller, store } = fixture(), marker = { key: "marker:model:e1", label: "Switched to Opus", at: 5, icon: "model" };
  delete controller.pages.persistCurrentTail;
  addMarkers(store, [marker]);
  controller.pages.persistCurrentTail(path);
  clearTimelineMarkers();
  const copy = peekHotTail(path);
  assert.deepEqual(copy.messages.map((message) => message.id), rows(8, 9));
  const again = fixture();
  again.store.getState().beginSession(path);
  again.controller.opening.paintCachedTail({ startedAt: 0, painted: false }, copy);
  assert.deepEqual(timelineMarkers(0), [marker]);
});

test("a chat read again from its end keeps the notes that stand between the rows above, on the branch it went on from", async (t) => {
  t.after(clearTimelineMarkers);
  const f = fixture({ cap: 60, held: [2, 5], last: 5 });
  const note = (id, parentId) => ({ type: "title_change", id, parentId, title: id, timestamp: 1 });
  const follow = (id, parentId) => ({ ...entry(9), id, parentId });
  const lines = [entry(2), note("kept", "u2"), follow("u3", "kept"), entry(4), note("left", "u4"), follow("u5", "left")];
  f.controller.pages.takeTail({ entries: lines, nextBefore: 20, endOffset: 80 }, true);
  assert.deepEqual(timelineMarkers(0).map(({ entryId }) => entryId), ["kept", "left"]);
  // The conversation went on from an earlier turn, and the page of its end starts below the first note.
  f.answer = () => ({ entries: [...lines.slice(3), follow("u6", "u4")], nextBefore: 50, endOffset: 90 });
  f.controller.owner.seedQueuedMessages = async () => {};
  assert.equal(await f.controller.reloadBranch(), true);
  assert.deepEqual(timelineMarkers(0).map(({ entryId }) => entryId), ["kept"]);
});

test("a message that waited long for its turn stays when the newest page comes without its line yet", () => {
  const { store, controller } = fixture({ cap: 60 });
  store.getState().apply({ type: "sent", message: sent("a", "Wait"), waits: true });
  const now = 1_700_000_000_000;
  controller.sends.hearMessage({ role: "user", timestamp: now, content: [{ type: "text", text: "Wait" }] }, false);
  const page = { entries: [{ ...entry(48), timestamp: now - 9_000 }, { ...entry(49), timestamp: now - 5_000 }], nextBefore: 480, endOffset: 500 };
  controller.pages.takeTail(page, true);
  assert.deepEqual(store.getState().messages.map((message) => message.id), ["u48", "u49", "local:a"]);
});

// The send itself waited in the queue for a long time. The socket then
// fell behind as well, so not even the first row of the new page was
// written as late as the frame saying omp took it.
for (const evidence of ["empty reply start", "completed receipt", "neither"]) {
  test(`a late queue frame and a jump past the unseen prompt: ${evidence}`, () => {
    const { store, controller } = fixture({ cap: 60 });
    const at = 1_700_000_000_000, text = "Go on";
    const command = (commandId, end) => ({ commandId, text, sessionPath: path, state: end ? "completed" : "received",
      receipt: { commandId, createdAt: at, updatedAt: end ?? at } });
    controller.sends.getSavedPrompts = () => [command("a"), command("b")];
    store.getState().apply({ type: "sent", message: sent("a", text), waits: true });
    controller.sends.hearMessage({ ...written(text).message, timestamp: at }, false, at + 20_000);
    if (evidence === "empty reply start") {
      controller.live.setStreamingMessage({ role: "assistant", content: [], timestamp: at + 10_000 }, "begins");
      store.getState().apply({ type: "idle" });
    }
    // B has the same words and did finish. It is not A's answer.
    const end = evidence === "completed receipt" ? at + 11_000 : undefined;
    controller.sends.getSavedPrompts = () => [command("a", end), command("b", at + 9_000)];
    const shown = () => store.getState().messages.map(row => row.id);
    const tail = (when) => controller.pages.takeTail({ entries: [48, 49].map(n => ({ ...entry(n), timestamp: when + n - 48 })), nextBefore: 480, endOffset: 500 }, true);
    tail(at + 8_000);
    assert.deepEqual(shown(), ["u48", "u49", "local:a"], "an older page says nothing about a prompt that waited");
    tail(at + 12_000);
    assert.deepEqual(shown(), evidence === "neither" ? ["u48", "u49", "local:a"] : ["u48", "u49"]);
  });
}

for (const kind of ["skill", "user"]) {
  test(`a late ${kind} event does not put a prompt seen past a hole beneath the newest page`, () => {
    const { store, controller } = fixture({ cap: 60 });
    controller.sends.getSavedPrompts = () => [];
    const text = kind === "skill" ? "/skill:two it" : "Go on";
    const skill = { customType: "skill-prompt", content: "A long skill", display: true, details: { name: "two", args: "it" } };
    const at = 1_700_000_000_000;
    const live = kind === "skill" ? { role: "custom", ...skill, timestamp: at } : { ...written(text).message, timestamp: at };
    const saved = kind === "skill" ? { type: "custom_message", id: "asked", timestamp: at, ...skill }
      : { ...written(text), message: live, timestamp: at + 1_000 };
    const shown = () => store.getState().messages.map((message) => message.id);
    // Two identical messages taken in the same millisecond. Only one made it into the page we heard twice.
    for (const id of ["a", "b"]) {
      store.getState().apply({ type: "sent", message: sent(id, text), waits: true });
      controller.sends.hearMessage(live, false, at + 20_000);
    }
    for (let i = 0; i < 2; i++) controller.pages.takePage([{ ...saved, parentId: "u19" }], { from: 200, to: 210, isNews: true });
    assert.deepEqual(shown(), ["u8", "u9", "local:a", "local:b"], "the hole is still open");
    const entries = [48, 49].map((n) => ({ ...entry(n), timestamp: saved.timestamp + n - 47 }));
    controller.pages.takeTail({ entries, nextBefore: 480, endOffset: 500 }, true);
    assert.deepEqual(shown(), ["u48", "u49", "local:b"], "only the one known to be further up has left the window");
  });
}

test("an older copy of the same words past a hole cannot retire a later send", () => {
  const { store, controller } = fixture({ cap: 60 });
  controller.sends.getSavedPrompts = () => [];
  store.getState().apply({ type: "sent", message: sent("a", "Go on"), waits: true });
  const at = 1_700_000_000_000;
  const live = { ...written("Go on").message, timestamp: at };
  controller.sends.hearMessage(live, false, at + 20_000);
  const other = { ...written("Go on"), parentId: "u19", timestamp: at + 1_000, message: { ...live, timestamp: at - 1 } };
  controller.pages.takePage([other], { from: 200, to: 210, isNews: true });
  controller.pages.takeTail({ entries: [{ ...entry(48), timestamp: at + 16_000 }, { ...entry(49), timestamp: at + 17_000 }], nextBefore: 480, endOffset: 500 }, true);
  assert.deepEqual(store.getState().messages.map((message) => message.id), ["u48", "u49", "local:a"]);
});

// Real omp sends stopReason: "stop" even at message_start. Only message_end
// means that a complete reply was heard, not every commit on an idle frame.
for (const role of ["bashExecution", "pythonExecution"]) for (const first of ["file", "owner"])
  test(`a replacement's ${role} settles the old stream when the ${first} arrives first`, () => {
    const { store, controller } = fixture({ cap: 60 });
    const now = 1_770_000_000_000;
    const owner = (revision, pid, turn = "running") => controller.state.reconcileSessionState(path, { sessionState: {
      daemonInstanceId: "one", revision, bindingEpoch: pid, observedAt: now + revision, owner: { kind: "child", pid },
      turn, confidence: "confirmed", connection: "connected", activity: null, capabilities: { read: true, send: true, queue: true },
    } });
    const reply = (text, offset, phase, stopReason = "stop") => controller.live.setStreamingMessage({
      role: "assistant", content: [{ type: "text", text }], timestamp: now + offset, stopReason,
    }, phase);
    const run = (id, offset, from) => controller.pages.takePage([{
      type: "message", id, parentId: from === 100 ? "u9" : "older", timestamp: new Date(now + offset).toISOString(),
      message: { role, command: "pwd", code: "print(9)", output: id, timestamp: now + offset },
    }], { from, to: from + 10, isNews: true });
    assert.ok(owner(1, 5));
    run("older", 10, 100);
    reply("Earlier error", 20, "ends", "error");
    reply("Final answer", 30, "ends");
    reply("Half a", 40, "begins");
    const local = () => store.getState().transcript.unsaved.map(row => row.text);
    if (first === "file") {
      run("newer", 50, 110);
      assert.equal(store.getState().streamingMessage.text, "Half a", "a background command is not a death");
      assert.ok(owner(2, 5, "idle"));
      assert.deepEqual(local(), ["Earlier error", "Final answer", "Half a"], "a loose idle frame does not lose the reply");
    }
    assert.ok(owner(3, 6, first === "file" ? "running" : "idle"));
    if (first === "owner") {
      assert.deepEqual(local(), ["Earlier error", "Final answer", "Half a"], "a command from before the stream settles nothing");
      run("newer", 50, 110);
    }
    assert.equal(store.getState().streamingMessage, null);
    assert.deepEqual(local(), ["Earlier error", "Final answer"]);
    assert.deepEqual(ids(store).filter(Boolean), ["u8", "u9", "older", "newer"]);
  });

// /api/sessions or the listing socket can be first after SIGKILL. The
// owner scan infers idle, but the binding epoch only changes on retirement.
for (const [name, daemon, epoch, gone] of [["a scan", "one", 2, true], ["the old binding", "one", 1, false], ["a daemon change", "two", 2, false]])
  test(`a saved command after ${name} with no writer ${gone ? "settles" : "keeps"} an unfinished reply`, () => {
    const { store, controller } = fixture({ cap: 60 });
    const state = (revision, daemonInstanceId, bindingEpoch, owner) => controller.state.reconcileSessionState(path, { sessionState: {
      daemonInstanceId, revision, bindingEpoch, observedAt: revision, owner, turn: revision === 1 ? "running" : "idle",
      confidence: owner.kind === "none" ? "inferred" : "confirmed", connection: "connected", activity: null, capabilities: { read: true },
    } });
    assert.ok(state(1, "one", 1, { kind: "child", pid: 5 }));
    controller.live.setStreamingMessage({ role: "assistant", timestamp: 1_770_000_000_000, content: [{ type: "text", text: "Half a" }], stopReason: "stop" }, "begins");
    assert.ok(state(2, daemon, epoch, { kind: "none" }));
    assert.ok(state(3, daemon, epoch + 1, { kind: "child", pid: gone ? 6 : 5 }));
    controller.pages.takePage([{
      type: "message", id: "shell", parentId: "u9", message: { role: "bashExecution", timestamp: 1_770_000_000_500, command: "pwd" },
    }], { from: 100, to: 110, isNews: true });
    assert.deepEqual(store.getState().transcript.unsaved.map(row => row.text), gone ? [] : ["Half a"]);
  });

for (const live of [true, false])
  test(`a withdrawal on the other phone takes just that local echo out of a ${live ? 'live queue' : 'queue read on return'}`, async () => {
    const { store, controller } = fixture();
    controller.events.noteLocalActivity = () => {};
    for (const id of ['mine', 'another']) store.getState().apply({ type: 'sent', message: sent(id, 'Again'), waits: true });
    const snapshot = { steering: [], followUp: [], withdrawnCommandIds: ['another'] };
    store.getState().setQueuedMessages({ steering: [], followUp: [], liveSteered: 0 });
    if (live) controller.frames.handleFrame({ type: 'event', event: { type: 'queue_update', ...snapshot } }, 1, path);
    else {
      controller.owner.peekSessionState = async () => ({ queuedMessages: snapshot });
      await controller.owner.seedQueuedMessages(1, path);
    }
    assert.deepEqual(store.getState().transcript.waiting.map(m => m.id), ['local:mine']);
  });

test('Edit on the other phone’s identical message does not take back mine', async () => {
  const { store, controller } = fixture();
  store.getState().apply({ type: 'sent', message: sent('mine', 'Again'), waits: true });
  store.getState().setQueuedMessages({ steering: [], followUp: ['Again', 'Again'], followUpIds: ['first', 'second'], liveSteered: 0 });
  controller.sends.getSavedPrompts = () => [];
  controller.execRpc = async () => ({ data: { removed: true, commandId: 'theirs', text: 'Again' } });
  await controller.removeQueuedMessage('followUp', 'Again', 'first');
  assert.deepEqual(store.getState().transcript.waiting.map(m => m.id), ['local:mine']);
});

test("a reading page has both cursors, never places the stream just after it, and is used once", async () => {
  const f = fixture({ cap: 80, held: [0, 9] });
  for (let i = 0; i < 6; i++) f.grow(10);
  const { readingPages, opening, pages } = f.controller;
  readingPages.keep(path, f.store.getState().transcript, "u32", []);
  assert.equal(fixture().controller.readingPages.take(path), undefined, "not on a new pairing");
  const copy = readingPages.take(path);
  assert.equal(readingPages.take(path), undefined);
  f.store.getState().beginSession(path);
  opening.paintCachedTail({ startedAt: 0, painted: false }, copy);
  assert.deepEqual(ids(f.store), rows(20, 49));
  assert.equal(f.store.getState().historyCursor, 200);
  assert.equal(f.store.getState().evictedBottomAfter, 500);
  f.store.getState().apply({ type: "reply", reply: { id: "live", role: "assistant", text: "Going on", parts: [] } });
  assert.equal(f.store.getState().streamingMessage, null);
  assert.equal(await pages.loadEarlier(), true);
  assert.equal(await pages.loadLater(), true);
  assert.deepEqual(ids(f.store), rows(18, 51));
  assert.equal(await pages.jumpToLatest(), true);
  assert.deepEqual(ids(f.store), rows(68, 69));
});

test("twenty readers keep independent places, not the intervening hours of tool results", async () => {
  const f = fixture();
  const { readingPages } = f.controller;
  const held = f.store.getState().transcript;
  for (let n = 0; n < 20; n++) readingPages.keep(`${path}${n}`, held, "u8", []);
  for (let n = 0; n < 20; n++) assert.equal(readingPages.take(`${path}${n}`).messages[0].sourceEntryId, "u8");
  readingPages.keep(path, { ...held, to: 32 * 1024 * 1024 }, "u8", []);
  assert.equal(readingPages.take(path), undefined, "a page larger than the memory budget is not kept");
  readingPages.keep(path, held, "u8", []);
  // No IndexedDB in this fixture. Even a failed disk clear must drop the reading copy.
  await assert.rejects(f.controller.clearCachedHistory(), /storage is unavailable/);
  assert.equal(readingPages.take(path), undefined);
});

test("twenty image-heavy chats can keep the reading line without retaining every screenshot", () => {
  const { controller, grow, store } = fixture({ cap: 60, held: [0, 4], last: 4 });
  for (let i = 0; i < 5; i++) grow(5);
  // The daemon supplies a cursor every five rows. Each page spans 200 KiB
  // of the file, as with a few screenshots and their tool results.
  const page = 200 * 1024;
  const held = store.getState().transcript;
  const lines = held.lines.map(line => line.at === undefined ? line : { ...line, at: line.at * page / 50 });
  const { readingPages } = controller;
  for (let i = 0; i < 20; i++) readingPages.keep(`${path}${i}`, { ...held, lines, to: 6 * page }, `u${13 + i % 4}`, []);
  for (let i = 0; i < 20; i++) {
    const copy = readingPages.take(`${path}${i}`);
    assert.ok(copy, `chat ${i + 1} kept its place`);
    const { from, to } = copy.place;
    assert.ok(from > 0 && from % page === 0 && to < 6 * page && to % page === 0);
    assert.ok(copy.more);
    const saved = copy.messages.map(row => row.sourceEntryId);
    assert.deepEqual(saved, rows(from * 5 / page, to * 5 / page - 1));
    assert.ok(saved.includes(`u${13 + i % 4}`));
  }
});
