#!/usr/bin/env node
// Saying what is wrong with one spot of what an agent made, from the phone:
// tap the spot on a picture or a PDF page, or a cell of a sheet, write a line,
// and send all of it as one ordinary message.
//
// Asserts what only a real browser, daemon and omp can: a finger's tap, drag
// and pinch mean what they should while commenting and nothing else, Back
// leaves commenting before the picture, and the message omp writes to the
// session file carries the text and a picture whose mark is where the finger
// was, zoomed in or not.
//
// Runs under e2e/with-test-daemon.sh. Spawns a real omp child, answered by the
// scripted model. Exit code = number of failures.
// OMP_PULSE_SHOTS=<dir> also saves a picture of each step.

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { createRequire } from "module";
import { join } from "path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { launchBrowser, startWebApp } from "../lib/env.mjs";
import { solidPng } from "../lib/png.mjs";
import { currentFormat } from "../lib/session-file.mjs";
import { atRest, until } from "../lib/wait.mjs";

const { strToU8, zipSync } = createRequire(new URL("../../web/package.json", import.meta.url))("fflate");

const { OMP_PULSE_TEST_BASE: BASE, OMP_PULSE_TEST_TOKEN: TOKEN, OMP_PULSE_TEST_SESSIONS: SESSIONS, OMP_PULSE_TEST_TMP: SCRATCH, OMP_PULSE_SHOTS: SHOTS } = process.env;
if (!BASE || !TOKEN || !SESSIONS || !SCRATCH) {
  console.error("run through e2e/with-test-daemon.sh");
  process.exit(2);
}
if (BASE.includes("7682")) {
  console.error("refusing to run against the live daemon on 7682 — it would send a prompt into a real conversation");
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(ok ? `ok    ${name}` : `FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

// ── a project with results in it, and a plan beside it ──────────────────────
const ROOT = mkdtempSync(`${SCRATCH}/result-comments-`);
const CWD = join(ROOT, "project");
const OUTSIDE = join(ROOT, "elsewhere");
for (const dir of [join(CWD, "out"), OUTSIDE]) mkdirSync(dir, { recursive: true });
/** A4 pages with a pale box, so nothing on them is as red as a mark. */
function pdf(pages) {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Count ${pages} /Kids [${Array.from({ length: pages }, (_, i) => `${3 + i * 2} 0 R`).join(" ")}] >>`];
  for (let i = 0; i < pages; i++) {
    const stream = `0.8 0.85 0.95 rg 60 ${100 + i * 200} 240 200 re f`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> /Contents ${4 + i * 2} 0 R >>`, `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  let text = "%PDF-1.4\n";
  const offsets = objects.map((body, i) => { const at = text.length; text += `${i + 1} 0 obj\n${body}\nendobj\n`; return at; });
  const xref = text.length;
  return `${text}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
}
const S = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const xlsx = zipSync(Object.fromEntries(Object.entries({
  "xl/workbook.xml": `<workbook ${S}><sheets><sheet name="Notes" r:id="a"/><sheet name="Figures" r:id="b"/></sheets></workbook>`,
  "xl/_rels/workbook.xml.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="a" Target="worksheets/a.xml"/><Relationship Id="b" Target="worksheets/b.xml"/></Relationships>',
  "xl/worksheets/a.xml": `<worksheet ${S}><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`,
  "xl/worksheets/b.xml": `<worksheet ${S}><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Boxes</t></is></c><c r="B1"><v>1204</v></c></row></sheetData></worksheet>`,
}).map(([name, body]) => [name, strToU8(body)])));
const PLAN = join(OUTSIDE, "plan.md");
const STARTED = Date.now() - 60_000;
writeFileSync(join(CWD, "out", "shot.png"), solidPng(600, 900, [30, 120, 220]));
writeFileSync(join(CWD, "out", "report.pdf"), pdf(3));
writeFileSync(join(CWD, "out", "figures.xlsx"), xlsx);
writeFileSync(PLAN, "# Berth plan\n\nThe third berth closes in [March](https://example.com/march).\n\nNothing else changes.\n\n| Berth | Open |\n|---|---|\n| Second | Yes |\n| Third | No |\n");

const id = "019ff400-0000-7000-0000-0000000007c1";
const SESSION = `${SESSIONS}/-tmp-verify-result-comments/2026-08-21T02-00-00-000Z_${id}.jsonl`;
mkdirSync(join(SESSION, ".."), { recursive: true });
const at = (offset) => new Date(STARTED + offset).toISOString();
writeFileSync(SESSION, `${currentFormat([
  { type: "session", id, cwd: CWD, title: "Result comments fixture", timestamp: at(0) },
  { id: "u-1", type: "message", timestamp: at(0), message: { id: "mu-1", role: "user", content: [{ type: "text", text: "Make the report." }] } },
  { id: "a-1", type: "message", timestamp: at(1000), message: { id: "ma-1", role: "assistant", stopReason: "stop", content: [{ type: "text", text: `Done: \`out/shot.png\`, \`out/report.pdf\` and \`out/figures.xlsx\`. The plan is in \`${PLAN}\`.` }] } },
]).map((entry) => JSON.stringify(entry)).join("\n")}\n`);

const webApp = await startWebApp({ base: BASE });
try {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: SHOTS ? 2 : 1, isMobile: true, hasTouch: true });
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error).slice(0, 160)));
  const cdp = await page.createCDPSession();

  const seen = (selector, timeout = 15_000) => page.waitForSelector(selector, { visible: true, timeout }).then(() => true, () => false);
  const gone = (selector) => page.waitForSelector(selector, { hidden: true, timeout: 8_000 }).then(() => true, () => false);
  const count = (selector) => page.$$eval(selector, (found) => found.length);
  const text = (selector) => page.evaluate((s) => document.querySelector(s)?.textContent ?? "", selector);
  const shot = async (name) => { if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await wait(500); await page.screenshot({ path: join(SHOTS, `${name}.png`) }); } };
  /** A finger on the element, once it has stopped moving and nothing covers it. */
  const tap = async (selector) => {
    const spot = await page.waitForFunction((s) => {
      const element = document.querySelector(s), box = element?.getBoundingClientRect();
      if (!box?.width) return false;
      const point = { x: box.left + box.width / 2, y: box.top + Math.min(box.height, innerHeight - box.top) / 2 };
      const key = `${point.x},${point.y}`;
      const frames = element.dataset.at === key ? Number(element.dataset.still) + 1 : 0;
      element.dataset.at = key;
      element.dataset.still = frames;
      return frames >= 3 && element.contains(document.elementFromPoint(point.x, point.y)) && point;
    }, { timeout: 15_000, polling: "raf" }, selector);
    const { x, y } = await spot.jsonValue();
    await page.touchscreen.tap(x, y);
  };
  const touch = (type, points) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y], index) => ({ x, y, id: index })) });
  /** Fingers moving together from one set of places to another. */
  const gesture = async (from, to) => {
    await touch("touchStart", from);
    for (let step = 1; step <= 8; step++) {
      await touch("touchMove", from.map(([x, y], i) => [x + ((to[i][0] - x) * step) / 8, y + ((to[i][1] - y) * step) / 8]));
      await wait(16);
    }
    // It rests before it lifts. Lifted while it moves it throws the page, and Chromium takes a tap soon after for the one
    // that stops the page: the press arrived, the click never did.
    await wait(100);
    await touch("touchEnd", []);
  };
  const STAGE = "[data-testid='image-viewer-stage']";
  let looked = 0;
  /** Where the picture is on the glass once it rests there, from the browser and not from the app's own arithmetic. */
  const pictureBox = async () => {
    // The app moves it by writing its transform, which no animation tells of: it rests when it has not moved for eight frames.
    const rests = await page.waitForFunction((s, look) => {
      const img = document.querySelector(`${s} img`);
      if (!img?.naturalWidth) return false;
      const { x, y, width, height } = img.getBoundingClientRect(), key = [look, x, y, width, height].join();
      const frames = window.pictureRests?.key === key ? window.pictureRests.frames + 1 : 0;
      window.pictureRests = { key, frames };
      return frames >= 8 && { x, y, width, height };
    }, { timeout: 15_000, polling: "raf" }, STAGE, ++looked);
    return rests.jsonValue();
  };
  const write = async (note) => {
    await page.waitForSelector("[data-testid='comment-note']", { visible: true, timeout: 8_000 });
    check(`the words can be typed at once (“${note}”)`, await page.evaluate(() => document.activeElement?.dataset.testid === "comment-note"));
    await page.keyboard.type(note);
  };
  const add = async () => {
    await tap("[data-testid='comment-save']");
    return gone("[data-testid='comment-editor']");
  };
  const openMade = async (name) => {
    await page.evaluate(() => document.querySelector("[data-testid='made-files-all']")?.click());
    await page.waitForFunction((n) => [...document.querySelectorAll("[data-testid='made-file']")].some((row) => row.getAttribute("aria-label") === `Open ${n}`), { timeout: 15_000 }, name);
    await page.evaluate((n) => [...document.querySelectorAll("[data-testid='made-file']")].find((row) => row.getAttribute("aria-label") === `Open ${n}`).click(), name);
  };
  const closeFile = async () => {
    // The chat's own drawers are dialogs too, mounted and hidden: only one that is shown is there to close.
    const shown = () => page.$$eval("[role='dialog']", (all) => all.filter((dialog) => !dialog.closest("[hidden]") && dialog.getClientRects().length).length);
    for (let i = 0, open; i < 4 && (open = await shown()); i++) {
      await page.keyboard.press("Escape");
      await until("the dialog to close", async () => await shown() < open, { timeout: 3_000 }).catch(() => undefined);
    }
  };
  const back = async () => { const handled = await page.evaluate(() => window.__ompNativeBack("commit")); await atRest(page); return handled; };
  const draft = () => page.$eval("[data-testid='composer-input']", (input) => input.value);
  const rows = () => page.$$eval("[data-testid='comment-open']", (found) => found.map((row) => row.getAttribute("aria-label")));

  // ── a device that may only watch, in a window of its own while the other works ──
  const watching = (async () => {
    const context = await browser.createBrowserContext();
    const watcher = await context.newPage();
    await watcher.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await watcher.setRequestInterception(true);
    watcher.on("request", (request) => (new URL(request.url()).pathname === "/api/device"
      ? request.respond({ contentType: "application/json", body: JSON.stringify({ ok: true, device: { id: "watcher", role: "read" } }) })
      : request.continue()));
    await openPairedPage(watcher, `${webApp.url}#s=${encodeURIComponent(SESSION)}`, TOKEN, { waitUntil: "domcontentloaded" });
    await watcher.waitForSelector("[data-testid='made-file']", { timeout: 20_000 });
    await watcher.evaluate(() => document.querySelector("[data-testid='made-file']").click());
    await watcher.waitForSelector("[data-testid='file-image'] img", { visible: true, timeout: 15_000 });
    await wait(500);
    const offered = await watcher.$("[data-testid='comment-start']") !== null;
    await context.close();
    return offered;
  })();
  watching.catch(() => undefined); // It is waited for below, where it fails the suite.

  await openPairedPage(page, `${webApp.url}#s=${encodeURIComponent(SESSION)}`, TOKEN, { waitUntil: "domcontentloaded" });
  await seen("[data-testid='made-files']", 30_000);
  await atRest(page);
  await page.locator("[data-testid='composer-input']").fill("Please fix these before Friday.");

  // ── a picture ─────────────────────────────────────────────────────────────
  await openMade("shot.png");
  await tap("[data-testid='comment-start']");
  check("Comment on a picture opens it ready for a tap", await seen(`${STAGE}[data-commenting]`) && /Tap the spot/.test(await text("[data-testid='comment-hint']")));
  let box = await pictureBox();
  await page.touchscreen.tap(box.x + box.width * 0.5, box.y + box.height * 0.5);
  await write("Never mind");
  await shot("picture-words");
  await tap("[data-testid='comment-cancel']");
  check("Cancel goes back to the picture", await gone("[data-testid='comment-editor']") && await count("[data-testid='picture-mark']") === 0);
  await tap("[data-testid='comment-done']");
  check("Done leaves the picture as well: it was only opened to comment", await gone(STAGE));
  await closeFile();
  check("and the draft is as it was", await draft() === "Please fix these before Friday." && (await rows()).length === 0);

  await openMade("shot.png");
  await tap("[data-testid='comment-start']");
  await seen(`${STAGE}[data-commenting]`);
  box = await pictureBox();
  // Whole pixels of the glass, as a tap is reported; then where that is on the picture.
  const plain = { x: (100 - box.x) / box.width, y: (300 - box.y) / box.height };
  await page.touchscreen.tap(100, 300);
  await write("Too dark here");
  // The words and the keyboard took their room: the spot is still there to be seen.
  check("the marked spot stays in sight above the words", await page.evaluate((stage) => {
    const mark = document.querySelector("[data-testid='picture-mark']").getBoundingClientRect(), room = document.querySelector(stage).getBoundingClientRect();
    return mark.top >= room.top && mark.bottom <= room.bottom;
  }, STAGE));
  check("the comment is added and the next can follow", await add() && /1 comment here/.test(await text("[data-testid='comment-hint']")));

  box = await pictureBox();
  await gesture([[150, 330], [240, 430]], [[60, 200], [330, 560]]);
  const zoomed = await pictureBox();
  check("two fingers still zoom while commenting, and draw nothing", zoomed.width > box.width * 2 && !(await page.$("[data-testid='comment-editor']")), JSON.stringify({ box, zoomed }));
  const close = { x: (205 - zoomed.x) / zoomed.width, y: (300 - zoomed.y) / zoomed.height };
  await page.touchscreen.tap(205, 300);
  await write("This label is cut off");
  await shot("picture-zoomed");
  check("a second comment, zoomed in", await add());
  // The words opening moved the picture, to keep the spot above them.
  const moved = await pictureBox();
  const other = { x: (330 - moved.x) / moved.width, y: (420 - moved.y) / moved.height };
  await page.touchscreen.tap(330, 420);
  await write("This one goes again");
  check("a third", await add() && await count("[data-testid='picture-mark']") === 3);
  await shot("picture-marks");
  await tap("[data-testid='comment-done']");
  await gone(STAGE);
  check("the file says how many it has", /3/.test(await text("[data-testid='comment-start']")));

  // ── Back, and the viewer's own gestures ───────────────────────────────────
  await tap("[data-testid='file-image']");
  await tap("[data-testid='picture-comment']");
  await seen(`${STAGE}[data-commenting]`);
  await gesture([[200, 300]], [[200, 640]]);
  check("a drag down draws a box and does not throw the picture away", await seen("[data-testid='comment-editor']") && await page.$(STAGE) !== null);
  await back();
  check("Back leaves the words first", !(await page.$("[data-testid='comment-editor']")) && await page.$(`${STAGE}[data-commenting]`) !== null);
  await back();
  check("then commenting", await page.$(STAGE) !== null && await page.$(`${STAGE}[data-commenting]`) === null);
  await gesture([[200, 300]], [[200, 640]]);
  check("where the same drag closes the picture again", await gone(STAGE) && await seen("[data-testid='file-image']"));
  await tap("[data-testid='file-image']");
  const again = await seen(STAGE);
  await back();
  check("and Back closes it, then the file", again && await gone(STAGE) && await back() && await gone("[data-testid='file-image']"));

  // ── a PDF page ────────────────────────────────────────────────────────────
  await openMade("report.pdf");
  await page.waitForFunction(() => document.querySelectorAll("[data-testid='pdf-page'][data-state='drawn']").length >= 2, { timeout: 20_000 });
  await page.evaluate(() => document.querySelectorAll("[data-testid='pdf-page']")[1].scrollIntoView());
  await tap("[aria-label='Comment on page 2']");
  await seen(`${STAGE}[data-commenting]`, 20_000);
  box = await pictureBox();
  const area = { x: 0.2, y: 0.25, width: 0.5, height: 0.2 };
  await gesture([[box.x + box.width * area.x, box.y + box.height * area.y]], [[box.x + box.width * (area.x + area.width), box.y + box.height * (area.y + area.height)]]);
  await write("Wrong quarter");
  await shot("pdf-box");
  check("a box on a PDF page takes a comment", await add());
  await tap("[data-testid='comment-done']");
  await gone(STAGE);
  await closeFile();

  // ── a cell ────────────────────────────────────────────────────────────────
  await openMade("figures.xlsx");
  check("the workbook opens with its sheets", await seen("[data-testid='file-sheet'] [role='tab']", 30_000));
  await shot("cell-open");
  await page.evaluate(() => document.querySelectorAll("[data-testid='file-sheet'] [role='tab']")[1].click());
  await page.waitForFunction(() => document.querySelectorAll("[data-testid='sheet-grid'] td")[1]?.textContent.includes("1204"), { timeout: 8_000 });
  await page.evaluate(() => document.querySelectorAll("[data-testid='sheet-grid'] td")[1].click());
  await tap("[data-testid='comment-start']");
  await write("Should be 1240");
  await shot("cell");
  check("a cell takes a comment", await add() && /Change comment/.test(await text("[data-testid='comment-start']")));
  await closeFile();

  // Before the browser's pages are counted.
  check("a device that may only watch is offered no comment", !(await watching));

  // ── a file from another folder, by its words ──────────────────────────────
  await openMade("plan.md");
  await seen("[data-testid='file-markdown'] h1");
  await tap("[data-testid='comment-start']");
  await seen("[data-testid='comment-panel']");
  await tap("[data-testid='file-markdown'] a");
  await write("It is April");
  await shot("passage");
  check("a paragraph takes a comment, and a tap on its link opens nothing", await add() && (await browser.pages()).length === 2);
  const cell = await page.evaluateHandle(() => [...document.querySelectorAll("[data-testid='file-markdown'] td")].find((td) => td.textContent.trim() === "No"));
  await cell.evaluate((td) => td.scrollIntoView({ block: "center" }));
  await atRest(page);
  const { x: cellX, y: cellY, width: cellWidth, height: cellHeight } = await cell.boundingBox();
  await page.touchscreen.tap(cellX + cellWidth / 2, cellY + cellHeight / 2);
  await write("Open since Monday");
  check("so does a row of a table", await add());
  await closeFile();

  // ── the draft ─────────────────────────────────────────────────────────────
  check("the draft kept its words and lists every comment", await draft() === "Please fix these before Friday." && (await rows()).join("|") === [
    "Comment 1 on shot.png: Too dark here", "Comment 2 on shot.png: This label is cut off", "Comment 3 on shot.png: This one goes again",
    "Comment 4 on report.pdf, page 2: Wrong quarter", "Comment 5 on figures.xlsx, Figures B1: Should be 1240", "Comment 6 on plan.md: It is April", "Comment 7 on plan.md: Open since Monday",
  ].join("|"), (await rows()).join("|"));
  await shot("draft");
  await page.evaluate(() => document.querySelectorAll("[data-testid='comment-open']")[4].click());
  await page.waitForSelector("[data-testid='comment-sheet'] [data-testid='comment-note']", { visible: true });
  await atRest(page);
  await page.locator("[data-testid='comment-sheet'] [data-testid='comment-note']").fill("Should be 1,240");
  await tap("[data-testid='comment-sheet'] [data-testid='comment-save']");
  await gone("[data-testid='comment-sheet']");
  await page.evaluate(() => document.querySelectorAll("[data-testid='comment-row-remove']")[2].click());
  await until("the comment to go", async () => (await rows()).length < 7, { timeout: 5_000 }).catch(() => undefined);
  check("one is changed and one removed", (await rows()).length === 6 && (await rows())[3] === "Comment 5 on figures.xlsx, Figures B1: Should be 1,240", (await rows()).join("|"));
  check("nothing has been sent", readFileSync(SESSION, "utf8").split("\n").filter((line) => line.includes('"role":"user"')).length === 1);

  // ── what reaches the agent ────────────────────────────────────────────────
  await page.waitForFunction(() => document.querySelector("[data-testid='composer-send-btn']")?.disabled === false, { timeout: 8_000 });
  await tap("[data-testid='composer-send-btn']");
  let sent = null;
  for (const deadline = Date.now() + 90_000; !sent && Date.now() < deadline; await wait(50)) {
    sent = readFileSync(SESSION, "utf8").split("\n").filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } })
      .filter((entry) => entry.message?.role === "user" && entry.id !== "u-1").map((entry) => entry.message.content).at(-1) ?? null;
  }
  const said = sent?.filter((part) => part.type === "text").map((part) => part.text).join("") ?? "";
  const pictures = sent?.filter((part) => part.type === "image") ?? [];
  const percent = (value) => `${Math.round(value * 100)}%`;
  check("one message reached omp, the person's words first", said.startsWith(`Please fix these before Friday.\n\nComment 1 on \`out/shot.png\`, at ${percent(plain.x)} from the left and ${percent(plain.y)} from the top (x ${Math.round(plain.x * 600)}, y ${Math.round(plain.y * 900)} of 600 × 900 px), marked 1 in the attached picture:\nToo dark here\n\n`), said.slice(0, 260));
  check("the zoomed spot is named where the finger was", said.includes(`Comment 2 on \`out/shot.png\`, at ${percent(close.x)} from the left and ${percent(close.y)} from the top`), said.split("\n\n")[2]);
  check("the removed comment is not in it", !said.includes("Comment 3") && !said.includes("This one goes again"));
  check("the PDF comment names its page", said.includes("Comment 4 on `out/report.pdf`, page 2, at 20% to 70% from the left and 25% to 45% from the top, marked 4 in the attached picture of that page:\nWrong quarter"), said.split("\n\n")[3]);
  check("the cell comment names file, sheet, cell and value", said.includes("Comment 5 on `out/figures.xlsx`, sheet “Figures”, cell B1, which shows “1204”:\nShould be 1,240"), said.split("\n\n")[4]);
  check("the file from another folder is named by its whole path", said.includes(`Comment 6 on \`${PLAN}\`, at “The third berth closes in March.”:\nIt is April\n\n`), said.split("\n\n").at(-2));
  check("a table row is quoted whole, to be found by", said.endsWith(`Comment 7 on \`${PLAN}\`, at “Third | No”:\nOpen since Monday`), said.split("\n\n").at(-1));
  check("with one picture for each picture commented on", pictures.length === 2, `${pictures.length}`);

  const load = async (picture) => (picture.data.startsWith("blob:")
    ? Buffer.from(await (await fetch(`${BASE}/api/blob/${picture.data.split(":").at(-1)}`, { headers: { Authorization: `Bearer ${TOKEN}` } })).arrayBuffer()).toString("base64")
    : picture.data);
  /**
   * The red of the marks around a place, as fractions of the picture. A ring's
   * leftmost point is level with its centre and its lowest is under it, and
   * its number is above it, so the two give the centre.
   */
  const red = async (picture, around, reach) => page.evaluate(async ({ source, around, reach }) => {
    const image = new Image();
    image.src = source;
    await image.decode();
    const canvas = new OffscreenCanvas(image.width, image.height), context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(0, 0, image.width, image.height);
    const found = [];
    for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) {
      if (Math.abs(x / image.width - around.x) > reach || Math.abs(y / image.height - around.y) > reach) continue;
      const i = (y * image.width + x) * 4;
      if (data[i] > 190 && data[i + 1] < 120 && data[i + 2] < 120) found.push([x, y]);
    }
    if (!found.length) return null;
    const middle = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
    const left = Math.min(...found.map(([x]) => x)), bottom = Math.max(...found.map(([, y]) => y)), right = Math.max(...found.map(([x]) => x));
    return {
      x: middle(found.filter(([, y]) => y === bottom).map(([x]) => x)) / image.width, y: middle(found.filter(([x]) => x === left).map(([, y]) => y)) / image.height,
      left: left / image.width, right: right / image.width, bottom: bottom / image.height, size: [image.width, image.height],
    };
  }, { source: `data:${picture.mimeType};base64,${await load(picture)}`, around, reach });
  const near = (a, b, slack = 0.01) => Math.abs(a - b) <= slack;
  if (pictures.length === 2) {
    if (SHOTS) for (const [i, picture] of pictures.entries()) writeFileSync(join(SHOTS, `sent-${i + 1}.${picture.mimeType.split("/")[1]}`), Buffer.from(await load(picture), "base64"));
    const first = await red(pictures[0], plain, 0.09), second = await red(pictures[0], close, 0.09);
    check("the mark is where the finger was", first && near(first.x, plain.x) && near(first.y, plain.y), JSON.stringify({ first, plain }));
    check("also when the picture was zoomed in", second && near(second.x, close.x) && near(second.y, close.y), JSON.stringify({ second, close }));
    check("and the removed comment left no mark", await red(pictures[0], other, 0.03) === null, JSON.stringify(other));
    const boxed = await red(pictures[1], { x: 0.45, y: 0.35 }, 0.3);
    check("the box is around the same part of the page", boxed && near(boxed.right, area.x + area.width) && near(boxed.bottom, area.y + area.height), JSON.stringify(boxed));
  }
  check("the composer is empty again", await page.waitForFunction(() => document.querySelector("[data-testid='composer-input']")?.value === "" && !document.querySelector("[data-testid='comment-row']"), { timeout: 10_000 }).then(() => true, () => false));

  check("no page errors", pageErrors.length === 0, pageErrors[0] ?? "");
  await browser.close();
} finally {
  webApp.stop();
}

console.log(failures === 0 ? "\nall checks passed" : `\n${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
