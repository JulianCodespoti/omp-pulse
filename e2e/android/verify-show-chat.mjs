#!/usr/bin/env node
// Another screen points the phone at a chat (POST /api/phone/show).
//
// Only a real Android decides whether an app may come to the front by itself, and
// it says nothing when it refuses. So this drives the installed app: on screen, in
// the background without and with "appear on top", behind the lock, and gone.
//
//   e2e/with-test-daemon.sh e2e/with-emulator.sh node e2e/android/verify-show-chat.mjs
//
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
  console.error("run through: e2e/with-test-daemon.sh e2e/with-emulator.sh node e2e/android/verify-show-chat.mjs");
  process.exit(2);
}
const APP = "com.omppulse.app";
const PIN = "1379";
const ADB = `${process.env.ANDROID_SDK_ROOT ?? `${process.env.HOME}/Android/Sdk`}/platform-tools/adb`;
const adb = (...args) => execFileSync(ADB, ["-s", SERIAL, ...args], { encoding: "utf8" });
const shell = (...args) => adb("shell", ...args);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(ok ? `ok    ${name}` : `FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const until = async (test, ms = 12_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) {
    if (await test()) return true;
  }
  return false;
};

const cwd = `${SESSIONS}/../omp-show-chat-cwd`;
const dir = `${SESSIONS}/-tmp-show-chat`;
mkdirSync(cwd, { recursive: true });
mkdirSync(dir, { recursive: true });
const chat = (n) => {
  const id = `019ff402-0000-7000-0000-00000019b0b${n}`;
  const path = `${dir}/2026-08-22T10-00-0${n}-000Z_${id}.jsonl`;
  const entries = [
    { type: "session", id, cwd, title: `Shown chat ${n}` },
    { id: `entry-${n}`, type: "message", timestamp: new Date().toISOString(), message: { id: `message-${n}`, role: "user", content: [{ type: "text", text: `chat ${n}` }] } },
  ];
  writeFileSync(path, entries.map((e) => `${JSON.stringify(e)}\n`).join(""));
  return path;
};
const chats = [1, 2, 3, 4, 5].map(chat);

/** The WebView's page. It is looked up again each time: the activity may have been rebuilt. */
let port;
async function evaluate(expression) {
  const pid = shell("pidof", APP).trim();
  if (port) try { adb("forward", "--remove", `tcp:${port}`); } catch {}
  port = Number(adb("forward", "tcp:0", `localabstract:webview_devtools_remote_${pid}`).trim());
  const targets = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json());
  const target = targets.find((t) => t.type === "page" && t.url?.startsWith(APP_URL));
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  try {
    return await new Promise((resolve, reject) => {
      setTimeout(() => reject(new Error("the WebView did not answer")), 5000).unref();
      socket.onerror = () => reject(new Error("no WebView"));
      socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
      socket.onmessage = ({ data }) => {
        const reply = JSON.parse(data);
        if (reply.id === 1) resolve(reply.result?.result?.value);
      };
    });
  } finally {
    socket.close();
  }
}
const quietly = (expression) => evaluate(expression).catch(() => undefined);
const showing = (path) => quietly(`history.state?.ompChat && history.state.path === ${JSON.stringify(path)} && !!document.querySelector('.chat-scroll:not(.opacity-0) [data-entry-id]')`);
const inFront = () => /topResumedActivity=.*com\.omppulse\.app\/\.MainActivity/.test(shell("dumpsys", "activity", "activities"));
const offered = () => shell("dumpsys", "notification", "--noredact").includes("tag=omp-show");
async function show(path) {
  const started = Date.now();
  const reply = await fetch(`${BASE}/api/phone/show`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ sessionPath: path, title: "Shown chat" }),
  }).then((r) => r.json());
  return { ...reply, started };
}
const home = async () => {
  shell("input", "keyevent", "KEYCODE_HOME");
  if (!(await until(() => !inFront()))) throw new Error("the app did not leave the screen");
  // Android lets an app that has just left start activities for a moment.
  await wait(11_000);
};

try {
  shell("pm", "grant", APP, "android.permission.POST_NOTIFICATIONS");
  shell("am", "start", "-n", `${APP}/.MainActivity`);
  if (!(await until(() => quietly(`location.href.startsWith(${JSON.stringify(APP_URL)}) && document.readyState === "complete"`), 30_000)))
    throw new Error("the app never loaded");
  await evaluate(`localStorage.setItem("omp-remote-token", ${JSON.stringify(TOKEN)}); window.__before = true; location.reload()`);
  if (!(await until(() => quietly(`!window.__before && !!document.querySelector('[data-testid="session-back"], [data-testid="new-session-menu"]')`), 30_000)))
    throw new Error("the app did not pair");
  await evaluate(`Capacitor.Plugins.OmpNotify.setToken({ token: ${JSON.stringify(TOKEN)} }).then(() => true)`);
  if (!(await until(async () => (await show(chats[0])).ok, 20_000))) throw new Error("the phone never answered");

  let reply = await show(chats[1]);
  check("on screen, the app goes to the chat", reply.how === "opened" && await until(() => showing(chats[1])), JSON.stringify(reply));

  shell("appops", "set", APP, "SYSTEM_ALERT_WINDOW", "deny");
  await home();
  reply = await show(chats[2]);
  check("in the background it may not come forward, so it offers the chat", reply.how === "offered" && await until(offered), JSON.stringify(reply));
  check("and leaves the screen alone", !inFront());

  shell("appops", "set", APP, "SYSTEM_ALERT_WINDOW", "allow");
  reply = await show(chats[3]);
  const forward = await until(inFront);
  check("allowed to appear on top, it comes forward by itself", reply.how === "opened" && forward, JSON.stringify(reply));
  check("with the chat open", await until(() => showing(chats[3])));
  console.log(`      in ${Date.now() - reply.started} ms, on an emulator`);

  shell("locksettings", "set-pin", PIN);
  shell("input", "keyevent", "KEYCODE_SLEEP");
  await wait(2000);
  reply = await show(chats[4]);
  check("a locked phone says so", reply.how === "locked", JSON.stringify(reply));
  shell("input", "keyevent", "KEYCODE_WAKEUP");
  shell("wm", "dismiss-keyguard");
  await wait(1500);
  shell("input", "text", PIN);
  shell("input", "keyevent", "KEYCODE_ENTER");
  check("and shows the chat once it is unlocked", await until(() => inFront()) && await until(() => showing(chats[4])));

  shell("am", "force-stop", APP);
  reply = await show(chats[0]);
  check("a phone that is gone does not count as shown", reply.ok === false && reply.how === null, JSON.stringify(reply));
} finally {
  try { shell("locksettings", "clear", "--old", PIN); } catch {}
  if (port) try { adb("forward", "--remove", `tcp:${port}`); } catch {}
}
console.log(failures === 0 ? "all checks passed" : `${failures} failed`);
process.exit(failures);
