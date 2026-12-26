#!/usr/bin/env node
// The pictures an agent looked at are read like photos: one opens, and a sideways swipe goes
// to the next of that turn, also to those behind "+N".
//
// Each picture had a viewer of its own. One person opened and closed 141 of them in 42 hours,
// 111 one after another, up to 15 in a row (telemetry, December 2026).
//
// Runs under e2e/with-test-daemon.sh; no model. Exit code = number of failures.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { launchBrowser, startWebApp } from "../lib/env.mjs";
import { atRest, until } from "../lib/wait.mjs";
import { gradientPng } from "../../scripts/ui/states/fixtures.mjs";

const { OMP_PULSE_TEST_BASE: BASE, OMP_PULSE_TEST_TOKEN: TOKEN, OMP_PULSE_TEST_SESSIONS: SESSIONS, OMP_PULSE_TEST_TMP: SCRATCH } = process.env;
if (!BASE || !TOKEN || !SESSIONS || !SCRATCH) {
  console.error("run through e2e/with-test-daemon.sh");
  process.exit(2);
}
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures++;
};

// Two turns: two pictures, then eight. Each is as wide as its number says, so it can be told which is shown.
const cwd = join(SCRATCH, "pictures");
mkdirSync(cwd, { recursive: true });
let time = Date.now() - 3_600_000, parent = null, count = 0;
const entry = (message) => {
  const id = (0xa0000000 + count++).toString(16), row = { type: "message", id, parentId: parent, timestamp: new Date((time += 1_000)).toISOString(), message };
  parent = id;
  return row;
};
const width = (turn, i) => 200 + turn * 100 + i;
const looks = (turn, many) => Array.from({ length: many }, (_, i) => [
  entry({ role: "assistant", content: [{ type: "toolCall", id: `c${turn}-${i}`, name: "read", arguments: { path: `${turn}-${i}.png` } }], stopReason: "toolUse" }),
  entry({ role: "toolResult", toolCallId: `c${turn}-${i}`, toolName: "read", isError: false, content: [{ type: "image", mimeType: "image/png", data: gradientPng(width(turn, i), 420, 20 * i) }] }),
]).flat();
const says = (role, text) => entry({ role, content: [{ type: "text", text }], ...(role === "assistant" ? { stopReason: "stop" } : {}) });
const id = "019ff500-0000-7000-0000-0000000000aa", file = join(SESSIONS, "-pictures", `2026-09-01T00-00-00-000Z_${id}.jsonl`);
mkdirSync(join(SESSIONS, "-pictures"), { recursive: true });
writeFileSync(file, [{ type: "session", version: 3, id, timestamp: new Date(time).toISOString(), cwd, title: "Pictures of the work" },
  says("user", "Check the header."), ...looks(1, 2), says("assistant", "It looks right."),
  says("user", "And every page?"), ...looks(2, 8), says("assistant", "All eight are right.")].map((row) => JSON.stringify(row)).join("\n") + "\n");

// In one run the tail starts with picture 7 of 15 and shows five plus a +4
// tile. Three more calls at the end leave exactly six thumbnails, no tile.
function pagedRun(checks) {
  parent = null;
  const pagedId = `019ff500-0000-7000-0000-0000000000b${checks}`;
  const paged = join(SESSIONS, "-pictures", `2026-09-01T00-00-00-001Z_${pagedId}.jsonl`);
  writeFileSync(paged, [{ type: "session", version: 3, id: pagedId, timestamp: new Date(time).toISOString(), cwd, title: "Screens in a long run" },
    says("user", "Check the header."), says("assistant", "It looks right."),
    says("user", "Check the report."), ...looks(3, 15),
    ...Array.from({ length: checks }, (_, i) => [
      entry({ role: "assistant", content: [{ type: "toolCall", id: `b${i}`, name: "bash", arguments: { command: "npm test" } }], stopReason: "toolUse" }),
      entry({ role: "toolResult", toolCallId: `b${i}`, toolName: "bash", content: [{ type: "text", text: "ok" }] }),
    ]).flat(),
    says("assistant", Array.from({ length: 9 }, (_, n) => `Review the report for page ${n}. The total in the footer matches the report.`).join("\n\n")),
  ].map((row) => JSON.stringify(row)).join("\n") + "\n");
  return paged;
}
const nine = pagedRun(0), six = pagedRun(3);

const webApp = await startWebApp({ base: BASE });
const browser = await launchBrowser();
const page = await browser.newPage();
await page.setViewport({ width: 411, height: 840, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
const pageErrors = [];
page.on("pageerror", (error) => pageErrors.push(String(error).slice(0, 200)));

const STAGE = "[data-testid='image-viewer-stage']";
/** The viewer as somebody sees it: which picture is in the middle, and where it says that it is. */
const seen = () => page.evaluate((stage) => {
  const middle = [...document.querySelectorAll(`${stage} img`)].find((img) => { const box = img.getBoundingClientRect(); return Math.abs(box.left + box.width / 2 - innerWidth / 2) < 2; });
  return { width: middle?.complete ? middle.naturalWidth : null, says: document.querySelector("[data-testid='image-viewer-count']")?.textContent ?? null, open: document.querySelector(stage) !== null };
}, STAGE);
const shows = (turn, i, of) => until(`picture ${i + 1} of ${of}`, async () => { const now = await seen(); return now.width === width(turn, i) && now.says === `${i + 1} of ${of}` && now; }, { timeout: 8_000 });
const swipe = async (dx, dy = 0, pause = 0) => {
  const x = dx < 0 ? 340 : 70, y = 380, steps = 6;
  await page.touchscreen.touchStart(x, y);
  for (let i = 1; i <= steps; i++) {
    await page.touchscreen.touchMove(x + (dx * i) / steps, y + (dy * i) / steps);
    if (pause) await new Promise((done) => setTimeout(done, pause));
  }
  await page.touchscreen.touchEnd();
};
const open = async (turn, i) => {
  const picture = await page.waitForFunction((w) => [...document.querySelectorAll("[data-testid='image-open']")].find((node) => node.querySelector("img")?.naturalWidth === w), { timeout: 15_000 }, width(turn, i));
  await picture.evaluate((node) => { node.scrollIntoView({ block: "center" }); });
  await atRest(page);
  await picture.tap();
};
const closed = () => page.waitForSelector(STAGE, { hidden: true, timeout: 5_000 }).then(() => true, () => false);

async function pressAcrossPage(paged, number, hidden) {
  // A fresh launch into the long run, not a hash change inside the open chat.
  await page.goto("about:blank");
  // Let the earlier page land between the finger coming down and lifting.
  let earlier;
  await page.setRequestInterception(true);
  const hold = (request) => {
    const url = new URL(request.url());
    if (!earlier && url.pathname === "/api/history" && url.searchParams.has("before")) earlier = request;
    else void request.continue();
  };
  page.on("request", hold);
  await openPairedPage(page, `${webApp.url}#s=${encodeURIComponent(paged)}`, TOKEN, { waitUntil: "domcontentloaded" });
  const grid = ".chat-scroll:not(.opacity-0) [data-testid='work-shots']";
  const first = `${grid} figure:not([hidden]) img`;
  await page.waitForSelector(grid);
  await atRest(page);
  await page.evaluate(() => { document.querySelector(".chat-scroll").scrollTop = 1; });
  await until("the beginning of the run", () => earlier);
  await page.waitForFunction((selector, w) => document.querySelector(selector)?.naturalWidth === w, {}, first, width(3, number - 1));
  await atRest(page);
  const point = await page.$eval(first, (img) => {
    const box = img.getBoundingClientRect();
    return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) };
  });
  const under = () => page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.naturalWidth, point);
  const down = await under();
  const finger = await page.touchscreen.touchStart(point.x, point.y);
  await earlier.continue();
  page.off("request", hold);
  await page.setRequestInterception(false);
  await page.waitForFunction((selector) => document.querySelectorAll(`${selector} figure`).length === 15, {}, grid);
  await atRest(page);
  await page.waitForFunction((selector) => document.querySelector(selector)?.naturalWidth, {}, first);
  const up = await under();
  await finger.end();
  const result = await until("the open picture", async () => {
    const picture = await seen();
    return picture.width && picture;
  });
  const detail = `image width at press ${down}, at lift ${up}, opened ${result.width} (${result.says})`;
  check("earlier history does not swap the screenshot under the finger", down === width(3, number - 1) && down === up, detail);
  check("lift opens the picture that was pressed, in its full set", result.width === down && result.says === `${number} of 15`, detail);
  await page.keyboard.press("Escape");
  check("the picture closes", await closed());
  await atRest(page);
  const more = "[data-testid='work-shots-more']";
  check(`${hidden} more pictures are available`, await page.$eval(more, (node) => node.textContent) === `+${hidden}`);
  await page.tap(more);
  await page.waitForFunction((selector) => document.querySelectorAll(`${selector} figure:not([hidden])`).length === 15, {}, grid);
  await page.waitForFunction((selector) => document.querySelector(selector)?.naturalWidth, {}, first);
  check("showing them all starts at the beginning", await page.$eval(first, (img) => img.naturalWidth) === width(3, 0));
}

try {
  await openPairedPage(page, `${webApp.url}#s=${encodeURIComponent(file)}`, TOKEN, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.body.textContent.includes("All eight are right."), { timeout: 30_000 });
  await atRest(page);
  const strip = await page.$$eval("[data-testid='work-shots']", (strips) => strips.at(-1).querySelectorAll("[data-testid='run-photo']:not([hidden])").length);
  check("five of eight are in the chat, the rest behind +3", strip === 5 && await page.$eval("[data-testid='work-shots-more']", (more) => more.textContent) === "+3", `${strip}`);

  await open(2, 0);
  await shows(2, 0, 8);
  check("a tap opens the picture, and says how many there are", true);
  await swipe(200);
  await atRest(page);
  check("before the first there is nothing", (await shows(2, 0, 8)).open);
  for (let i = 1; i < 8; i++) { await swipe(-200); await shows(2, i, 8); }
  check("each swipe goes to the next, also to those behind +3", true);
  await swipe(-200);
  await atRest(page);
  check("and after the last there is nothing", (await shows(2, 7, 8)).open);
  await swipe(60, 0, 60);
  await atRest(page);
  check("a slip of the finger goes nowhere", (await seen()).says === "8 of 8", (await seen()).says);

  // Two swipes with no time between them are two pictures.
  await swipe(200); await swipe(200);
  await shows(2, 5, 8);
  check("a second swipe does not wait for the first", true);

  // Zoomed in, a drag moves the picture under the finger.
  await page.touchscreen.tap(205, 400); await page.touchscreen.tap(205, 400);
  await until("the picture to be larger", () => page.$eval(`${STAGE} img`, (img) => /scale\(3\)/.test(img.style.transform)));
  await swipe(-200);
  await atRest(page);
  check("a drag on an enlarged picture moves it, not the next one in", (await seen()).says === "6 of 8", (await seen()).says);
  await page.touchscreen.tap(205, 400); await page.touchscreen.tap(205, 400);
  await until("the picture to be whole", () => page.$eval(`${STAGE} img`, (img) => /scale\(1\)/.test(img.style.transform)));
  await new Promise((done) => setTimeout(done, 350)); // no longer the first half of a double tap
  await swipe(0, 300);
  check("a swipe down closes it", await closed());

  await open(1, 1);
  await shows(1, 1, 2);
  check("the first tap after that swipe opens a picture, and another turn's are its own", true);
  await page.waitForFunction((stage) => document.activeElement?.matches(stage), {}, STAGE);
  await page.keyboard.press("ArrowLeft");
  await shows(1, 0, 2);
  check("arrow keys go to and fro", true);
  await page.keyboard.press("Escape");
  check("Escape closes it", await closed());

  await pressAcrossPage(nine, 7, 10);
  await pressAcrossPage(six, 10, 9);
  check("no page errors", pageErrors.length === 0, pageErrors.join(" | "));
} catch (error) {
  check("the suite runs to its end", false, `${String(error).slice(0, 300)} ${JSON.stringify(await seen().catch(() => null))}`);
} finally {
  await browser.close();
  await webApp.stop?.();
}
process.exit(failures);
