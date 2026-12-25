#!/usr/bin/env node
// One app for all computers, in the Android app itself: two real daemons, the phone paired with
// both. The app reads the one it is not showing (bridge/OtherChats.java) and keeps that one's page
// loaded behind the one in front (OmpShellActivity), so a chat there opens without a start.
//
//   e2e/with-test-daemon.sh e2e/with-emulator.sh node e2e/android/verify-computers.mjs
//
// e2e/browser/verify-one-list.mjs has the rest of what the list does. Exit code = number of failures.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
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
const report = chatOn(first, "Weekly report", 5);
const driver = chatOn(other, "Port the printer driver", 20);

/** The app's page of each computer, by address: a socket into it. Hidden ones answer too. */
const pages = new Map();
let calls = 0;
function hangUp() {
  for (const page of pages.values()) page.socket.close();
  pages.clear();
  try { adb("forward", "--remove-all"); } catch {}
}
process.once("exit", hangUp);
async function targets() {
  const pid = adb("shell", "pidof", "com.omppulse.app").trim().split(/\s+/)[0];
  const port = Number(adb("forward", "tcp:0", `localabstract:webview_devtools_remote_${pid}`).trim());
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
let shown = first.url;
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
/** Taps the chat `title` in the list, and says how long it took until `to` had it on screen and nothing over it. */
async function tapAcross(to, title) {
  const from = shown;
  // Frames come only once a page is in front, and the clock is the phone's own for both pages.
  await inPage(to, `window.shownAt = 0; (function look() {
    if (document.visibilityState === "visible" && [...document.querySelectorAll(".chat-scroll:not(.opacity-0)")].some((node) => node.textContent.includes(${JSON.stringify(`${title} is done.`)}))) window.shownAt = Date.now();
    else requestAnimationFrame(look);
  })()`);
  await inPage(from, `window.goneAt = 0; document.addEventListener("visibilitychange", () => { window.goneAt = Date.now(); }, { once: true });
    window.tappedAt = 0; (() => {
      const row = [...document.querySelectorAll('[data-testid="session-row"][data-computer]')].find((row) => row.textContent.includes(${JSON.stringify(title)}));
      row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
      setTimeout(() => { window.tappedAt = Date.now(); row.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0 })); row.click(); }, 80);
    })()`);
  await pageOf(to);
  const at = await sees("the chat", "window.shownAt");
  const gone = await sees("the other page behind", "window.goneAt", 5_000, from);
  const tapped = await inPage(from, "window.tappedAt");
  return { drawn: at - tapped, alone: gone - tapped };
}
const ROWS = `[...document.querySelectorAll('[data-testid="session-switcher"] [data-testid="session-row"]')].map((row) => (row.dataset.computer ? "elsewhere: " : "") + row.querySelector('[data-testid="session-title"]').textContent)`;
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

try {
  adb("shell", "am", "start", "-n", "com.omppulse.app/.MainActivity");
  await pageOf(first.url);
  await pair(first);
  await openList();
  await sees("its own chat", `${ROWS}.join() === "Weekly report"`);
  check("with one computer the list is that computer's", true);

  // Another computer, as a scanned link adds one. Its code is not a real one: the page is paired by hand.
  await evaluate(`window.OmpLocal.connectLaptop(${JSON.stringify(`${other.url}#pair=not-a-code`)})`);
  hangUp();
  await pageOf(other.url);
  check("a new computer is not handed the credential of the first", await evaluate(`localStorage.getItem("omp-remote-token")`) !== first.token);
  await pair(other);
  await openList();
  const there = await sees("the chats of both", `(() => { const rows = ${ROWS}; return rows.length === 2 && rows.join(); })()`);
  check("the app reads the computer that it is not showing", there === "elsewhere: Weekly report,Port the printer driver", there);
  const told = await evaluate(`window.OmpLocal.otherChats("")`);
  check("and gives the page no credential", told.includes("Weekly report") && !told.includes(first.token));

  await sees("the first computer's page", `document.visibilityState === "hidden" && document.querySelector('[data-testid="session-back"], [data-testid="new-session-menu"]') !== null`, 60_000, first.url);
  check("its page is ready behind this one", true);
  await inPage(first.url, "window.sameAsBefore = true");

  // There and back, as somebody goes who looks after an agent on each.
  const times = [];
  for (let round = 0; round < 5; round++) {
    await openList();
    await sees("the chats of both", `${ROWS}.length === 2`);
    times.push(await tapAcross(first.url, "Weekly report"));
    await openList();
    await sees("the chats of both", `${ROWS}.length === 2`);
    times.push(await tapAcross(other.url, "Port the printer driver"));
  }
  const middle = (all) => [...all].sort((a, b) => a - b)[all.length >> 1];
  const drawn = middle(times.map((time) => time.drawn)), alone = middle(times.map((time) => time.alone));
  check("a tap opens that chat on its own computer, on the page that was ready", drawn < 3_000 && alone < 6_000, `drawn after ${drawn} ms, alone on screen after ${alone} ms; ${times.map((time) => `${time.drawn}/${time.alone}`).join(" ")}`);
  check("nothing was loaded again for it", await inPage(first.url, "window.sameAsBefore === true"));
  const leftOpen = await inPage(first.url, `document.querySelector('[data-testid="session-switcher"][data-open]') !== null`);
  check("the list is not left open on the page behind", !leftOpen);

  // The switcher over the list narrows it. It is not a place to be in.
  const choose = async (name, from = "switcher-computer") => {
    await evaluate(`document.querySelector('[data-testid="${from}"]').click()`);
    await sees("the choices", `(() => {
      const choice = [...document.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent.includes(${JSON.stringify(name)}));
      choice?.click();
      return choice !== undefined;
    })()`);
  };
  await openList();
  await sees("the chats of both", `${ROWS}.length === 2`);
  await choose(`localhost:${new URL(first.url).port}`);
  await pageOf(first.url);
  await sees("the first computer's list alone", `document.querySelector('[data-testid="session-switcher"][data-open]') !== null && ${ROWS}.join() === "Weekly report"`);
  check("choosing a computer lists its chats alone", true);
  await choose("All computers");
  const all = await sees("the chats of both", `${ROWS}.length === 2 && ${ROWS}.join()`);
  check("and all of them again, on the same page", all === "Weekly report,elsewhere: Port the printer driver", all);

  // The app looks one way, whichever computer's page it is.
  await evaluate(`window.OmpLocal.share("appearance", '{"background":"light"}')`);
  await tapAcross(other.url, "Port the printer driver");
  check("the pages look the same", await sees("the light page", `!document.documentElement.classList.contains("dark")`, 5_000).then(() => true, () => false));
  await evaluate(`window.OmpLocal.share("appearance", "{}")`);

  // A new chat: what was typed goes along to the computer it is for.
  await evaluate(`document.querySelector('[data-testid="session-actions"]').click()`);
  await sees("the chat's menu", `document.querySelector('[data-testid="session-actions-sheet"][data-open] [data-testid="session-new-chat"]') !== null`);
  await evaluate(`document.querySelector('[data-testid="session-new-chat"]').click()`);
  await sees("the new chat", `document.querySelector('[data-testid="new-session-input"]') !== null`);
  await evaluate(type("new-session-input", "Tidy the release notes"));
  await sees("the text", `document.querySelector('[data-testid="new-session-input"]').value === "Tidy the release notes"`);
  await choose(`localhost:${new URL(first.url).port}`, "new-session-computer");
  await pageOf(first.url);
  await sees("a new chat there with the text", `document.querySelector('[data-testid="new-session-input"]')?.value === "Tidy the release notes"`);
  await sees("nothing left behind", `document.querySelector('[data-testid="new-session-input"]').value === ""`, 10_000, other.url);
  check("a new chat takes what was typed to the computer it is for", true);
  await evaluate(type("new-session-input", ""));

  // Sent, and gone to another computer in the same breath.
  await openList();
  await sees("the chats of both", `${ROWS}.length === 2`);
  await evaluate(`document.querySelector('[data-testid="session-row"]:not([data-computer])').click()`);
  await sees("the chat", `document.querySelector('[data-testid="composer-input"]') !== null`);
  await evaluate(type("composer-input", "And the week after?"));
  await sees("something to send", `document.querySelector('button[aria-label="Send" i]:not(:disabled)') !== null`);
  await evaluate(`document.querySelector('button[aria-label="Send" i]').click(); window.OmpLocal.openChatOn(${JSON.stringify(other.url)}, ${JSON.stringify(driver)})`);
  await pageOf(other.url);
  const heard = await until("the first computer to have the message", () => readFileSync(report, "utf8").includes("And the week after?"), { timeout: 60_000, every: 250 }).then(() => true, () => false);
  check("a message goes out to the computer it was written for, with another one in front", heard && !readFileSync(driver, "utf8").includes("And the week after?"));

  // The system takes the memory back.
  adb("shell", "am", "send-trim-memory", "com.omppulse.app", "RUNNING_CRITICAL");
  await until("the page behind to go", async () => (await targets()).every((target) => !target.url.startsWith(first.url)), { timeout: 10_000, every: 200 });
  pages.delete(first.url);
  await openList();
  await sees("the chats of both", `${ROWS}.length === 2`);
  await evaluate(`[...document.querySelectorAll('[data-testid="session-row"][data-computer]')][0].click()`);
  await pageOf(first.url);
  await sees("the chat", `document.body.textContent.includes("Weekly report is done.")`);
  check("without a page behind, one is loaded for the tap", true);

  // Off.
  await openList();
  await sees("the chats of both", `${ROWS}.length === 2`);
  await second.stop();
  const note = await sees("a word about it", `document.querySelector('[data-testid="switcher-missing-note"]')?.textContent`, 60_000);
  check("a computer that is off takes its chats with it, and the list says so", /offline/.test(note) && await evaluate(`${ROWS}.join()`) === "Weekly report", note);
} catch (error) {
  check("the suite runs to its end", false, `${String(error).slice(0, 300)} ${JSON.stringify(await evaluate(ROWS).catch(() => null))}`);
} finally {
  hangUp();
  await second.stop();
}
process.exit(failures);
