#!/usr/bin/env node
// Saying what should change in a page that runs, by touching it: a React app on
// its real dev server, shown in Pulse over the daemon's preview.
//
// Asserts what only a real finger, page and omp can: a tap means the element
// and does not press it, scrolling still scrolls, a held finger draws an area,
// the pins stay on their elements through a scroll, a hot reload, a full reload
// and a closed preview, and the message in omp's session file names the
// element, its component and its line of source beside a picture of it. Then the
// page is changed as omp would, and the comparison shows it before and after.
//
// Runs under e2e/with-test-daemon.sh with the scripted model. Exit code =
// number of failures. OMP_PULSE_SHOTS=<dir> also saves a picture of each step.

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { startDevApp } from "../lib/dev-app.mjs";
import { launchBrowser } from "../lib/env.mjs";
import { solidPng } from "../lib/png.mjs";
import { currentFormat, readSessionEntries } from "../lib/session-file.mjs";
import { atRest, until } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: BASE, OMP_PULSE_TEST_TOKEN: TOKEN, OMP_PULSE_TEST_SESSIONS: SESSIONS, OMP_PULSE_TEST_TMP: SCRATCH, OMP_PULSE_SHOTS: SHOTS } = process.env;
if (!BASE || !TOKEN || !SESSIONS || !SCRATCH || new URL(BASE).port === "7682") {
  console.error("run through e2e/with-test-daemon.sh");
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(ok ? `ok    ${name}` : `FAIL  ${name}${detail ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const shop = await startDevApp(join(mkdtempSync(`${SCRATCH}/page-comments-`), "shop"));
// What a build leaves behind: its script is a module, which a page without an origin is refused unless it may read its own folder.
mkdirSync(join(shop.cwd, "report"));
writeFileSync(join(shop.cwd, "report/index.html"), '<!doctype html><title>Roast report</title><link rel="stylesheet" href="./report.css"><h1>Loading</h1><img src="./chart.png" alt="Sales by month"><div id="rating"></div><a href="../notes.html">Tasting notes</a><script type="module" crossorigin src="./report.js"></script>');
writeFileSync(join(shop.cwd, "report/report.css"), "body { margin: 24px; font: 18px system-ui } img { display: block; width: 300px; height: 160px }");
writeFileSync(join(shop.cwd, "report/report.js"), `document.querySelector("h1").textContent = "Roasts in August";
// As a component of a design system keeps its parts to itself.
document.querySelector("#rating").attachShadow({ mode: "open" }).innerHTML = "<button>One star</button><button>Two stars</button>";`);
writeFileSync(join(shop.cwd, "notes.html"), "<!doctype html><title>Notes</title><style>body { margin: 24px; font: 18px system-ui }</style><h1>Tasting notes</h1><p>Plum, then cocoa.</p>");
writeFileSync(join(shop.cwd, "report/chart.png"), solidPng(300, 160, [20, 90, 230]));
const id = "019ff400-0000-7000-0000-0000000007d2";
const SESSION = `${SESSIONS}/-tmp-verify-page-comments/2026-08-21T02-00-00-000Z_${id}.jsonl`;
mkdirSync(join(SESSION, ".."), { recursive: true });
const at = new Date(Date.now() - 60_000).toISOString();
writeFileSync(SESSION, `${currentFormat([
  { type: "session", id, cwd: shop.cwd, title: "Page comments fixture", timestamp: at },
  { id: "u-1", type: "message", timestamp: at, message: { id: "mu-1", role: "user", content: [{ type: "text", text: "Start the shop." }] } },
  { id: "a-1", type: "message", timestamp: at, message: { id: "ma-1", role: "assistant", stopReason: "stop", content: [{ type: "text", text: "The shop is running, and here is the [roast report](report/index.html)." }] } },
]).map((entry) => JSON.stringify(entry)).join("\n")}\n`);

const browser = await launchBrowser();
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error).slice(0, 200)));
  const cdp = await page.createCDPSession();
  let frame;
  const shot = async (name) => { if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await atRest(page); if (frame && !frame.detached) await atRest(frame); await page.screenshot({ path: join(SHOTS, `comment-${name}.png`) }); } };
  const seen = (selector, timeout = 10_000) => page.waitForSelector(selector, { visible: true, timeout }).then(() => true, () => false);
  const gone = (selector) => page.waitForSelector(selector, { hidden: true, timeout: 10_000 }).then(() => true, () => false);
  const text = (selector) => page.evaluate((s) => document.querySelector(s)?.textContent ?? "", selector);
  const tap = async (selector) => {
    await page.waitForSelector(selector, { visible: true, timeout: 15_000 });
    await atRest(page);
    await page.tap(selector);
  };
  const live = async () => {
    await page.waitForSelector("[data-testid='live-page'][data-painted]", { timeout: 15_000 });
    return (await page.waitForSelector("[data-testid='preview-iframe']")).contentFrame();
  };
  /** What the previewed page has told Pulse so far, to wait for the next time it says it. */
  const listen = () => page.evaluate(() => { window.__said = []; addEventListener("message", ({ data }) => window.__said.push(data?.pulse)); });
  const said = (word) => page.evaluate((one) => window.__said.filter((other) => other === one).length, word);
  const saysAgain = (word, before) => page.waitForFunction((one, count) => window.__said.filter((other) => other === one).length > count, { timeout: 8_000 }, word, before).then(() => true, () => false);
  /** Where the middle of an element of the page is on the glass. `#host >>> button` is one inside a shadow root. */
  const onGlass = async (selector, index = 0) => {
    await atRest(page);
    await atRest(frame);
    const room = await page.$eval("[data-testid='preview-iframe']", (iframe) => { const { x, y, width } = iframe.getBoundingClientRect(); return { x, y, scale: width / iframe.clientWidth }; });
    const box = await frame.evaluate((s, i) => {
      const parts = s.split(" >>> "), last = parts.pop();
      const root = parts.reduce((from, host) => from.querySelector(host).shadowRoot, document);
      const { x, y, width, height } = root.querySelectorAll(last)[i].getBoundingClientRect();
      return { x, y, width, height };
    }, selector, index);
    const [left, top, width, height] = [room.x + box.x * room.scale, room.y + box.y * room.scale, box.width * room.scale, box.height * room.scale];
    return { x: left + width / 2, y: top + height / 2, left, top, width, height };
  };
  const touch = async (selector, index) => { const { x, y } = await onGlass(selector, index); await page.touchscreen.tap(x, y); };
  const finger = (type, points) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y]) => ({ x, y })) });
  const drag = async ([x0, y0], [x1, y1], { held = false } = {}) => {
    const before = await said("held");
    await finger("touchStart", [[x0, y0]]);
    if (held) await saysAgain("held", before);
    for (let step = 1; step <= 10; step++) { await finger("touchMove", [[x0 + ((x1 - x0) * step) / 10, y0 + ((y1 - y0) * step) / 10]]); await sleep(16); }
    // It stops before it lifts, or the page would glide on.
    await sleep(80);
    await finger("touchEnd", []);
  };
  /** Into commenting, as far as the page taking fingers as comments. */
  const commenting = () => page.waitForFunction(() => document.querySelector("[data-testid='comment-hint']")?.textContent === "Tap what should change", { timeout: 10_000 }).then(() => true, () => false);
  const comment = async () => { await tap("[data-testid='page-comment']"); return commenting(); };
  const write = async (note) => {
    await page.waitForSelector("[data-testid='comment-note']", { visible: true, timeout: 8_000 });
    await page.waitForFunction(() => document.activeElement?.dataset.testid === "comment-note", { timeout: 3_000 });
    await page.keyboard.type(note);
  };
  const add = async () => { await tap("[data-testid='comment-save']"); return gone("[data-testid='comment-editor']"); };
  const messages = (role) => readSessionEntries(SESSION).filter((entry) => entry.message?.role === role);
  const wordsOf = ({ message }) => message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
  const sourcesOf = ({ message }) => Promise.all(message.content.filter((part) => part.type === "image").map(async ({ mimeType, data }) => {
    if (!data.startsWith("blob:")) return `data:${mimeType};base64,${data}`;
    const answer = await fetch(`${BASE}/api/blob/${data.split(":").at(-1)}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    return `data:${mimeType};base64,${Buffer.from(await answer.arrayBuffer()).toString("base64")}`;
  }));
  /** How much of each picture is of a colour that only one thing on the page has. */
  const colours = (sources) => page.evaluate((all) => Promise.all(all.map(async (source) => {
    const bitmap = await createImageBitmap(await (await fetch(source)).blob());
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d");
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
    const found = { amber: 0, lime: 0, mark: 0, blue: 0 };
    for (let i = 0; i < data.length; i += 4) {
      const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
      if (r > 235 && g > 180 && g < 225 && b < 90) found.amber++;
      if (r > 90 && r < 160 && g > 180 && b < 60) found.lime++;
      if (r > 190 && g < 90 && b < 90) found.mark++;
      if (r < 40 && g > 60 && g < 120 && b > 200) found.blue++;
    }
    for (const colour of Object.keys(found)) found[colour] /= data.length / 4;
    return { width: bitmap.width, height: bitmap.height, ...found };
  })), sources);

  const late = Promise.withResolvers();
  const map = Promise.withResolvers();
  let lost = true;
  const hold = async (request) => {
    if (request.url().includes("/__pulse__/agent.js")) {
      if (lost) return void request.abort();
      await late.promise;
    }
    if (request.headers()["x-pulse-whole"]) await map.promise;
    void request.continue();
  };
  page.on("request", hold);
  await page.setRequestInterception(true);
  await openPairedPage(page, `${BASE}/app/#s=${encodeURIComponent(SESSION)}`, TOKEN);
  await listen();
  await tap("[data-testid='preview-chip']");
  frame = await live();
  await frame.waitForSelector("[data-testid='add-bag']");

  // ── the page's comment script is lost, and then late ──────────────────────
  await tap("[data-testid='page-comment']");
  check("a comment script that does not come is said not to, and commenting ends", await seen("::-p-text(Couldn’t start commenting)") && await gone("[data-testid='comment-panel']"));
  lost = false;
  await tap("[data-testid='page-comment']");
  await seen("[data-testid='comment-panel']");
  const basket = () => frame.$eval("[data-testid='bags']", (bags) => bags.textContent);
  await page.evaluate(() => { window.__landed = new Promise((done) => addEventListener("click", () => done(), { capture: true, once: true })); });
  await touch("[data-testid='add-bag']");
  await page.evaluate(() => window.__landed);
  check("while it is on its way a finger does not use the page", await basket() === "0 in basket" && await page.$("[data-testid='comment-editor']") === null, await basket());
  late.resolve();
  check("once it is there, commenting says what to do", await commenting());

  // ── words that were given up ──────────────────────────────────────────────
  const picks = await said("picked");
  await touch("[data-testid='add-bag']");
  await tap("[data-testid='comment-cancel']");
  map.resolve();
  const isLate = await saysAgain("picked", picks + 1);
  await atRest(page);
  check("what the page finds out about a place later does not bring its words back", isLate && await page.$("[data-testid='comment-editor']") === null);
  page.off("request", hold);
  await page.setRequestInterception(false);

  // ── without a finger ──────────────────────────────────────────────────────
  await frame.focus("[data-testid='add-bag']");
  await page.keyboard.press("Enter");
  check("Enter on a button, as from a screen reader, means the button too", await seen("[data-testid='comment-note']") && (await text("[data-testid='comment-element']")).startsWith("button “Add a bag”") && await basket() === "0 in basket", await basket());
  await tap("[data-testid='comment-cancel']");

  // ── a picture ─────────────────────────────────────────────────────────────
  await tap("[data-testid='comment-done']");
  await frame.evaluate(() => location.assign("/logo.svg"));
  check("a picture has nothing to point at, and offers no comments", await gone("[data-testid='page-comment']"));
  await frame.evaluate(() => history.back());
  check("the page behind it does", await comment());
  await frame.waitForSelector("[data-testid='add-bag']");

  // ── an element ────────────────────────────────────────────────────────────
  await shot("start");
  const { x, y } = await onGlass("[data-testid='add-bag']");
  const tapped = Date.now();
  await page.touchscreen.tap(x, y);
  await seen("[data-testid='comment-note']");
  console.log(`      tap to words: ${Date.now() - tapped} ms`);
  check("a tap on a button means the button, and does not press it", await frame.$eval("[data-testid='bags']", (bags) => bags.textContent === "0 in basket"));
  await page.waitForFunction(() => document.querySelector("[data-testid='comment-element']")?.textContent.includes("Hero"), { timeout: 8_000 }).catch(() => undefined);
  check("it is named as people and the code know it", (await text("[data-testid='comment-element']")) === "button “Add a bag” · Hero", await text("[data-testid='comment-element']"));
  await write("Make this button green");
  await shot("words");
  check("the comment is added and the next can follow", await add() && /^1 comment$/.test(await text("[data-testid='comment-hint']")));
  await shot("pin");

  // ── a finger that scrolls ─────────────────────────────────────────────────
  await drag([200, 600], [200, 380]);
  await until("the page to scroll", () => frame.evaluate(() => scrollY > 50), { timeout: 3_000 }).catch(() => undefined);
  check("a finger that moves scrolls the page and means nothing", await frame.evaluate(() => scrollY > 50) && !(await page.$("[data-testid='comment-editor']")), String(await frame.evaluate(() => scrollY)));

  // ── an area ───────────────────────────────────────────────────────────────
  const card = await onGlass("main li", 2);
  await drag([card.left + 8, card.top + 6], [card.left + card.width + 60, card.top + card.height - 8], { held: true });
  check("a finger that is held draws an area", await seen("[data-testid='comment-note']"));
  await write("These two belong together");
  await shot("area");
  check("an area takes a comment", await add() && /^2 comments$/.test(await text("[data-testid='comment-hint']")));

  // ── the element around it ─────────────────────────────────────────────────
  await touch("main li svg", 0);
  await seen("[data-testid='comment-widen']");
  const inner = await text("[data-testid='comment-element']");
  await tap("[data-testid='comment-widen']");
  await page.waitForFunction((before) => document.querySelector("[data-testid='comment-element']").textContent !== before, { timeout: 5_000 }, inner);
  const outer = await text("[data-testid='comment-element']");
  check("what is around it can be chosen instead", /^icon/.test(inner) && /^list item/.test(outer), `${inner} → ${outer}`);
  await write("Bigger tick");
  await add();
  check("a third comment", /^3 comments$/.test(await text("[data-testid='comment-hint']")));
  await frame.evaluate(() => scrollTo(0, 0));
  await shot("pins");

  // ── a pin ─────────────────────────────────────────────────────────────────
  const button = await onGlass("[data-testid='add-bag']");
  // It hangs on the corner of something small, clear of its words.
  const pinOf = ({ left, top, width }) => [left + width + 12, top - 12];
  await page.touchscreen.tap(...pinOf(button));
  await seen("[data-testid='comment-note']");
  check("a pin opens its comment again", await page.$eval("[data-testid='comment-note']", (note) => note.value) === "Make this button green");
  await tap("[data-testid='comment-note']");
  await page.keyboard.press("End");
  await page.keyboard.type(", please");
  await add();

  // ── what the page does in the meantime ────────────────────────────────────
  shop.edit("src/Hero.tsx", "Posted to your door while it is still loud.", "Posted to your door, still warm, in a box that fits through it. ".repeat(4));
  await frame.waitForFunction(() => document.body.innerText.includes("still warm"));
  const movedButton = await onGlass("[data-testid='add-bag']");
  check("the page was changed under the pins", movedButton.y > button.y + 30, `${button.y} → ${movedButton.y}`);
  await page.touchscreen.tap(...pinOf(movedButton));
  check("a pin moves with its element when the page changes", await seen("[data-testid='comment-note']", 3_000) && (await page.$eval("[data-testid='comment-note']", (note) => note.value)) === "Make this button green, please");
  await tap("[data-testid='comment-cancel']");
  await tap("[data-testid='comment-done']");
  await frame.tap("[data-testid='add-bag']");
  check("out of commenting the page works again", await frame.waitForFunction(() => document.querySelector("[data-testid='bags']").textContent === "1 in basket", { timeout: 3_000 }).then(() => true, () => false));

  await tap("[data-testid='preview-close']");
  await page.waitForSelector("[data-testid='live-page']", { hidden: true });
  const rows = await page.$$eval("[data-testid='comment-open']", (all) => all.map((row) => row.getAttribute("aria-label")));
  check("the draft lists them by what they are on", rows.join("|") === ["button “Add a bag”", "list", "list item “Single origin”"]
    .map((label, i) => `Comment ${i + 1} on ${label}, localhost:${shop.port}: ${["Make this button green, please", "These two belong together", "Bigger tick"][i]}`).join("|"), rows.join("|"));
  await shot("draft");
  await tap("[data-testid='preview-chip']");
  frame = await live();
  await frame.waitForSelector("[data-testid='add-bag']");
  check("opened again, the page knows how many it has", await page.waitForFunction(() => document.querySelector("[data-testid='page-comment']")?.textContent === "3", { timeout: 5_000 }).then(() => true, () => false));

  // ── what reaches omp ──────────────────────────────────────────────────────
  await tap("[data-testid='page-comment']");
  await tap("[data-testid='comment-send']");
  const sent = await until("the message in omp's session file", () => messages("user")[1], { timeout: 20_000 });
  const told = wordsOf(sent);
  const line = readFileSync(join(shop.cwd, "src/Hero.tsx"), "utf8").split("\n").findIndex((code) => code.includes("<button")) + 1;
  check("omp is told the page, the element, its component and its line", told.includes(
    `Comment 1 on the page \`http://localhost:${shop.port}/\`, at the button “Add a bag” (\`[data-testid="add-bag"]\`, component Hero, \`src/Hero.tsx:`) && told.includes(`src/Hero.tsx:${line}`), told);
  check("and where it stood and what should change", /\d+ × \d+ px at x \d+, y \d+ of the 390 × \d+ px viewport(, scrolled down \d+ px)?, marked 1 in the attached picture:\nMake this button green, please/.test(told), told);
  check("an area is told as an area, in what holds it", /Comment 2 on the page `[^`]+`, at an area of \d+ × \d+ px at x \d+, y \d+ of the 390 × \d+ px viewport, scrolled down \d+ px, in the list \(`[^`]+`/.test(told), told);
  const sources = await sourcesOf(sent);
  check("each has its picture", sources.length === 3, String(sources.length));
  const looks = await colours(sources);
  check("the first shows the button, marked", looks[0].amber > 0.02 && looks[0].mark > 0.002, looks);
  if (SHOTS) sources.forEach((source, i) => writeFileSync(join(SHOTS, `comment-sent-${i + 1}.${source.split(/[/;]/)[1]}`), Buffer.from(source.split(",")[1], "base64")));
  check("the page stays open, out of commenting and without pins", await gone("[data-testid='comment-panel']") && await page.$("[data-testid='live-page'][data-painted]") !== null);

  // ── before and after ──────────────────────────────────────────────────────
  await until("omp to finish", () => messages("assistant").length > 1, { timeout: 20_000 });
  shop.edit("src/Hero.tsx", "bg-amber-300 px-5", "bg-lime-500 px-5");
  await frame.waitForFunction(() => document.querySelector("[data-testid='add-bag']").className.includes("bg-lime-500"));
  await seen("[data-testid='preview-compare']");
  await shot("changed");
  const asked = Date.now();
  await tap("[data-testid='preview-compare']");
  check("the page can be compared with how it was", await seen("[data-testid='compare-stage'] img", 15_000));
  console.log(`      comparison ready: ${Date.now() - asked} ms`);
  await page.waitForFunction(() => [...document.querySelectorAll("[data-testid='compare-stage'] img")].filter((img) => img.naturalWidth).length === 2, { timeout: 10_000 });
  await shot("compare");
  const [after, was] = await colours(await page.$$eval("[data-testid='compare-stage'] img", (images) => images.map((img) => img.src)));
  check("before has the old button and after the new one", was.amber > 0.004 && was.lime < 0.0004 && after.lime > 0.004 && after.amber < 0.0004 && was.width === after.width && was.height === after.height, { was, after });

  // ── at the width of a desktop ─────────────────────────────────────────────
  const width = () => frame.evaluate(() => innerWidth);
  const desktop = async () => { await tap("[data-testid='preview-address-pill']"); await tap("[data-testid='preview-wide']"); await page.keyboard.press("Escape"); await gone("[data-testid='preview-menu']"); };
  await tap("button[aria-label='Close comparison']");
  await gone("[data-testid='compare-stage']");
  await desktop();
  await frame.waitForFunction(() => innerWidth === 1280);
  await comment();
  await touch("[data-testid='add-bag']");
  await write("And a little taller");
  await tap("[data-testid='comment-send-now']");
  await until("the comment from the wide page", () => messages("user")[2], { timeout: 20_000 });
  await until("omp to finish", () => messages("assistant").length > 2, { timeout: 20_000 });
  shop.edit("src/Hero.tsx", "bg-lime-500 px-5", "bg-amber-300 px-5");
  await desktop();
  await frame.waitForFunction(() => innerWidth === 390);
  await tap("[data-testid='preview-compare']");
  await page.waitForFunction(() => [...document.querySelectorAll("[data-testid='compare-stage'] img")].filter((img) => img.naturalWidth).length === 2, { timeout: 15_000 });
  await shot("compare-wide");
  const [narrowed, widened] = await colours(await page.$$eval("[data-testid='compare-stage'] img", (images) => images.map((img) => img.src)));
  check("a page that was commented on at a desktop's width is compared at that width", narrowed.width === widened.width && widened.width > widened.height * 0.4 && narrowed.amber > 0 && widened.lime > 0, { narrowed, widened });
  check("and is as narrow again as it was", await width() === 390, String(await width()));

  // ── an HTML file, which no server serves ──────────────────────────────────
  await tap("button[aria-label='Close comparison']");
  await tap("[data-testid='preview-close']");
  await gone("[data-testid='live-page']");
  await tap("[data-testid='composer-input']");
  await page.keyboard.type("Then the packaging");
  await (await page.waitForSelector("::-p-text(roast report)", { visible: true })).tap();
  frame = await live();
  check("a built page runs its module script", await frame.waitForFunction(() => document.querySelector("h1").textContent === "Roasts in August", { timeout: 5_000 }).then(() => true, () => false), await frame.$eval("h1", (title) => title.textContent));
  check("and it has no origin of its own, so Pulse is out of its reach", await frame.evaluate(() => origin === "null"));
  await comment();
  await touch("#rating >>> button", 1);
  await write("Say what the stars are for");
  await add();
  await touch("img");
  await write("Start the axis at zero");
  await shot("file");
  await tap("[data-testid='comment-send-now']");
  const second = await until("the comments on the file", () => messages("user")[3], { timeout: 20_000 });
  const report = wordsOf(second);
  check("omp is told the file and the element", /^Comment 2 on `report\/index\.html`, at the picture “Sales by month” \(`img\[alt="Sales by month"\]`\), 300 × 160 px/m.test(report), report);
  check("an element that a component keeps to itself is named through the component", report.startsWith("Comment 1 on `report/index.html`, at the button “Two stars” (`#rating >>> button:nth-of-type(2)`), "), report);
  const [, chart] = await colours(await sourcesOf(second));
  check("its picture shows the page's own image", chart.blue > 0.2, chart);
  check("what was half written in the chat was not sent", !report.includes("packaging"));

  // ── a page above the one that was opened ──────────────────────────────────
  await until("omp to finish", () => messages("assistant").length > 3, { timeout: 20_000 });
  await gone("[data-testid='comment-panel']");
  await frame.tap("a");
  await page.waitForFunction(() => document.querySelector("[data-testid='preview-address-pill']").textContent.includes("notes.html"), { timeout: 8_000 });
  const old = await page.$("[data-testid='preview-iframe']");
  await tap("[data-testid='preview-address-pill']");
  await tap("[data-testid='preview-reload']");
  await page.waitForFunction((before) => document.querySelector("[data-testid='preview-iframe']") !== before, { timeout: 10_000 }, old);
  frame = await live();
  check("a reload stays on the page that is open", await frame.$eval("h1", (title) => title.textContent) === "Tasting notes");
  await comment();
  await touch("h1");
  await write("Name the farm");
  await tap("[data-testid='comment-send-now']");
  const third = wordsOf(await until("the comment on the other page", () => messages("user")[4], { timeout: 20_000 }));
  check("omp is told the file that was open, by its place in the project", third.startsWith("Comment 1 on `notes.html`, at the heading “Tasting notes” (`h1`), "), third);
  await tap("[data-testid='preview-close']");
  await gone("[data-testid='live-page']");
  check("and the half-written message is still there", await page.$eval("[data-testid='composer-input']", (input) => input.value) === "Then the packaging");
  check("no error in the app", errors.length === 0, errors.join(" | "));
} catch (error) {
  failures++;
  console.log(`FAIL  ${error.stack}`);
  if (SHOTS) for (const page of await browser.pages()) await page.screenshot({ path: join(SHOTS, "comment-failed.png") }).catch(() => undefined);
} finally {
  await browser.close();
  await shop.stop();
}
console.log(failures ? `${failures} failed` : "all passed");
process.exit(Math.min(failures, 100));
