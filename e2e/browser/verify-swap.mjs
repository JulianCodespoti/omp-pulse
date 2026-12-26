#!/usr/bin/env node
// An update of the daemon while a chat is open and its agent is replying: the
// reader sees nothing of it. The reply keeps growing, what is being typed stays,
// and no notice says that the connection was lost. Watched on every frame, as a
// flicker of a few frames is what this is about. In two chats at once: one whose
// agent the daemon runs, and one in a terminal, whose omp has to dial again too.
//
// At once, because the new daemon speaks of one chat before the other. The app took
// its word on the one for word on both, and showed the other as stopped until its
// own came. Which chat is first is chance, but it is the wrong one for one reader.
//
// Real daemon, real omp child, scripted model. Exit code = number of failures.

import { mkdirSync, mkdtempSync } from "fs";
import { join } from "path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { startDesktopOmp } from "../lib/desktop-omp.mjs";
import { launchBrowser, startWebApp, testModel } from "../lib/env.mjs";
import { until } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: BASE, OMP_PULSE_TEST_TOKEN: TOKEN, OMP_PULSE_TEST_TMP: SCRATCH, OMP_PULSE_TEST_SESSIONS: SESSIONS, OMP_PULSE_TEST_STATE_DIR: STATE } = process.env;
if (!BASE || !TOKEN || !SCRATCH || !SESSIONS || !STATE || BASE.includes("7682")) {
  console.error("run through e2e/with-test-daemon.sh");
  process.exit(2);
}

let failures = 0;
const checked = (name, ok, detail = "") => {
  console.log(ok ? `ok    ${name}` : `FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const post = async (path, body) => {
  const response = await fetch(`${BASE}/api/${path}`, {
    method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response.json();
};

const LINES = 300;
const COUNT = `Count from 1 to ${LINES}, one number per line. Nothing else.`;
const web = await startWebApp({ base: BASE });
// A browser for each reader: a page behind another one draws no frames.
const browsers = await Promise.all([launchBrowser(), launchBrowser()]);
let desktop;

/** Two updates while `sessionPath` replies on screen. `update` makes one, for all readers. */
async function readThroughUpdates(browser, chat, sessionPath, update) {
  const check = (name, ...rest) => checked(`${chat}: ${name}`, ...rest);
  const page = await browser.newPage();
  await page.setViewport({ width: 393, height: 852, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.evaluateOnNewDocument(() => {
    const Native = window.WebSocket;
    window.__closed = [];
    window.__unclean = 0;
    // The app's two sockets are back in either order. Here the open chat's waits for
    // the listing's, which tells of every chat at work, or the order that showed the
    // chat as stopped would come up in some runs only.
    let listingSpoke = false;
    let waiting = [];
    const speakLast = (socket) => {
      let held = null;
      socket.addEventListener("message", (event) => {
        if (held === null && !listingSpoke) {
          held = [];
          waiting.push(() => {
            const late = held;
            held = false;
            for (const data of late) socket.dispatchEvent(new MessageEvent("message", { data }));
          });
        }
        if (!held) return;
        event.stopImmediatePropagation();
        held.push(event.data);
      });
    };
    const speakFirst = (socket) => {
      listingSpoke = false;
      socket.addEventListener("message", (event) => {
        if (listingSpoke || JSON.parse(event.data).type !== "activity") return;
        listingSpoke = true;
        // Once the app has read this one.
        setTimeout(() => waiting.splice(0).forEach((release) => release()));
      });
    };
    window.WebSocket = new Proxy(Native, {
      construct(target, args) {
        const socket = new target(...args);
        if (window.__seen) (/\/ws\/sessions/.test(String(args[0])) ? speakFirst : speakLast)(socket);
        if (/\/ws(\/|\?)/.test(String(args[0]))) socket.addEventListener("close", (event) => {
          window.__closed.push(event.code);
          if (!event.wasClean) window.__unclean++;
        });
        return socket;
      },
    });
  });
  await openPairedPage(page, `${web.url}#s=${encodeURIComponent(sessionPath)}`, TOKEN, { waitUntil: "domcontentloaded" });
  const reply = '.chat-scroll:not(.opacity-0) .is-assistant [data-testid="reply-text"]';
  // The last one: in a terminal another turn went before.
  await page.evaluate((selector) => { window.__reply = () => [...document.querySelectorAll(selector)].at(-1)?.textContent ?? ""; }, reply);
  await page.waitForFunction(() => window.__reply().length > 40 && document.querySelector('[data-testid="composer-stop-btn"]'), { timeout: 30_000 });
  const replies = () => page.$$eval(reply, (all) => all.map((one) => one.textContent.replace(/\s+/g, " ").slice(0, 20)));
  const before = await replies();

  await page.evaluate((last) => {
    const seen = (window.__seen = { shorter: 0, longest: 0, frames: 0, notices: [], idle: 0, draftLost: 0, typed: "" });
    const look = () => {
      const { length } = window.__reply();
      seen.frames++;
      if (length < seen.longest) seen.shorter++;
      seen.longest = Math.max(seen.longest, length);
      for (const id of ["chat-offline-hint", "link-banner", "chat-error"]) {
        const notice = document.querySelector(`[data-testid="${id}"]`);
        if (notice) seen.notices.push(`${id}: ${notice.textContent}`);
      }
      if (seen.typed && !(document.querySelector('[data-testid="composer-input"]')?.value ?? "").startsWith(seen.typed)) seen.draftLost++;
      requestAnimationFrame(look);
    };
    look();
    // At each change of the page, not only when a frame is drawn: whether one falls
    // into the few milliseconds between two messages of the daemon is chance.
    const working = () => Boolean(document.querySelector('[data-testid="composer-stop-btn"]'));
    let was = true;
    new MutationObserver(() => {
      const is = working();
      // On a busy machine the last line can come before the second update is over.
      if (was && !is && !seen.over && !window.__reply().trimEnd().endsWith(last)) {
        seen.idle++;
        seen.idleAt ??= `with ${window.__closed.length} sockets closed by then and ${window.__reply().length} characters there`;
      }
      was = is;
    }).observe(document.body, { childList: true, subtree: true });
    window.__closed.length = 0;
    window.__unclean = 0;
  }, String(LINES));

  await page.type('[data-testid="composer-input"]', "and then ");
  await page.evaluate(() => { window.__seen.typed = "and then "; });
  for (const round of [1, 2]) {
    const held = await page.evaluate(() => ({ closed: window.__closed.length, longest: window.__seen.longest }));
    await update();
    await page.type('[data-testid="composer-input"]', `${round} `, { delay: 60 });
    const grew = await page.waitForFunction(({ closed, longest }) => window.__closed.length > closed && window.__seen.longest > longest + 40,
      { timeout: 10_000 }, held).then(() => true, () => false);
    check(`update ${round}: the reply on screen goes on`, grew);
  }
  const seen = await page.evaluate(() => { window.__seen.over = true; return window.__seen; });
  const codes = await page.evaluate(() => window.__closed);
  check("the page was told to dial again, not cut off", codes.length > 0 && codes.every((code) => code === 1012), codes.join(" "));
  const unclean = await page.evaluate(() => window.__unclean);
  check("the sockets closed cleanly", unclean === 0, `${unclean} incomplete handshakes`);
  check(`nothing of the reply went away, in ${seen.frames} frames`, seen.shorter === 0, `${seen.shorter} frames`);
  check("no notice about the connection", seen.notices.length === 0, [...new Set(seen.notices)].join(" | "));
  check("the chat stayed at work", seen.idle === 0, `it stopped ${seen.idle} times, first ${seen.idleAt}`);
  check("the message being typed stayed", seen.draftLost === 0 && await page.$eval('[data-testid="composer-input"]', (input) => input.value) === "and then 1 2 ");

  const whole = Array.from({ length: LINES }, (_, i) => i + 1).join("");
  const done = await page.waitForFunction((text) => window.__reply().replace(/\s/g, "").includes(text),
    { timeout: 30_000 }, whole).then(() => true, () => false);
  check("the reply is whole", done, await page.evaluate(() => window.__reply().slice(-200)));
  await page.waitForFunction(() => !document.querySelector('[data-testid="composer-stop-btn"]'), { timeout: 10_000 });
  await sleep(500);
  const after = await replies();
  check("it is there once", after.length === before.length, `${before.join(" | ")} became ${after.join(" | ")}`);
  check("no page errors", errors.length === 0, errors.join(" | "));
  await page.close();
}

/** Something that `readers` do once, together, when the last of them has come. */
function together(readers, act) {
  let waiting = [];
  return () => new Promise((resolve, reject) => {
    waiting.push({ resolve, reject });
    if (waiting.length < readers) return;
    const all = waiting;
    waiting = [];
    act().then(() => all.forEach((one) => one.resolve()), (error) => all.forEach((one) => one.reject(error)));
  });
}

try {
  const cwd = join(mkdtempSync(`${SCRATCH}/swap-`), "project");
  mkdirSync(cwd);
  const [{ sessionPath }] = await Promise.all([
    post("new", { cwd }),
    (async () => {
      desktop = await startDesktopOmp({ tmp: SCRATCH, stateDir: STATE, sessionDir: `${SESSIONS}/-terminal`, model: await testModel() });
      // A new one has no file to open until its first turn is over.
      await desktop.type("Reply with exactly: ready");
      await until("the first turn in the terminal", () => desktop.ends() >= 1, { timeout: 60_000 });
      await sleep(500);
    })(),
  ]);
  await Promise.all([desktop.type(COUNT), post("prompt", { commandId: crypto.randomUUID(), sessionPath, text: COUNT })]);
  const update = together(2, () => post("swap"));
  await Promise.all([
    readThroughUpdates(browsers[0], "a chat Pulse runs", sessionPath, update),
    readThroughUpdates(browsers[1], "a chat in a terminal", desktop.sessionPath, update),
  ]);
} finally {
  desktop?.stop();
  await Promise.all(browsers.map((browser) => browser.close()));
  web.stop();
}
process.exit(failures);
