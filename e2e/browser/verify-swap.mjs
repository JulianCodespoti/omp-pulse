#!/usr/bin/env node
// An update of the daemon while a chat is open and its agent is replying: the
// reader sees nothing of it. The reply keeps growing, what is being typed stays,
// and no notice says that the connection was lost. Watched on every frame, as a
// flicker of a few frames is what this is about. Once for a chat whose agent the
// daemon runs, and once for one in a terminal, whose omp has to dial again too.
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
const browser = await launchBrowser();
let desktop;

/** Two updates while `sessionPath` replies on screen. `updated` is called after them, while the rest of the reply comes. */
async function readThroughUpdates(chat, sessionPath, updated = () => undefined) {
  const check = (name, ...rest) => checked(`${chat}: ${name}`, ...rest);
  const page = await browser.newPage();
  await page.setViewport({ width: 393, height: 852, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.evaluateOnNewDocument(() => {
    const Native = window.WebSocket;
    window.__closed = [];
    window.WebSocket = new Proxy(Native, {
      construct(target, args) {
        const socket = new target(...args);
        if (/\/ws(\/|\?)/.test(String(args[0]))) socket.addEventListener("close", (event) => window.__closed.push(event.code));
        return socket;
      },
    });
  });
  await openPairedPage(page, `${web.url}#s=${encodeURIComponent(sessionPath)}`, TOKEN, { waitUntil: "domcontentloaded" });
  const reply = '.chat-scroll:not(.opacity-0) .is-assistant [data-testid="reply-text"]';
  // The last one: in a terminal another turn went before.
  await page.evaluate((selector) => { window.__reply = () => [...document.querySelectorAll(selector)].at(-1)?.textContent ?? ""; }, reply);
  await page.waitForFunction(() => window.__reply().length > 40 && document.querySelector('[data-testid="header-working-edge"]'), { timeout: 30_000 });
  const replies = (await page.$$(reply)).length;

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
      // On a busy machine the last line can come before the second update is over.
      if (!document.querySelector('[data-testid="header-working-edge"]') && !seen.over && !window.__reply().trimEnd().endsWith(last)) {
        seen.idle++;
        seen.idleAt ??= `${seen.frames}, ${window.__closed.length} sockets closed by then, with ${length} characters there`;
      }
      if (seen.typed && !(document.querySelector('[data-testid="composer-input"]')?.value ?? "").startsWith(seen.typed)) seen.draftLost++;
      requestAnimationFrame(look);
    };
    look();
    window.__closed.length = 0;
  }, String(LINES));

  await page.type('[data-testid="composer-input"]', "and then ");
  await page.evaluate(() => { window.__seen.typed = "and then "; });
  for (const round of [1, 2]) {
    const before = await page.evaluate(() => ({ closed: window.__closed.length, longest: window.__seen.longest }));
    await post("swap");
    await page.type('[data-testid="composer-input"]', `${round} `, { delay: 60 });
    const grew = await page.waitForFunction(({ closed, longest }) => window.__closed.length > closed && window.__seen.longest > longest + 40,
      { timeout: 10_000 }, before).then(() => true, () => false);
    check(`update ${round}: the reply on screen goes on`, grew);
  }
  const seen = await page.evaluate(() => { window.__seen.over = true; return window.__seen; });
  updated();
  const codes = await page.evaluate(() => window.__closed);
  check("the page was told to dial again, not cut off", codes.length > 0 && codes.every((code) => code === 1012), codes.join(" "));
  check(`nothing of the reply went away, in ${seen.frames} frames`, seen.shorter === 0, `${seen.shorter} frames`);
  check("no notice about the connection", seen.notices.length === 0, [...new Set(seen.notices)].join(" | "));
  check("the chat stayed at work", seen.idle === 0, `not for ${seen.idle} frames, first in frame ${seen.idleAt}`);
  check("the message being typed stayed", seen.draftLost === 0 && await page.$eval('[data-testid="composer-input"]', (input) => input.value) === "and then 1 2 ");

  const whole = Array.from({ length: LINES }, (_, i) => i + 1).join("");
  const done = await page.waitForFunction((text) => window.__reply().replace(/\s/g, "").includes(text),
    { timeout: 30_000 }, whole).then(() => true, () => false);
  check("the reply is whole", done, await page.evaluate(() => window.__reply().slice(-200)));
  await page.waitForFunction(() => !document.querySelector('[data-testid="header-working-edge"]'), { timeout: 10_000 });
  await sleep(500);
  check("it is there once", (await page.$$(reply)).length === replies);
  check("no page errors", errors.length === 0, errors.join(" | "));
  await page.close();
}

try {
  const cwd = join(mkdtempSync(`${SCRATCH}/swap-`), "project");
  mkdirSync(cwd);
  const { sessionPath } = await post("new", { cwd });
  await post("prompt", { commandId: crypto.randomUUID(), sessionPath, text: COUNT });
  let terminal;
  await readThroughUpdates("a chat Pulse runs", sessionPath, () => {
    terminal = (async () => {
      desktop = await startDesktopOmp({ tmp: SCRATCH, stateDir: STATE, sessionDir: `${SESSIONS}/-terminal`, model: await testModel() });
      // A new one has no file to open until its first turn is over.
      await desktop.type("Reply with exactly: ready");
      await until("the first turn in the terminal", () => desktop.ends() >= 1, { timeout: 60_000 });
      await sleep(500);
    })();
    terminal.catch(() => undefined); // awaited below
  });
  await terminal;
  await desktop.type(COUNT);
  await readThroughUpdates("a chat in a terminal", desktop.sessionPath);
} finally {
  desktop?.stop();
  await browser.close();
  web.stop();
}
process.exit(failures);
