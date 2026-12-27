// Drive the WebView of each paired computer, including one that is behind.
import { execFileSync } from "node:child_process";
import { until } from "./wait.mjs";

const { OMP_PULSE_EMU_SERIAL: SERIAL, OMP_PULSE_EMU_APP_URL: APP_URL, OMP_PULSE_TEST_BASE: BASE, OMP_PULSE_TEST_TOKEN: TOKEN, OMP_PULSE_TEST_SESSIONS: SESSIONS, OMP_PULSE_TEST_TMP: SCRATCH } = process.env;
if (!/^emulator-\d+$/.test(SERIAL ?? "") || !APP_URL || !TOKEN || !SESSIONS || !SCRATCH || !/^http:\/\/127\.0\.0\.1:\d+$/.test(BASE ?? "") || BASE.endsWith(":7682")) {
  console.error("run through: e2e/with-test-daemon.sh e2e/with-emulator.sh node e2e/android/<suite>.mjs");
  process.exit(2);
}
const ADB = `${process.env.ANDROID_SDK_ROOT ?? `${process.env.HOME}/Android/Sdk`}/platform-tools/adb`;
const adb = (...args) => execFileSync(ADB, ["-s", SERIAL, ...args], { encoding: "utf8", timeout: 20_000 });

export function screenshot(path) {
  execFileSync(ADB, ["-s", SERIAL, "shell", "screencap", "-p", "/data/local/tmp/flight.png"], { timeout: 20_000 });
  execFileSync(ADB, ["-s", SERIAL, "pull", "/data/local/tmp/flight.png", path], { timeout: 20_000, stdio: "ignore" });
}

const first = { base: BASE, url: APP_URL, token: TOKEN, sessions: SESSIONS, scratch: SCRATCH };

/** The app's page of each computer, by address: a socket into it. Hidden ones answer too. */
const forwarded = new Set();
const pages = new Map();
let calls = 0;
function hangUp() {
  for (const page of pages.values()) page.socket.close();
  pages.clear();
  for (const port of forwarded) {
    try { adb("forward", "--remove", `tcp:${port}`); } catch {}
  }
  forwarded.clear();
}
process.once("exit", hangUp);
async function targets() {
  const pid = adb("shell", "pidof", "com.omppulse.app").trim().split(/\s+/)[0];
  const port = Number(adb("forward", "tcp:0", `localabstract:webview_devtools_remote_${pid}`).trim());
  forwarded.add(port);
  const all = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2_000) })).json();
  return all.filter((one) => one.type === "page");
}
/** Runs in the page of `url`, whether it is in front or not. */
async function inPage(url, expression) {
  let page = pages.get(url);
  if (!page || page.socket.readyState !== WebSocket.OPEN) {
    const target = (await targets()).find((one) => one.url?.startsWith(url));
    if (!target) throw new Error(`no page of ${url}`);
    page = { socket: new WebSocket(target.webSocketDebuggerUrl), waiting: new Map() };
    await new Promise((resolve, reject) => { page.socket.onopen = resolve; page.socket.onerror = reject; });
    page.socket.onmessage = ({ data }) => { const reply = JSON.parse(data); page.waiting.get(reply.id)?.(reply); page.waiting.delete(reply.id); };
    pages.set(url, page);
  }
  return new Promise((resolve) => {
    const id = ++calls, timer = setTimeout(() => { page.waiting.delete(id); resolve(undefined); }, 10_000);
    page.waiting.set(id, (reply) => { clearTimeout(timer); resolve(reply.result?.result?.value); });
    page.socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
  });
}
let shown = APP_URL;
const evaluate = (expression) => inPage(shown, expression);
const sees = (what, expression, timeout = 45_000, url = shown) => until(what, () => inPage(url, expression).catch(() => { pages.delete(url); }), { timeout, every: 50 });
/** `url`'s page is the one in front, and loaded. */
async function pageOf(url) {
  shown = url;
  await sees(`the page of ${url} in front`, `location.href.startsWith(${JSON.stringify(url)}) && document.readyState === "complete" && document.visibilityState === "visible"`, 90_000);
}
/** As a pairing leaves it: the page has its credential, and gives it to the app as it loads. */
async function pair(computer) {
  await evaluate(`localStorage.setItem("omp-remote-token", ${JSON.stringify(computer.token)}); window.before = true; location.replace(${JSON.stringify(computer.url)}); location.reload()`);
  await sees("the paired app", `!window.before && document.querySelector('[data-testid="session-back"], [data-testid="new-session-menu"]') !== null`);
}
/** Puts `text` in a field as typing does: React hears it. */
const type = (field, text) => `(() => {
  const box = document.querySelector('[data-testid="${field}"]');
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, ${JSON.stringify(text)});
  box.dispatchEvent(new InputEvent("input", { bubbles: true }));
})()`;
const openList = () => sees("the open list", `(() => {
  if (document.querySelector('[data-testid="session-switcher"][data-open]')) return true;
  document.querySelector('[data-testid="session-back"], [data-testid="new-session-menu"]')?.click();
})()`);

export { adb, first, pages, hangUp, targets, inPage, shown, evaluate, sees, pageOf, pair, type, openList };
