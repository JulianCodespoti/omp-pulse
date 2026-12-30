import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";

import { bundleDomFixture, createDomFixture, root } from "./support/react-dom.mjs";

const require = createRequire(resolve(root, "web/package.json"));
const at = (path) => JSON.stringify(resolve(root, path));
const code = await bundleDomFixture(`
import * as telemetry from ${at("web/src/platform/telemetry.ts")};
import * as recorder from ${at("web/src/platform/telemetry-recorder.ts")};
import { createOmpStore } from ${at("web/src/runtime/omp-store.ts")};
import { showToast } from ${at("web/src/app/Notices.tsx")};
import { tellChat } from ${at("web/test/support/transcript.mjs")};
import { createElement as h, act, useState } from ${at(require.resolve("react"))};
import { createRoot } from ${at(require.resolve("react-dom/client"))};
import { SidePanel } from ${at("web/src/app/nav/SidePanel.tsx")};
function Drawer() {
  const [open, setOpen] = useState(false);
  window.setOpen = setOpen;
  return h("div", null, h("button", { onClick: () => setOpen(true) }, "Open"),
    h(SidePanel, { open, onOpenChange: setOpen, label: "Chats", swipeOpen: true, keepMounted: true }, "Chats"));
}
function mountDrawer() {
  const root = createRoot(document.getElementById("root"));
  root.render(h(Drawer));
  return root;
}
Object.assign(window, { telemetry, recorder, createOmpStore, showToast, tellChat, act, mountDrawer });
`);

/** A page with its uploads answered by `answer(body)`: a status, or an object for a 200. */
function phone(t, { standstill = false, on = true, answer = () => ({ ok: true, enabled: true }), stored = {} } = {}) {
  // The flag is read as the module loads, so it has to be there first.
  const seed = Object.entries({ ...(on ? { "omp-telemetry": "1" } : {}), "omp-remote-token": "token", ...stored })
    .map(([key, value]) => `localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(value)});`).join("");
  const dom = createDomFixture(`${seed}${code}`, { standstill });
  t.after(() => dom.close());
  const w = dom.window;
  const sent = [];
  w.AbortSignal.timeout = () => new w.AbortController().signal;
  w.performance.getEntriesByType = w.performance.getEntriesByName = () => [];
  w.fetch = async (url, init) => {
    assert.equal(url, "/api/telemetry/rows");
    const reply = answer(JSON.parse(init.body));
    if (reply === "unreachable") throw new w.TypeError("Failed to fetch");
    sent.push({ ...JSON.parse(init.body), keepalive: init.keepalive });
    return typeof reply === "number" ? { ok: false, status: reply, json: async () => ({}) } : { ok: true, status: 200, json: async () => reply };
  };
  let hidden = false;
  Object.defineProperty(w.document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
  Object.defineProperty(w.document, "hidden", { configurable: true, get: () => hidden });
  return {
    w, sent, clock: dom.clock, ...w.telemetry,
    rows: () => sent.flatMap((batch) => batch.rows),
    show(shown) { hidden = !shown; w.document.dispatchEvent(new w.Event("visibilitychange")); },
    settle: () => new Promise((resolve) => setTimeout(resolve, 20)),
  };
}

test("a phone nobody asked records nothing and asks for nothing", async (t) => {
  const p = phone(t, { on: false });
  let gathered = false;
  p.track("tap", () => { gathered = true; return {}; });
  p.tally("md");
  p.startTelemetry();
  await p.settle();
  assert.equal(gathered, false, "fields must not even be gathered");
  assert.equal(p.bufferedRows().length, 0);
  assert.deepEqual({ ...p.takeTallies() }, {});
  assert.equal(p.sent.length, 0);
});

test("a computer out of reach cannot make the buffer grow without end, and the loss is counted", (t) => {
  const p = phone(t);
  for (let n = 0; n < p.MAX_ROWS * 2; n++) p.track("tap", { n: "ignored" });
  const { rows, lost } = p.takeRows();
  assert.ok(rows.length <= p.MAX_ROWS);
  assert.equal(rows.length + lost, p.MAX_ROWS * 2);
  p.track("later");
  p.returnRows(rows);
  assert.ok(p.bufferedRows().length <= p.MAX_ROWS);
  assert.equal(p.bufferedRows().at(-1).k, "later", "unsent rows go back in front of newer ones");
});

test("rows left by the last launch are sent under its name, then forgotten", async (t) => {
  const left = [{ run: "earlier", rows: ['{"t":1,"n":0,"k":"tap"}'] }];
  const p = phone(t, { stored: { "omp-telemetry-unsent": JSON.stringify(left), "omp-telemetry-run": JSON.stringify({ run: "earlier", state: "shown", at: Date.now() - 5000 }) } });
  const stop = p.w.recorder.startRecorder();
  t.after(() => stop(false));
  await p.settle();
  assert.equal(p.sent[0].run, "earlier");
  assert.deepEqual(p.sent[0].rows[0], { t: 1, n: 0, k: "tap" }, "never label an earlier launch with the current build");
  assert.equal(p.w.localStorage.getItem("omp-telemetry-unsent"), null);
  const start = p.rows().find((row) => row.k === "app.start");
  assert.equal(start.before, "shown", "the last launch never closed: it crashed or was killed on screen");
  assert.notEqual(p.sent.find((batch) => batch.rows.includes(start)).run, "earlier");
});

test("rows survive a hidden page the computer could not be reached from, and are not sent twice", async (t) => {
  let reachable = false;
  const p = phone(t, { answer: () => (reachable ? { ok: true, enabled: true } : "unreachable") });
  const stop = p.w.recorder.startRecorder();
  t.after(() => stop(false));
  await p.settle();
  p.track("tap", { el: "send" });
  p.show(false);
  const kept = JSON.parse(p.w.localStorage.getItem("omp-telemetry-unsent"));
  assert.ok(kept.at(-1).rows.some((row) => row.includes('"el":"send"')), "written before the page can be frozen");
  await p.settle();
  reachable = true;
  p.show(true);
  assert.equal(p.w.localStorage.getItem("omp-telemetry-unsent"), null, "memory has them again");
  p.show(false);
  await p.settle();
  assert.equal(p.rows().filter((row) => row.el === "send").length, 1);
  assert.ok(p.sent.every((batch) => batch.keepalive));
});

test("the computer's answer turns the phone off and drops what it held", async (t) => {
  for (const answer of [() => ({ ok: true, enabled: false }), () => 404]) {
    const p = phone(t, { answer });
    p.track("tap");
    p.w.recorder.startRecorder();
    await p.settle();
    assert.equal(p.telemetryOn(), false);
    assert.equal(p.bufferedRows().length, 0);
    assert.equal(p.w.localStorage.getItem("omp-telemetry"), null, "the next launch does not start recording");
  }
});

test("an element, an error and a notice are recorded without the words they carry", (t) => {
  const p = phone(t);
  const secret = "velvet otter";
  p.w.document.body.innerHTML = `<div data-testid="session-row"><button aria-label="Open ${secret}" title="${secret}"><b>${secret}</b></button></div>`;
  const el = p.w.recorder.describe(p.w.document.querySelector("b"));
  assert.equal(el, "session-row button");
  let failure;
  try { JSON.parse(`${secret} said`); } catch (error) { failure = error; }
  assert.match(failure.message, /velvet/, "the engine quotes the data it could not read");
  assert.doesNotMatch(p.w.recorder.errorText(failure), /velvet/);
  const stop = p.w.recorder.startRecorder();
  t.after(() => stop(false));
  const page = "https://pulse.test/app/#s=%2Fhome%2Fme%2F-Client%2F2026-12-22T03-00-00-000Z_01a2-b3.jsonl";
  for (const [message, filename] of [["boom", page], ["bang", "https://pulse.test/app/assets/index-1.js"], ["ResizeObserver loop completed with undelivered notifications.", page]])
    p.w.dispatchEvent(new p.w.ErrorEvent("error", { message, filename, lineno: 3, colno: 4 }));
  const failed = p.bufferedRows().filter((row) => row.k === "error");
  assert.deepEqual(Array.from(failed, (row) => [row.text, row.at]), [["boom", undefined], ["bang", "index-1.js:3:4"]], "no folder, and layout churn is not an error");
  p.w.showToast(`Archived ${secret}`, "success");
  p.w.showToast("Couldn’t save the file.", "error");
  p.w.showToast(`Cannot resume session "/home/me/-Client/2026-12-22T03-00-00-000Z_01a2-b3.jsonl": bad header.`, "error");
  const shown = p.bufferedRows().filter((row) => row.k === "toast");
  assert.deepEqual(Array.from(shown, (row) => row.text), [undefined, "Couldn’t save the file.", `Cannot resume session "01a2-b3": bad header.`]);
  assert.equal(p.chatId("/home/me/-Client/2026-12-22T03-00-00-000Z_01a2-b3.jsonl"), "01a2-b3");
});

const message = (id, role, text, extra = {}) => ({ id, role, text, parts: [], ...extra });
const LONG = "The retry budget now lives in one place, and both clients read it from there.";

test("a transcript that shows one message twice is a fault; equal short answers are not", (t) => {
  const { transcriptFaults } = phone(t).w.recorder;
  const kinds = (...messages) => Array.from(transcriptFaults(messages), (fault) => fault.kind);
  assert.deepEqual(kinds(message("a", "user", "yes"), message("b", "assistant", "Done."), message("c", "assistant", "Done.")), []);
  assert.deepEqual(kinds(message("a", "assistant", "Done."), message("a", "assistant", "Done.")), ["bug.duplicate"]);
  assert.deepEqual(kinds(message("e1", "user", "go on"), message("local:7", "user", "go on")), ["bug.echo"]);
  assert.deepEqual(kinds(message("e1", "user", "go on"), message("e2", "user", "go on")), [], "sent twice on purpose");
  assert.deepEqual(kinds(message("a", "assistant", LONG), message("b", "assistant", LONG)), ["bug.repeat"]);
});

test("a reply whose row changed its id is still there; one that is gone is reported", (t) => {
  const { lostNewest } = phone(t).w.recorder;
  const live = message("live-1", "assistant", LONG, { responseKey: "r1" });
  assert.equal(lostNewest([live], [message("e9", "assistant", LONG, { responseKey: "r1" })]), null);
  assert.equal(lostNewest([live], [message("e9", "assistant", LONG, { slotKey: "live-1" })]), null);
  assert.equal(lostNewest([message("e1", "user", "hi"), live], [message("e1", "user", "hi")]).id, "live-1");
  assert.equal(lostNewest([message("local:1", "user", "hi")], []), null, "an echo may be taken back");
});

test("leaving a chat is not losing its newest reply, even after the first ten seconds", async (t) => {
  const p = phone(t, { standstill: true });
  const store = p.w.createOmpStore();
  p.setTelemetryStore(store);
  const stop = p.w.recorder.startRecorder();
  t.after(() => stop(false));
  const chat = p.w.tellChat(store);
  store.getState().beginSession("/s/2026_chat-1.jsonl");
  chat.read([message("saved", "assistant", LONG)]);
  store.getState().setOpening(false);
  await p.clock.pass(10_001);
  store.getState().clearSession();
  const missing = () => Array.from(p.bufferedRows().filter((row) => row.k === "bug.vanished"), (row) => row.id);
  assert.deepEqual(missing(), [], "Back deliberately cleared the view");

  store.getState().beginSession("/s/2026_chat-1.jsonl");
  chat.read([message("saved", "assistant", LONG)]);
  store.getState().setOpening(false);
  await p.clock.pass(10_001);
  store.getState().setConnection("reconnecting");
  chat.read([]);
  assert.deepEqual(missing(), ["saved"], "an empty transcript in the same chat still counts");
});

test("what the open chat does is recorded, and never what it says", async (t) => {
  const p = phone(t);
  const store = p.w.createOmpStore();
  p.setTelemetryStore(store);
  const stop = p.w.recorder.startRecorder();
  t.after(() => stop(false));
  await p.settle();
  store.getState().beginSession("/s/2026_chat-1.jsonl");
  store.getState().setConnection("reconnecting");
  const chat = p.w.tellChat(store);
  chat.write(message("live", "assistant", "velvet otter"));
  chat.finish();
  const rows = [...p.bufferedRows()];
  assert.ok(rows.some((row) => row.k === "chat" && row.connection === "reconnecting"));
  assert.equal(rows.find((row) => row.k === "reply").chars, 12);
  assert.doesNotMatch(JSON.stringify(rows), /velvet/);
});

test("a control that answers is not a dead tap; one that does nothing is", async (t) => {
  const p = phone(t);
  p.w.document.body.innerHTML = '<button data-testid="works"></button><button data-testid="dead"></button><button data-testid="off" disabled></button>';
  const stop = p.w.recorder.startRecorder();
  t.after(() => stop(false));
  const [works, dead, off] = p.w.document.querySelectorAll("button");
  works.addEventListener("click", () => works.setAttribute("aria-expanded", "true"));
  works.click();
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  for (let n = 0; n < 3; n++) dead.click();
  off.dispatchEvent(new p.w.Event("pointerup", { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  const of = (kind) => Array.from(p.bufferedRows().filter((row) => row.k === kind), (row) => row.el);
  assert.deepEqual(of("tap.dead"), ["dead button"]);
  assert.deepEqual(of("tap.repeated"), ["dead button"]);
  assert.deepEqual(of("tap.disabled"), ["off button"]);
});

test("each upload, including the parting one, describes this client, not the published APK", async (t) => {
  for (const [surface, agent, webdriver, installed, automated] of [
    ["desktop-web", "HeadlessChrome", false, undefined, true],
    ["mobile-web", "Android", false, undefined, false],
    ["android-app", "Android", true, "installed-123", true],
    ["android-app", "Android", false, "/Secret/app", false],
  ]) {
    const p = phone(t, { standstill: true });
    let calls = 0;
    p.w.Capacitor = { isNativePlatform: () => !!installed, Plugins: { OmpNotify: {
      async getStatus() { calls++; return { releaseId: installed, versionName: "Secret" }; },
    } } };
    Object.defineProperties(p.w.navigator, { webdriver: { value: webdriver }, userAgent: { value: agent } });
    p.track("before.start");
    const stop = p.w.recorder.startRecorder();
    t.after(() => stop(false));
    await p.clock.pass(0);
    p.track("after.start");
    p.show(false);
    assert.equal(calls, Number(!!installed));
    assert.equal(p.sent.length, 2);
    assert.ok(p.sent[1].keepalive);
    for (const row of p.rows()) {
      assert.equal(row.release, "unit");
      assert.equal(row.surface, surface);
      assert.equal(row.automated, automated);
      assert.equal(row.apkId, installed === "/Secret/app" ? "unknown" : installed);
    }
    assert.doesNotMatch(JSON.stringify(p.sent), /Secret/);
  }
});

test("queued script details are scrubbed before retry, even when still offline", async (t) => {
  const bad = "#s=%252Fhome%252FSecret%252Fchat.jsonl:1";
  const rows = [
    JSON.stringify({ k: "freeze", t: 1, n: 1, release: "old", apkId: "/Secret", by: [
      { at: bad, fn: "/Secret", what: "https://Secret", ms: 12, url: "Secret" },
      { at: "bundle.js:3", fn: "run", what: "Window.setTimeout" },
    ] }),
    JSON.stringify({ k: "error", t: 2, n: 2, at: bad, text: `Failed ${bad}`, stack: [`at ${bad}`] }),
    "broken Secret",
  ];
  const stored = { "omp-telemetry-unsent": JSON.stringify([{ run: "old", rows }]) };
  let request;
  const p = phone(t, { stored, answer: (body) => { request = body; return "unreachable"; } });
  const stop = p.w.recorder.startRecorder();
  t.after(() => stop(false));
  await p.settle();
  const saved = p.w.localStorage.getItem(p.KEPT_KEY);
  assert.doesNotMatch(saved, /Secret/);
  assert.deepEqual(JSON.parse(saved)[0].rows.map(JSON.parse), request.rows);
  assert.equal(request.rows.length, 2);
  assert.equal(request.rows[0].release, "old");
  assert.deepEqual(request.rows[0].by, [{ ms: 12 }, { at: "bundle.js:3", fn: "run", what: "Window.setTimeout" }]);
  p.setTelemetry(false);
  assert.equal(p.w.localStorage.getItem(p.KEPT_KEY), null);
});

test("performance and page errors name JS basenames only, without page, query or fragment paths", (t) => {
  const p = phone(t);
  let observe;
  p.w.PerformanceObserver = class {
    static supportedEntryTypes = ["long-animation-frame"];
    constructor(callback) { observe = callback; }
    observe() {}
    disconnect() {}
  };
  const stop = p.w.recorder.startRecorder();
  t.after(() => stop(false));
  const url = "https://pulse.test/app/assets/bundle-X.js?path=/Secret/other.js#s=%2FSecret";
  observe({ getEntries: () => [{ duration: 140, startTime: 1, scripts: [
    { duration: 90, sourceURL: url, sourceFunctionName: "render", sourceCharPosition: 42, invoker: "Window.setTimeout" },
    { duration: 50, sourceURL: "https://pulse.test/app/#s=%2FSecret", invoker: url, sourceFunctionName: "Secret.jsonl" },
    { duration: 30, sourceURL: "Secret%2Fbundle.js" },
  ] }] });
  p.w.dispatchEvent(new p.w.ErrorEvent("error", { message: "failure", filename: url, lineno: 3, colno: 4 }));
  const rows = JSON.parse(JSON.stringify(p.bufferedRows()));
  assert.doesNotMatch(JSON.stringify(rows), /Secret/);
  assert.deepEqual(rows.find(r => r.k === "freeze").by, [
    { ms: 90, at: "bundle-X.js:42", fn: "render", what: "Window.setTimeout" }, { ms: 50 }, { ms: 30 },
  ]);
  assert.equal(rows.find(r => r.k === "error").at, "bundle-X.js:3:4");
});

test("attention counts the union of trusted input windows only while focused and visible", async (t) => {
  const p = phone(t, { standstill: true });
  p.w.document.hasFocus = () => true;
  // jsdom cannot manufacture a trusted key event. Exercise the same listener
  // with just isTrusted: no key or text is needed to measure interaction.
  const document = p.w.document;
  const add = document.addEventListener.bind(document);
  let key;
  document.addEventListener = (type, listener, options) => {
    if (type === "keydown") key = listener;
    add(type, listener, options);
  };
  const stop = p.w.recorder.startRecorder();
  t.after(() => stop(false));
  document.dispatchEvent(new p.w.KeyboardEvent("keydown", { key: "Secret" }));
  await p.clock.pass(5_000);
  key({ isTrusted: true });
  await p.clock.pass(10_000);
  key({ isTrusted: true });
  await p.clock.pass(45_000);
  p.w.dispatchEvent(new p.w.Event("blur"));
  await p.clock.pass(1_000);
  key({ isTrusted: true });
  p.w.dispatchEvent(new p.w.Event("focus"));
  key({ isTrusted: true });
  await p.clock.pass(2_000);
  p.show(false);
  await p.clock.pass(5_000);
  p.show(true);
  await p.clock.pass(1_000);
  p.show(false);
  assert.deepEqual(p.rows().filter(r => r.k === "attention").map(r => [r.reason, r.visible, r.focused, r.focusedMs, r.activeMs]), [
    ["start", true, true, 0, 0], ["sample", true, true, 60_000, 40_000],
    ["blur", true, false, 0, 0], ["focus", true, true, 0, 0],
    ["visibility", false, false, 2_000, 2_000], ["visibility", true, true, 0, 0], ["visibility", false, false, 1_000, 0],
  ]);
  assert.doesNotMatch(JSON.stringify(p.sent), /Secret/);
});

test("short scrolls include touch and wheel attribution, and hiding flushes before the next frame", async (t) => {
  const p = phone(t, { standstill: true });
  const stop = p.w.recorder.startRecorder();
  t.after(() => stop(false));
  const fire = type => p.w.document.dispatchEvent(new p.w.Event(type));
  fire("scroll");
  await p.clock.pass(200);
  fire("touchmove");
  fire("scroll");
  await p.clock.pass(200);
  fire("wheel");
  for (let i = 0; i < 4; i++) { fire("scroll"); await p.clock.pass(100); }
  await p.clock.pass(100);
  fire("scroll");
  p.show(false);
  const scroll = p.rows().filter(r => r.k === "scroll");
  assert.deepEqual(scroll.map(r => [r.short, r.finger, r.wheel]), [
    [true, false, false], [true, true, false], [false, false, true], [true, false, false],
  ]);
  assert.equal(scroll.at(-1).frames, 0);
});

test("drawer distinguishes a claimed swipe that sprang back, a click, Back and a later programmatic open", async (t) => {
  const p = phone(t, { standstill: true });
  const { w } = p;
  const stop = w.recorder.startRecorder();
  let root;
  try {
    await w.act(async () => { root = w.mountDrawer(); });
    const button = w.document.querySelector("button");
    await w.act(async () => {
      for (const [type, clientX] of [["touchstart", 0], ["touchmove", 40], ["touchend", 40]]) {
        const event = new w.Event(type, { bubbles: true });
        event.touches = type === "touchend" ? [] : [{ clientX, clientY: 100 }];
        button.dispatchEvent(event);
      }
    });
    await w.act(async () => button.click());
    await w.act(async () => { await p.clock.pass(1); });
    await w.act(async () => { w.__ompNativeBack("start"); w.__ompNativeBack("cancel"); w.__ompNativeBack("commit"); });
    await w.act(async () => w.setOpen(true));
    const drawer = Array.from(p.bufferedRows()).filter(r => r.k === "drawer");
    assert.deepEqual(drawer.map(r => [r.side, r.action, r.method, r.open]), [
      ["left", "open", "swipe", false], ["left", "open", "click", true], ["left", "close", "back", true],
      ["left", "close", "back", false], ["left", "open", "other", true],
    ]);
    assert.equal(drawer[1].tap, p.bufferedRows().find(r => r.k === "tap").n);
  } finally {
    await w.act(async () => root?.unmount());
    stop(false);
  }
});
