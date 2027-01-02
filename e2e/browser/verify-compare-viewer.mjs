#!/usr/bin/env node
// A page, photographed in Chromium before and after a change. The only route to those
// captures in the app is the reply's markdown and the daemon's ordinary image reader.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setInterval } from "node:timers/promises";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { launchBrowser, startWebApp } from "../lib/env.mjs";
import { currentFormat } from "../lib/session-file.mjs";
import { atRest } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: BASE, OMP_PULSE_TEST_TOKEN: TOKEN, OMP_PULSE_TEST_SESSIONS: SESSIONS, OMP_PULSE_TEST_TMP: SCRATCH, OMP_PULSE_SHOTS: SHOTS } = process.env;
if (!BASE || !TOKEN || !SESSIONS || !SCRATCH || new URL(BASE).port === "7682") {
  console.error("run through e2e/run.sh e2e/browser/verify-compare-viewer.mjs");
  process.exit(2);
}
const cwd = join(SCRATCH, "compare-project");
mkdirSync(cwd, { recursive: true });
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures++;
}

// Landmarks in both axes, plus uninterrupted colour on either side of each column boundary.
const trail = `<!doctype html><meta charset="utf-8"><style>
  body {margin:0;font:15px Arial,sans-serif;--sky:#3e7ab0;--horizon:#d6f8ff;--range:#6296b4;--rock:#3d728d;
    --lake:#50c2cb;--near:#124557;--paper:#f8fbff;--ink:#17354a;--button:#14626a;background:var(--paper);color:var(--ink)}
  .dusk {--sky:#744894;--horizon:#ffca84;--range:#c76067;--rock:#7d355c;--lake:#e4876e;--near:#331e40;
    --paper:#21182a;--ink:#fff9e8;--button:#ffa770}
  svg {display:block} article {padding:26px;text-align:center} h1 {margin:10px 0 12px;font: bold 34px Georgia,serif;letter-spacing:-1px}
  small {font:bold 11px Arial;letter-spacing:2px} p {margin:0;line-height:22px;opacity:.8}
  aside {display:flex;justify-content:space-evenly;margin:30px 0;font-size:13px} b {display:block;margin-bottom:6px;font-size:20px}
  button {width:100%;padding:16px;border:0;border-radius:25px;color:var(--paper);background:var(--button);font:bold 16px Arial}
</style>
<svg viewBox="0 0 390 392" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2=".45" y2=".76"><stop stop-color="var(--sky)"/><stop offset="1" stop-color="var(--horizon)"/></linearGradient>
    <linearGradient id="lake" x1="0" y1="0" x2=".85" y2=".9"><stop stop-color="var(--horizon)"/><stop offset="1" stop-color="var(--lake)"/></linearGradient>
    <path id="fir" d="M0 0l-8 28h3l-9 22h5l-9 19h15v14h6V69h15L9 50h5L5 28h3z"/>
  </defs>
  <rect width="390" height="392" fill="url(#sky)"/>
  <circle cx="275" cy="116" r="56" fill="#fff3c5"/>
  <path fill="var(--range)" d="M0 198L112 130 167 159 214 124 337 205 390 157V300H0Z"/>
  <path fill="var(--rock)" d="M0 154L48 183 130 81 176 151 250 212 333 171 390 207V292H0Z"/>
  <path fill="#fff9f1" d="M79 145L130 81 166 136 137 118 119 152 116 125Z"/>
  <path fill="var(--near)" d="M0 188L104 216 165 253 253 258 390 185V286H0Z"/>
  <path fill="url(#lake)" d="M0 262H390V392H0Z"/>
  <path fill="var(--range)" opacity=".45" d="M0 262H390L274 291 192 304 112 356 64 286Z"/>
  <path stroke="#fff" stroke-width="2" d="M233 271h84m-52 6h45m-66 7h54m-88 21h26m-122 26h35m-86-46h63m-39 8h26" opacity=".65"/>
  <g fill="var(--near)"><path d="M0 328L102 353 229 380 320 337 390 323V392H0Z"/>
    <use href="#fir" transform="translate(366 139) scale(2.5)"/><use href="#fir" transform="translate(318 230) scale(1.5)"/>
    <use href="#fir" transform="translate(11 184) scale(2.1)"/><use href="#fir" transform="translate(54 249) scale(1.25)"/>
    <use href="#fir" x="94" y="300"/><use href="#fir" x="274" y="296"/></g>
</svg>
<article><small>ALPINE TRAILS &nbsp; / &nbsp; 08</small><h1>Mirror Lake</h1><p>Follow the ridge through the pines<br>to a lookout above the lake.</p>
<aside><div><b>8.6 km</b>Distance</div><div><b>420 m</b>Ascent</div><div><b>3 h</b>Time</div></aside><button>Save trail</button></article>`;

async function photographs(page) {
  await page.setContent(trail);
  const take = async (height, deviceScaleFactor) => {
    await page.setViewport({ width: 390, height, deviceScaleFactor });
    return page.screenshot({ encoding: "base64" });
  };
  const before = await take(714, 2), short = await take(392, 2);
  await page.evaluate(() => document.body.classList.add("dusk"));
  const after = await take(714, 3), long = await take(568, 3);
  const files = { "hero-before": before, after_hero: after, "map-old": short, "map-new": long, morning: before, evening: after };
  for (const [name, png] of Object.entries(files)) writeFileSync(join(cwd, `${name}.png`), png, "base64");
  for (const [name, y] of [["before", 40], ["after", 80]]) {
    writeFileSync(join(cwd, `route-${name}.svg`), `<svg xmlns="http://www.w3.org/2000/svg" width="390" height="120"><path d="M0 ${y}h390" stroke="black" stroke-width="14"/></svg>`);
  }
  return { before, after, short, long };
}

function chat() {
  const id = "019ff500-0000-7000-0000-000000000bfa";
  const file = join(SESSIONS, "-compare", `2026-12-21T00-00-00-000Z_${id}.jsonl`);
  mkdirSync(join(SESSIONS, "-compare"), { recursive: true });
  const at = (i) => new Date(Date.now() - 60_000 + i * 1000).toISOString();
  const rows = [
    "Show me both themes.",
    "![Morning](morning.png)\n\n![Evening](evening.png)",
    "Could the map have a caption?",
    "![Lake](map-old.png)\n\n![Lake and caption](map-new.png)\n\n![Original route](route-before.svg)\n\n![New route](route-after.svg)",
    "Can you try warmer colours at dusk?",
    'I kept the layout and warmed up the colours.\n\n| Morning | Dusk |\n|---|---|\n| <img src="hero-before.png" alt="Day trail" width="132"> | <img src="after_hero.png" alt="Dusk trail" width="132"> |',
  ];
  const content = currentFormat([
    { type: "session", id, cwd, title: "Trail colours", timestamp: at(0) },
    ...rows.map((text, i) => ({
      type: "message", id: `r-${i}`, timestamp: at(i), message: {
        id: `m-${i}`, ...(i % 2 ? { role: "assistant", stopReason: "stop" } : { role: "user" }), content: [{ type: "text", text }],
      }
    })),
  ]);
  writeFileSync(file, content.map((line) => JSON.stringify(line)).join("\n") + "\n");
  return file;
}

const web = await startWebApp({ base: BASE });
const browser = await launchBrowser();
const page = await browser.newPage();
const phone = { width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true };
const errors = [];
page.on("pageerror", (error) => errors.push(String(error).slice(0, 200)));
page.setDefaultTimeout(8_000);
const cdp = await page.createCDPSession();
const stage = "[data-testid='compare-stage']", slider = `${stage} [role='slider']`;
const photo = "[data-testid='image-viewer-stage']", compare = "button[aria-label='Compare images']";
const pill = (alt) => `.chat-scroll [data-testid='image-open']:has(img[alt='${alt}']) + ${compare}`;
const touch = (type, ...points) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });
async function shortPull(pauseMs) {
  // Supply the actual sample times rather than timing the DevTools round trips.
  const lift = Date.now() / 1000, move = lift - pauseMs / 1000;
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", timestamp: move - 0.020, touchPoints: [{ x: 200, y: 400 }] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", timestamp: move, touchPoints: [{ x: 200, y: 430 }] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", timestamp: lift, touchPoints: [] });
  await atRest(page);
}
async function shot(name) {
  const png = await page.screenshot({ encoding: "base64" });
  if (SHOTS && name) writeFileSync(join(SHOTS, `compare-${name}.png`), png, "base64");
  return png;
}
const value = () => page.$eval(slider, (node) => Number(node.getAttribute("aria-valuenow")));
const gone = (selector) => page.waitForSelector(selector, { hidden: true }).then(() => true, () => false);

async function tap(selector) {
  const button = await page.waitForSelector(selector, { visible: true });
  await button.evaluate((node) => node.scrollIntoView({ block: "center", inline: "center" }));
  await atRest(page);
  await button.tap();
}
async function opened() {
  await page.waitForFunction((s) => [...document.querySelectorAll(`${s} img`)].filter((img) => img.naturalWidth).length === 2, {}, stage);
  await atRest(page);
}

// Decode Chromium's actual screen and compare a dense grid against columns of the two
// original photographs. No layout values from the viewer enter the expected coordinates.
async function pixels(name, screen, [before, after], { split = 195, scale = 1, dx = 0, dy = 0, height = 714 } = {}) {
  const result = await page.evaluate(async (images, split, scale, dx, dy, height) => {
    const [display, a, b] = await Promise.all(images.map(async (image, i) => {
      const bytes = Uint8Array.fromBase64(image);
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      const canvas = new OffscreenCanvas(390 * 3, 844 * 3), ctx = canvas.getContext("2d");
      if (!i) ctx.drawImage(bitmap, 0, 0);
      else {
        // Use the browser's sampler: a 2x capture at 3x screen density needs interpolation.
        ctx.scale(3, 3);
        ctx.translate(195 + dx, 422 + dy);
        ctx.scale(scale, scale);
        ctx.drawImage(bitmap, -195, -height / 2, 390, 390 * bitmap.height / bitmap.width);
      }
      bitmap.close();
      return ctx.getImageData(0, 0, canvas.width, canvas.height);
    }));
    const rgb = (source, x, y) => {
      const offset = (y * 3 * source.width + x * 3) * 4;
      return source.data.subarray(offset, offset + 3);
    };
    const totals = [{ matched: 0, tested: 0 }, { matched: 0, tested: 0 }];
    for (let y = 93; y < 770; y += 13) for (let x = 4; x < 390; x += 4) {
      if (Math.abs(x - split) < 4 || Math.abs(y - 422) < 25) continue;
      const row = (y - 422 - dy) / scale + height / 2, col = (x - 195 - dx) / scale + 195;
      if (row < 0 || row >= height || col < 0 || col >= 390) continue;
      const side = x < split ? 0 : 1;
      const seen = rgb(display, x, y), expected = rgb(side ? b : a, x, y);
      totals[side].tested++;
      if (seen.every((channel, i) => Math.abs(channel - expected[i]) <= 7)) totals[side].matched++;
    }
    return totals;
  }, [screen, before, after], split, scale, dx, dy, height);
  const good = result.every(({ tested, matched }, i) => ((i === 0 && split === 0) || (i === 1 && split === 390)) ? !tested : tested > 200 && matched / tested > 0.95);
  check(name, good, result.map(({ matched, tested }) => `${matched}/${tested}`).join(" | "));
}

// Keep sampling between actual finger moves, including frames lost to unrelated main-thread work.
async function measure(name, points) {
  const layouts = async () => (await cdp.send("Performance.getMetrics")).metrics.find((metric) => metric.name === "LayoutCount").value;
  const start = await layouts();
  await touch("touchStart", ...points(0));
  await page.evaluate(() => {
    const samples = window.compareFrames = { times: [], moves: 0, moved() { samples.moves++; } };
    window.addEventListener("pointermove", samples.moved);
    const record = (time) => { samples.times.push(time); samples.frame = requestAnimationFrame(record); };
    samples.frame = requestAnimationFrame(record);
  });
  // A second of 120 Hz touch samples. Waiting for each acknowledgement would limit the
  // gesture to 30 moves a second even on an idle machine with a 60 Hz display.
  const dispatches = [];
  for await (const _ of setInterval(1000 / 120)) {
    dispatches.push(touch("touchMove", ...points((dispatches.length + 1) / 120)));
    if (dispatches.length === 120) break;
  }
  await Promise.all(dispatches);
  await touch("touchEnd");
  const { times, moves } = await page.evaluate(() => {
    const { frame, times, moves, moved } = window.compareFrames;
    cancelAnimationFrame(frame);
    window.removeEventListener("pointermove", moved);
    delete window.compareFrames;
    return { times, moves };
  });
  const count = await layouts() - start;
  const intervals = times.slice(1).map((time, i) => time - times[i]).sort((a, b) => a - b);
  const p = (quantile) => intervals[Math.ceil(quantile * intervals.length) - 1] ?? Infinity;
  const dropped = intervals.reduce((sum, interval) => sum + Math.max(0, Math.round(interval * 60 / 1000) - 1), 0);
  console.log(`      ${name}, 390×844 DPR 3 touch, 4× CPU: ${intervals.length} frames p50/p95/max ${[0.5, 0.95, 1].map((quantile) => p(quantile).toFixed(1)).join("/")} ms; ${dropped} dropped vs 60 Hz`);
  // How long a frame takes is up to the machine as well. A layout on every finger move is the viewer's
  // own, also where the machine is fast enough to hide it.
  check(`${name} lays nothing out as the finger moves`, moves > 4 && count < 5, `${moves} moves, ${count} layouts`);
}

try {
  const { before, after, short, long } = await photographs(page);
  const pair = [before, after];
  await page.setViewport(phone);
  await openPairedPage(page, `${web.url}#s=${encodeURIComponent(chat())}`, TOKEN, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.querySelector("img[alt='Dusk trail']")?.naturalWidth, { timeout: 15_000 });
  await atRest(page);
  if (SHOTS) await shot("transcript");
  check("only named after pictures offer a comparison in the transcript", await page.$$eval(`.chat-scroll ${compare}`, (items) => items.map((item) => item.parentElement.querySelector("img").alt).join()) === "Lake and caption,New route,Dusk trail");
  check("the full 44px target is inside the photo, in view before scrolling", await page.$eval(pill("Dusk trail"), (button) => {
    const p = button.getBoundingClientRect(), image = button.parentElement.querySelector("img").getBoundingClientRect();
    return p.width >= 44 && p.height >= 44 && p.left >= image.left && p.top >= image.top && p.right <= Math.min(image.right, innerWidth) && p.bottom <= Math.min(image.bottom, innerHeight);
  }));
  await tap(pill("Dusk trail"));
  await opened();
  check("the pill focuses the slider, not an intermediate image", await value() === 50 && await page.$eval(slider, (node) => node === document.activeElement) && !await page.$(photo));
  await pixels("different pixel widths share one origin and scale", await shot("rest"), pair);
  await touch("touchStart", [310, 221]);
  await touch("touchMove", [160, 222]);
  await page.waitForFunction((s) => Number(document.querySelector(s)?.getAttribute("aria-valuenow")) < 20, {}, slider);
  await pixels("150px away from the initial touch, the split has moved by exactly the same distance", await shot("drag"), pair, { split: 45 });
  await touch("touchEnd");
  check("dragging away from the grip moves it 1:1", await value() === 12);
  await touch("touchStart", [260, 301]);
  await page.waitForFunction((s) => document.querySelector(s)?.getAttribute("aria-valuenow") === "100", {}, slider);
  await page.setViewport({ ...phone, height: 780 });
  await atRest(page);
  check("holding the picture survives a change in viewport height", await value() === 100);
  await page.setViewport(phone);
  await atRest(page);
  await pixels("holding After shows Before", await shot("hold"), pair, { split: 390 });
  await touch("touchEnd");
  check("lifting the finger restores the chosen split", await value() === 12);

  await cdp.send("Performance.enable");
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  await measure("continuous swipe", (t) => [[70 + 150 * t + 140 * Math.sin(Math.PI * t), 508]]);
  await measure("pinch", (t) => [[125 - 50 * t, 374], [225 + 50 * t, 374]]);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  await cdp.send("Performance.disable");
  await atRest(page);
  await pixels("a twofold pinch stays registered under the fingers, not the centre", await shot("zoom"), pair, { scale: 2, dx: 20, dy: 48 });
  await touch("touchStart", [300, 540]);
  await touch("touchMove", [250, 484]);
  await touch("touchEnd");
  await touch("touchStart", [195, 422]);
  await touch("touchMove", [280, 422]);
  await touch("touchEnd");
  await pixels("when enlarged a finger pans both, the grip still moves the split", await shot("pan"), pair, { split: 280, scale: 2, dx: -30, dy: -8 });
  await page.touchscreen.tap(103, 351);
  await page.touchscreen.tap(103, 351);
  await atRest(page);
  await pixels("double-tap fits both again", await shot(), pair, { split: 280 });
  await page.touchscreen.tap(131, 344);
  await page.touchscreen.tap(131, 344);
  await atRest(page);
  await pixels("double-tap enlarges around the tap", await shot(), pair, { split: 280, scale: 3, dx: 128, dy: 156 });
  await page.focus(slider);
  await page.keyboard.press("ArrowLeft");
  check("the focused slider takes arrow keys", await value() === 71);
  await page.keyboard.press("End");
  check("End reveals all of Before", await value() === 100);
  await page.keyboard.press("Home");
  check("Home reveals all of After", await value() === 0);
  await page.keyboard.press("Escape");
  check("Escape closes the comparison", await gone(stage));

  await tap(pill("Dusk trail"));
  await opened();
  await shortPull(1000);
  check("pausing after a short downward pull keeps the comparison open", !!await page.$(stage));
  await shortPull(10);
  check("the same pull released while moving closes", await gone(stage));

  await tap(pill("New route"));
  await opened();
  const paper = await page.evaluate(async (screen) => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.fromBase64(screen)], { type: "image/png" }));
    const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d");
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    const red = (x, y) => ctx.getImageData(x * 3, y * 3, 1, 1).data[0];
    return red(100, 402) === 0 && red(100, 442) === 255 && red(290, 402) === 255 && red(290, 442) === 0;
  }, await shot("svg"));
  check("black paths on transparent SVGs have white paper on both sides", paper);
  await touch("touchStart", [200, 400]);
  await touch("touchMove", [198, 560]);
  await touch("touchEnd");
  check("swiping down at fit closes", await gone(stage));

  await tap("[aria-label='Open image: Lake']");
  await tap(`[role='dialog'] ${compare}`);
  await opened();
  await pixels("the image viewer compares named partners of unequal height from the top", await shot("heights"), [short, long], { height: 568 });
  const handled = await page.evaluate(() => window.__ompNativeBack("commit"));
  check("Android Back returns to the original picture", handled && await gone(stage) && !!await page.$(photo));
  await page.keyboard.press("Escape");
  check("the next Escape returns to chat", await gone(photo));
  await tap("[aria-label='Open image: Evening']");
  await tap(`[role='dialog'] ${compare}`);
  await opened();
  await pixels("the unnamed neighbour is on the older side", await shot(), pair);
  await page.setViewport({ ...phone, width: 844, height: 390 });
  await atRest(page);
  const landscape = await page.$$eval(`${stage} img`, (images) => images.map((img) => {
    const { x, y, width, height } = img.getBoundingClientRect();
    return { x, y, width, height };
  }));
  check("turning the phone fits both captures against the same edge", landscape.length === 2 && landscape.every(({ x, y, width, height }) => Math.abs(height - 390) < 1 && Math.abs(y) < 1 && Math.abs(x + width / 2 - 422) < 1));
  if (SHOTS) await shot("landscape");
  await page.setViewport(phone);
  await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
  await page.evaluate(() => localStorage.setItem("omp-appearance", JSON.stringify({ background: "light" })));
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.addStyleTag({ content: "html {font-size:150% !important}" });
  await tap(pill("Dusk trail"));
  await opened();
  await page.keyboard.press("Home");
  check("light theme at 150%: a full-size grip remains in reach at the edge", await page.$eval(slider, (slider) => {
    const box = slider.getBoundingClientRect();
    return document.documentElement.dataset.background === "light" && getComputedStyle(document.documentElement).fontSize === "24px" && box.left >= 0 && box.right >= 44;
  }));
  if (SHOTS) await shot("light");
  check("no page errors", errors.length === 0, errors.join(" | "));
} catch (error) {
  if (SHOTS) await shot("failure").catch(() => undefined);
  check("the suite runs to its end", false, `${error.stack}\n${errors.join(" | ")}`);
} finally {
  await browser.close();
  web.stop();
}
process.exit(failures);
