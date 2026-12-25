#!/usr/bin/env node
// Notification-tap deep link carries the push kind into the WebView.
//
// A needs_input tap must land in the chat WITH the answer sheet openable:
// the daemon puts `kind` in the intent extras, MainActivity appends it as
// `&k=` to the hash, and ChatScreen auto-opens the sheet for needs_input.
// Without the `&k=` leg the tap lands in chat and the sheet never opens —
// and nothing else can see it, because the bridge only exists in the shell.
//
//   e2e/with-test-daemon.sh e2e/with-emulator.sh node e2e/android/verify-answer-intent.mjs
//
// Asserts the native half (URL hash carries k=needs_input after an intent
// carrying kind). The sheet itself is web UI, covered by browser suites.
// Exit code = number of failures.

import { execFileSync } from "child_process";
import { mkdirSync, writeFileSync } from "fs";

const SERIAL = process.env.OMP_PULSE_EMU_SERIAL;
const TOKEN = process.env.OMP_PULSE_TEST_TOKEN;
const SESSIONS = process.env.OMP_PULSE_TEST_SESSIONS;
const BASE = process.env.OMP_PULSE_TEST_BASE;
const APP_URL = process.env.OMP_PULSE_EMU_APP_URL;
if (!/^emulator-\d+$/.test(SERIAL) || !TOKEN || !SESSIONS || !/^http:\/\/127\.0\.0\.1:\d+$/.test(BASE)
    || new URL(BASE).port === "7682" || APP_URL !== `http://localhost:${new URL(BASE).port}/app/`) {
  console.error("run through: e2e/with-test-daemon.sh e2e/with-emulator.sh node e2e/android/verify-answer-intent.mjs");
  process.exit(2);
}
const ADB = `${process.env.ANDROID_SDK_ROOT ?? `${process.env.HOME}/Android/Sdk`}/platform-tools/adb`;
const adb = (...args) => execFileSync(ADB, ["-s", SERIAL, ...args], { encoding: "utf8" });

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(ok ? `ok    ${name}` : `FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// An actual message lets us distinguish a landed chat from an opening shell.
const CWD = `${SESSIONS}/../omp-answer-intent-cwd`;
mkdirSync(CWD, { recursive: true });
const dir = `${SESSIONS}/-tmp-answer-intent`;
mkdirSync(dir, { recursive: true });
const fixture = `${dir}/2026-08-22T10-00-00-000Z_019ff402-0000-7000-0000-00000019a0bc.jsonl`;
writeFileSync(
  fixture,
  [
    { type: "session", id: "019ff402-0000-7000-0000-00000019a0bc", cwd: CWD, title: "Answer intent fixture" },
    { id: "question-entry", type: "message", timestamp: new Date().toISOString(), message: { id: "question-message", role: "user", content: [{ type: "text", text: "hi" }] } },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n") + "\n",
);

// The harness just installed a clean APK. Start the app before looking for
// its WebView. Never borrow a socket from another process on the emulator.
const component = "com.omppulse.app/.MainActivity";
adb("shell", "am", "start", "-n", component);
let port;
function releasePort() {
  if (!port) return;
  try { adb("forward", "--remove", `tcp:${port}`); } catch {}
  port = null;
}
process.once("exit", releasePort);
let ws;
for (let attempt = 0; attempt < 40 && !ws; attempt++) {
  await wait(500);
  releasePort();
  try {
    const pid = adb("shell", "pidof", "com.omppulse.app").trim().split(/\s+/)[0];
    if (!/^\d+$/.test(pid)) continue;
    port = Number(adb("forward", "tcp:0", `localabstract:webview_devtools_remote_${pid}`).trim());
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
    const targets = await response.json();
    const target = targets.find(t => t.type === "page" && t.webSocketDebuggerUrl && t.url?.startsWith(APP_URL));
    if (!target) continue;
    const connection = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { connection.close(); reject(new Error("WebView handshake timed out")); }, 2000);
      connection.onopen = () => { clearTimeout(timer); resolve(); };
      connection.onerror = () => { clearTimeout(timer); reject(new Error("WebView unavailable")); };
    });
    ws = connection;
  } catch {
    // A cold start can replace the page during discovery. Re-read the app PID.
  }
}
if (!ws) throw new Error("No debuggable Pulse WebView at the isolated daemon");

let msgId = 0;
const pending = new Map();
ws.addEventListener("message", (event) => {
  const msg = JSON.parse(event.data);
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
  }
});
const send = (method, params = {}) =>
  new Promise((resolve) => {
    const id = ++msgId;
    const timer = setTimeout(() => { pending.delete(id); resolve(undefined); }, 10000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    ws.send(JSON.stringify({ id, method, params }));
  });
const evaluate = async (expression) => {
  const reply = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  return reply?.result?.result?.value;
};
const until = async expression => {
  for (let i = 0; i < 80; i++) {
    await wait(150);
    if (await evaluate(expression)) return true;
  }
  return false;
};
// DevTools advertises the target before the navigation has committed. Do
// not touch credentials in that initial context, even in this fresh shell.
if (!(await until(`location.href.startsWith(${JSON.stringify(APP_URL)}) && document.readyState === "complete"`))) {
  throw new Error("The WebView never finished loading the isolated app");
}
const paired = await evaluate(`(() => {
  if (!location.href.startsWith(${JSON.stringify(APP_URL)})) return false;
  localStorage.setItem("omp-remote-token", ${JSON.stringify(TOKEN)});
  return true;
})()`);
if (!paired) throw new Error("The WebView left the isolated test app before pairing");
// Wait for the replacement document, not the ready DOM about to go away.
await evaluate("window.__beforePair = true; location.reload()");
if (!(await until(`!window.__beforePair && document.readyState === "complete" && !!document.querySelector('[data-testid="session-back"], [data-testid="new-session-menu"]')`))) {
  throw new Error("The Android shell did not finish pairing");
}
// Start the warm tap from home. A recent-session launch might already have
// selected this conversation and would mask a lost or rejected native intent.
await evaluate(`document.querySelector('[data-testid="session-actions"]')?.click()`);
await until(`!document.querySelector('[data-testid="session-back"]') || !!document.querySelector('[data-testid="session-actions-sheet"][data-open] [data-testid="session-new-chat"]')`);
await evaluate(`document.querySelector('[data-testid="session-new-chat"]')?.click()`);
if (!(await until(`!!document.querySelector('[data-screen="home"]:not([inert]) [data-testid="new-session-menu"]') && !history.state?.ompChat`))) {
  throw new Error("Cannot establish the home screen before the question tap");
}
// The shell writes the fragment and dispatches hashchange in one script.
// App consumes the hash synchronously and ChatScreen can clear its history
// flag on the same frame. Observe the navigation, not a later DOM sample.
let tapped = false;
ws.addEventListener("message", ({ data }) => {
  const event = JSON.parse(data);
  if (event.method !== "Page.navigatedWithinDocument" || !event.params.url.startsWith(APP_URL)) return;
  const route = new URLSearchParams(new URL(event.params.url).hash.slice(1));
  if (route.get("s") === fixture && route.get("k") === "needs_input") tapped = true;
});
const page = await send("Page.enable");
if (!page || page.error) throw new Error("Could not observe the test WebView's navigation");
adb("shell", "am", "start", "-a", "android.intent.action.VIEW", "-n", component,
  "--es", "sessionPath", fixture, "--es", "kind", "needs_input", "--es", "action", "question");
const opened = `history.state?.ompChat && history.state.path === ${JSON.stringify(fixture)}`;
check("the app opens the exact session", await until(`${opened} && !!document.querySelector('.chat-scroll:not(.opacity-0) [data-entry-id]')`));

check("tap forwards the question kind for this session", tapped);
ws.close();
console.log(failures === 0 ? "all checks passed" : `${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
