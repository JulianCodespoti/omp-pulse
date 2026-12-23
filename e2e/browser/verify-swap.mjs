#!/usr/bin/env node
// An update of the daemon while a chat is open and its agent is replying: the
// reader sees nothing of it. The reply keeps growing, what is being typed stays,
// and no notice says that the connection was lost. Watched on every frame, as a
// flicker of a few frames is what this is about.
//
// Real daemon, real omp child, scripted model. Exit code = number of failures.

import { mkdirSync, mkdtempSync } from "fs";
import { join } from "path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { chromium, loadPuppeteer, startWebApp } from "../lib/env.mjs";

const puppeteer = await loadPuppeteer();
const { OMP_PULSE_TEST_BASE: BASE, OMP_PULSE_TEST_TOKEN: TOKEN, OMP_PULSE_TEST_TMP: SCRATCH } = process.env;
if (!BASE || !TOKEN || !SCRATCH || BASE.includes("7682")) {
  console.error("run through e2e/with-test-daemon.sh");
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = "") => {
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

const CWD = join(mkdtempSync(`${SCRATCH}/swap-`), "project");
mkdirSync(CWD);
const { sessionPath } = await post("new", { cwd: CWD });
const LINES = 300;
await post("prompt", { commandId: crypto.randomUUID(), sessionPath, text: `Count from 1 to ${LINES}, one number per line. Nothing else.` });

const web = await startWebApp({ base: BASE, port: 5418 });
const browser = await puppeteer.launch({ executablePath: chromium(), headless: "new", args: ["--no-sandbox"] });
try {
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
  await openPairedPage(page, `${web.url}#s=${encodeURIComponent(sessionPath)}`, TOKEN);
  const reply = '.chat-scroll:not(.opacity-0) .is-assistant [data-testid="reply-text"]';
  await page.waitForFunction((selector) => (document.querySelector(selector)?.textContent.length ?? 0) > 40, { timeout: 30_000 }, reply);

  await page.evaluate((selector) => {
    const seen = (window.__seen = { shorter: 0, longest: 0, frames: 0, notices: [], idle: 0, draftLost: 0, typed: "" });
    const look = () => {
      const length = document.querySelector(selector)?.textContent.length ?? 0;
      seen.frames++;
      if (length < seen.longest) seen.shorter++;
      seen.longest = Math.max(seen.longest, length);
      for (const id of ["chat-offline-hint", "link-banner", "chat-error"]) {
        const notice = document.querySelector(`[data-testid="${id}"]`);
        if (notice) seen.notices.push(`${id}: ${notice.textContent}`);
      }
      if (!document.querySelector('[data-testid="header-working-edge"]') && !seen.over) seen.idle++;
      if (seen.typed && !(document.querySelector('[data-testid="composer-input"]')?.value ?? "").startsWith(seen.typed)) seen.draftLost++;
      requestAnimationFrame(look);
    };
    look();
    window.__closed.length = 0;
  }, reply);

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
  const codes = await page.evaluate(() => window.__closed);
  check("the page was told to dial again, not cut off", codes.length > 0 && codes.every((code) => code === 1012), codes.join(" "));
  check(`nothing of the reply went away, in ${seen.frames} frames`, seen.shorter === 0, `${seen.shorter} frames`);
  check("no notice about the connection", seen.notices.length === 0, [...new Set(seen.notices)].join(" | "));
  check("the chat stayed at work", seen.idle === 0, `not for ${seen.idle} frames`);
  check("the message being typed stayed", seen.draftLost === 0 && await page.$eval('[data-testid="composer-input"]', (input) => input.value) === "and then 1 2 ");

  const whole = Array.from({ length: LINES }, (_, i) => i + 1).join("");
  const done = await page.waitForFunction((selector, text) => document.querySelector(selector)?.textContent.replace(/\s/g, "").includes(text),
    { timeout: 30_000 }, reply, whole).then(() => true, () => false);
  check("the reply is whole", done, await page.$eval(reply, (element) => element.textContent.slice(-200)));
  await page.waitForFunction(() => !document.querySelector('[data-testid="header-working-edge"]'), { timeout: 10_000 });
  await sleep(500);
  check("it is there once", (await page.$$(reply)).length === 1);
  check("no page errors", errors.length === 0, errors.join(" | "));
} finally {
  await browser.close();
  web.stop();
}
process.exit(failures);
