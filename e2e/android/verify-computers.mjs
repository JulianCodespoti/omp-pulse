#!/usr/bin/env node
// One chat list for all computers, in the Android app itself: two real daemons, the phone paired
// with both. The app reads the one it is not showing (bridge/OtherChats.java) and a tap on a chat
// there starts it again on that computer with the chat open.
//
//   e2e/with-test-daemon.sh e2e/with-emulator.sh node e2e/android/verify-computers.mjs
//
// e2e/browser/verify-one-list.mjs has the rest of what the list does. Exit code = number of failures.

import { execFileSync } from "node:child_process";
import { chatOn, startSecondDaemon } from "../lib/second-daemon.mjs";
import { until } from "../lib/wait.mjs";

const { OMP_PULSE_EMU_SERIAL: SERIAL, OMP_PULSE_EMU_APP_URL: APP_URL, OMP_PULSE_TEST_BASE: BASE, OMP_PULSE_TEST_TOKEN: TOKEN, OMP_PULSE_TEST_SESSIONS: SESSIONS, OMP_PULSE_TEST_TMP: SCRATCH } = process.env;
if (!/^emulator-\d+$/.test(SERIAL ?? "") || !APP_URL || !TOKEN || !SESSIONS || !SCRATCH || !/^http:\/\/127\.0\.0\.1:\d+$/.test(BASE ?? "") || BASE.endsWith(":7682")) {
  console.error("run through: e2e/with-test-daemon.sh e2e/with-emulator.sh node e2e/android/verify-computers.mjs");
  process.exit(2);
}
const ADB = `${process.env.ANDROID_SDK_ROOT ?? `${process.env.HOME}/Android/Sdk`}/platform-tools/adb`;
const adb = (...args) => execFileSync(ADB, ["-s", SERIAL, ...args], { encoding: "utf8", timeout: 20_000 });

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures++;
};

const second = await startSecondDaemon();
const port = new URL(second.base).port;
adb("reverse", `tcp:${port}`, `tcp:${port}`);
const first = { url: APP_URL, token: TOKEN, sessions: SESSIONS, scratch: SCRATCH };
const other = { ...second, url: `http://localhost:${port}/app/` };
chatOn(first, "Weekly report", 5);
const driver = chatOn(other, "Port the printer driver", 20);

let forward = null, socket = null, calls = 0;
const waiting = new Map();
function hangUp() {
  socket?.close();
  socket = null;
  if (forward) try { adb("forward", "--remove", `tcp:${forward}`); } catch {}
  forward = null;
}
process.once("exit", hangUp);
/** The app's page once it is `url`'s. Every switch of computer starts the app again, with a new page. */
const pageOf = (url) => until(`a page of ${url}`, async () => {
  hangUp();
  try {
    const pid = adb("shell", "pidof", "com.omppulse.app").trim().split(/\s+/)[0];
    forward = Number(adb("forward", "tcp:0", `localabstract:webview_devtools_remote_${pid}`).trim());
    const targets = await (await fetch(`http://127.0.0.1:${forward}/json/list`, { signal: AbortSignal.timeout(2_000) })).json();
    const target = targets.find((one) => one.type === "page" && one.url?.startsWith(url));
    if (!target) return false;
    const next = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { next.onopen = resolve; next.onerror = reject; });
    next.onmessage = ({ data }) => { const reply = JSON.parse(data); waiting.get(reply.id)?.(reply); waiting.delete(reply.id); };
    socket = next;
    return await evaluate(`location.href.startsWith(${JSON.stringify(url)}) && document.readyState === "complete"`);
  } catch {
    return false; // Between two pages there is none.
  }
}, { timeout: 90_000, every: 500 });
function evaluate(expression) {
  return new Promise((resolve) => {
    const id = ++calls, timer = setTimeout(() => { waiting.delete(id); resolve(undefined); }, 10_000);
    waiting.set(id, (reply) => { clearTimeout(timer); resolve(reply.result?.result?.value); });
    socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
  });
}
const sees = (what, expression, timeout = 45_000) => until(what, () => evaluate(expression), { timeout, every: 200 });
/** As a pairing leaves it: the page has its credential, and gives it to the app as it loads. */
async function pair(computer) {
  await evaluate(`localStorage.setItem("omp-remote-token", ${JSON.stringify(computer.token)}); window.before = true; location.replace(${JSON.stringify(computer.url)}); location.reload()`);
  await sees("the paired app", `!window.before && document.querySelector('[data-testid="session-back"], [data-testid="new-session-menu"]') !== null`);
}
const ROWS = `[...document.querySelectorAll('[data-testid="session-switcher"] [data-testid="session-row"]')].map((row) => (row.dataset.computer ? "elsewhere: " : "") + row.querySelector('[data-testid="session-title"]').textContent)`;
const openList = () => sees("the open list", `(() => {
  if (document.querySelector('[data-testid="session-switcher"][data-open]')) return true;
  document.querySelector('[data-testid="session-back"], [data-testid="new-session-menu"]')?.click();
})()`);

try {
  adb("shell", "am", "start", "-n", "com.omppulse.app/.MainActivity");
  await pageOf(first.url);
  await pair(first);
  await openList();
  await sees("its own chat", `${ROWS}.join() === "Weekly report"`);
  check("with one computer the list is that computer's", true);

  // Another computer, as a scanned link adds one. Its code is not a real one: the page is paired by hand.
  await evaluate(`window.OmpLocal.connectLaptop(${JSON.stringify(`${other.url}#pair=not-a-code`)})`);
  await pageOf(other.url);
  await pair(other);
  await openList();
  const there = await sees("the chats of both", `(() => { const rows = ${ROWS}; return rows.length === 2 && rows.join(); })()`);
  check("the app reads the computer that it is not showing", there === "elsewhere: Weekly report,Port the printer driver", there);
  const told = await evaluate(`window.OmpLocal.otherChats("")`);
  check("and gives the page no credential", told.includes("Weekly report") && !told.includes(first.token));

  await evaluate(`window.OmpLocal.useComputer(${JSON.stringify(first.url)})`);
  await pageOf(first.url);
  await openList();
  const here = await sees("the chats of both", `(() => { const rows = ${ROWS}; return rows.length === 2 && rows.join(); })()`);
  check("the first computer's list shows the second's", here === "Weekly report,elsewhere: Port the printer driver", here);
  const began = Date.now();
  await evaluate(`document.querySelector('[data-testid="session-row"][data-computer]').click()`);
  await pageOf(other.url);
  await sees("the chat", `document.body.textContent.includes("Port the printer driver is done.") && decodeURIComponent(location.hash + JSON.stringify(history.state)).includes(${JSON.stringify(driver)})`);
  check("a tap opens that chat on its own computer", true, `${Date.now() - began} ms`);

  // Off.
  await evaluate(`window.OmpLocal.useComputer(${JSON.stringify(first.url)})`);
  await pageOf(first.url);
  await openList();
  await sees("the chats of both", `${ROWS}.length === 2`);
  await second.stop();
  const note = await sees("a word about it", `document.querySelector('[data-testid="switcher-missing-note"]')?.textContent`, 60_000);
  check("a computer that is off takes its chats with it, and the list says so", /offline/.test(note) && await evaluate(`${ROWS}.join()`) === "Weekly report", note);
} catch (error) {
  check("the suite runs to its end", false, `${String(error).slice(0, 300)} ${JSON.stringify(socket && await evaluate(ROWS))}`);
} finally {
  hangUp();
  await second.stop();
}
process.exit(failures);
