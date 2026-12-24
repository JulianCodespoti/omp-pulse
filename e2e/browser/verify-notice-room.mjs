#!/usr/bin/env node
// A notice never lies over a control of the surface that is open.
//
// The daemon said "This chat has incomplete model details" as the agent of a
// chat started, and the notice lay over the terminal's Run button for the
// seconds it lasted: a tap on Run dismissed the notice. Two things were wrong.
// Nothing was incomplete: the chat had never named a model. And whatever a
// drawer, a pushed screen or a tall sheet has at its top was under a notice.
//
// Asks the browser what a finger would hit, with a real notice of the daemon
// up: the one about a chat whose model this machine does not have.
//
// Runs under e2e/with-test-daemon.sh. No model call. Exit = failure count.
// OMP_PULSE_SHOTS=<dir> also saves a picture of each surface.

import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { showSessionsList } from "../lib/chat-nav.mjs";
import { launchBrowser, startWebApp } from "../lib/env.mjs";
import { atRest } from "../lib/wait.mjs";

const BASE = process.env.OMP_PULSE_TEST_BASE;
const TOKEN = process.env.OMP_PULSE_TEST_TOKEN;
const SESSIONS = process.env.OMP_PULSE_TEST_SESSIONS;
const SCRATCH = process.env.OMP_PULSE_TEST_TMP;
const SHOTS = process.env.OMP_PULSE_SHOTS;
if (!BASE || !TOKEN || !SESSIONS || !SCRATCH) {
  console.error("run through e2e/with-test-daemon.sh");
  process.exit(2);
}
if (BASE.includes("7682")) {
  console.error("refusing to run against the live daemon on 7682");
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(ok ? `ok    ${name}` : `FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const CWD = join(mkdtempSync(`${SCRATCH}/notice-room-`), "project");
mkdirSync(CWD, { recursive: true });
writeFileSync(join(CWD, "long.txt"), Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join("\n"));
const DIR = `${SESSIONS}/-tmp-verify-notice-room`;
mkdirSync(DIR, { recursive: true });
const STARTED = Date.now() - 60_000;
/** One question and its answer, with whatever `model` says about where the answer came from. */
const chat = (n, title, model) => {
  const id = `019ff400-0000-7000-0000-0000000008d${n}`;
  const at = (offset) => new Date(STARTED + offset).toISOString();
  const path = `${DIR}/2026-08-21T02-00-00-000Z_${id}.jsonl`;
  writeFileSync(path, `${[
    { type: "session", id, cwd: CWD, title },
    { id: `u-${n}`, type: "message", timestamp: at(0), message: { role: "user", content: [{ type: "text", text: "Count the berths." }] } },
    { id: `a-${n}`, parentId: `u-${n}`, type: "message", timestamp: at(1000), message: { role: "assistant", stopReason: "stop", ...model, content: [{ type: "text", text: `Answer of ${title}` }] } },
  ].map((line) => JSON.stringify(line)).join("\n")}\n`);
  utimesSync(path, new Date(STARTED), new Date(STARTED));
  return path;
};
const unnamed = chat(1, "Unnamed model", {});
const gone = chat(2, "Gone model", { provider: "gone", model: "model" });

const web = await startWebApp({ base: BASE });
const browser = await launchBrowser();
const page = await browser.newPage();
// A small phone: a full sheet starts higher there than a notice ends.
await page.setViewport({ width: 360, height: 640, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
await page.evaluateOnNewDocument(() => {
  window.__notices = [];
  new MutationObserver(() => {
    for (const toast of document.querySelectorAll("[data-slot='toast']"))
      if (!window.__notices.includes(toast.textContent)) window.__notices.push(toast.textContent);
  }).observe(document, { childList: true, subtree: true });
});

const click = async (selector) => {
  await page.waitForSelector(selector, { timeout: 15_000 });
  await page.$eval(selector, (element) => element.click());
};
const shoot = async (name) => { if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: join(SHOTS, `${name}.png`) }); } };
const openTerminal = async (path, title) => {
  await showSessionsList(page);
  await click(`[data-testid='session-switcher'] [data-session-path='${path}']`);
  await page.waitForFunction((text) => document.querySelector(".chat-scroll:not(.opacity-0)")?.textContent.includes(text), { timeout: 20_000 }, `Answer of ${title}`);
  await click("[data-testid='workspace-tabs'] [data-value='terminal']");
  await page.waitForSelector("[data-testid='terminal-tab'] [aria-label='Command']", { visible: true, timeout: 15_000 });
  await atRest(page);
};
const run = async (command) => {
  await page.focus("[data-testid='terminal-tab'] [aria-label='Command']");
  await page.keyboard.type(command);
  await click("[data-testid='bash-run']");
};
/** The controls of `surface` that a finger cannot reach because a notice lies over them. */
const covered = async (surface) => {
  await atRest(page);
  return page.evaluate((surface) => {
    const notice = document.querySelector("[data-slot='toast']");
    const root = document.querySelector(surface);
    if (!notice || !root) return [notice ? `no ${surface}` : "no notice"];
    return [...root.querySelectorAll("button, input, textarea, a[href], [role='tab']")].flatMap((element) => {
      const box = element.getBoundingClientRect();
      if (!box.width || !box.height || box.bottom <= 0 || box.top >= innerHeight) return [];
      const hits = [0.2, 0.5, 0.8].map((at) => document.elementFromPoint(box.left + box.width / 2, box.top + box.height * at));
      return hits.some((hit) => hit?.closest("[data-slot='toast']")) ? [element.getAttribute("aria-label") ?? element.textContent.trim().slice(0, 40)] : [];
    });
  }, surface);
};
const clear = async (what, surface, shot) => {
  const under = await covered(surface);
  await shoot(shot);
  check(`${what}: no control lies under the notice`, under.length === 0, under.join(", "));
};

try {
  await openPairedPage(page, web.url, TOKEN);

  // The daemon says what it has to say about the model before the command's own output.
  await openTerminal(unnamed, "Unnamed model");
  await run("echo opened");
  await page.waitForFunction(() => document.querySelector("[data-testid='bash-output']")?.textContent.includes("opened"), { timeout: 60_000 });
  const said = await page.evaluate(() => window.__notices);
  check("a chat that never named its model opens without a word about it", said.length === 0, said.join(" | "));

  await click("[data-testid='workspace-close']");
  await openTerminal(gone, "Gone model");
  await run("sleep 45");
  await page.waitForFunction(() => document.querySelector("[data-slot='toast']")?.textContent.includes("gone/model isn't available here"), { timeout: 60_000 });
  // A finger resting on a notice holds it, so that it is still there on every surface.
  await page.$eval("[data-slot='toast']", (toast) => toast.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, pointerType: "touch" })));
  await clear("terminal, a command running", "[data-testid='workspace-drawer']", "1-terminal");
  await click("[aria-label='Stop command']");
  await page.waitForSelector("[data-testid='bash-output']", { timeout: 15_000 });
  await page.type("[data-testid='terminal-tab'] [aria-label='Command']", "ls");
  await clear("terminal, ready to run", "[data-testid='workspace-drawer']", "2-run");

  await click("[data-testid='workspace-tabs'] [data-value='files']");
  await page.waitForFunction(() => document.querySelector("[data-testid='files-tab']")?.textContent.includes("long.txt"), { timeout: 15_000 });
  await clear("files", "[data-testid='workspace-drawer']", "3-files");
  await page.evaluate(() => [...document.querySelectorAll("[data-testid='files-tab'] button")].find((row) => row.textContent.includes("long.txt")).click());
  await page.waitForFunction(() => document.querySelector("[data-sheet-panel]")?.textContent.includes("line 40"), { timeout: 15_000 });
  await clear("a full sheet", "[data-sheet-panel]", "4-sheet");
  await click("[data-testid='sheet-close']");
  await page.waitForFunction(() => !document.querySelector("[data-sheet-panel]"), { timeout: 10_000 });

  await click("[data-testid='workspace-close']");
  await click("[data-testid='session-back']");
  await page.waitForSelector("[data-testid='session-switcher'][data-open]", { timeout: 10_000 });
  await clear("the chats", "[data-testid='session-switcher']", "5-chats");
  await click("[data-testid='switcher-settings']");
  await page.waitForSelector("[data-testid='settings-screen']", { timeout: 10_000 });
  await clear("settings", "[data-testid='settings-screen']", "6-settings");

  await page.$eval("[data-slot='toast']", (toast) => toast.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1, pointerType: "touch" })));
  await page.waitForFunction(() => !document.querySelector("[data-slot='toast']"), { timeout: 15_000 });
  await atRest(page);
  const left = await page.evaluate(() => document.documentElement.style.getPropertyValue("--notice-bottom"));
  check("the room goes with the notice", left === "", left);
} catch (error) {
  await shoot("error");
  check("the run", false, String(error).slice(0, 300));
} finally {
  await browser.close();
  web.stop();
}
process.exit(failures);
