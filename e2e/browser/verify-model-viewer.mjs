#!/usr/bin/env node
// A 3D print on the phone: turned, zoomed, measured and commented on. The sighted
// points lie on the pulley's machined top, one on the lip and one on the hub.
// OMP_PULSE_TEST_STL can add a local STL (or a path-delimited list). OMP_PULSE_STL_GPU=1
// requests hardware Vulkan; the GL renderer, not the flag, says what was actually used.
// OMP_PULSE_STL_MAIN_THREAD=1 times the same worker module on the throttled UI thread.
import { copyFileSync, mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { setInterval } from "node:timers/promises";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { launchBrowser, startWebApp } from "../lib/env.mjs";
import { pulley } from "../lib/pulley.mjs";
import { currentFormat, readSessionEntries } from "../lib/session-file.mjs";
import { atRest, until } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: BASE, OMP_PULSE_TEST_TOKEN: TOKEN, OMP_PULSE_TEST_SESSIONS: SESSIONS, OMP_PULSE_TEST_TMP: SCRATCH, OMP_PULSE_SHOTS: SHOTS } = process.env;
if (!BASE || !TOKEN || !SESSIONS || !SCRATCH || new URL(BASE).port === "7682") throw new Error("Run through e2e/with-test-daemon.sh, never against the live daemon");
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}`);
  if (!ok) failures++;
}

const started = Date.now() - 60_000;
const cwd = mkdtempSync(`${SCRATCH}/pulley-`);
const dir = join(cwd, "out");
mkdirSync(dir);
const small = "pulley.stl", large = "fine.stl", ascii = "plate.STL", broken = "broken.stl", missing = "deleted.stl";
writeFileSync(join(dir, small), pulley(300, 2));
writeFileSync(join(dir, large), pulley(1500, 5));
writeFileSync(join(dir, ascii), "solid plate\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 30 0 0\nvertex 30 60 0\nendloop\nendfacet\nendsolid plate\n");
writeFileSync(join(dir, broken), "solid bracket\nfacet normal 0 0 1\nouter loop\nvertex 0 1 2\nvertex 1 2");
writeFileSync(join(dir, missing), "solid");
const other = (process.env.OMP_PULSE_TEST_STL ?? "").split(delimiter).filter(Boolean).map((path, i) => {
  const file = `sample-${i + 1}.stl`;
  copyFileSync(path, join(dir, file));
  return file;
});
const reply = [small, large, ascii, broken, missing, ...other].map((path) => `- \`out/${path}\``).join("\n");
const id = "019ff400-0000-7000-0000-0000000009c3";
const session = `${SESSIONS}/-tmp-verify-model-viewer/2026-08-21T02-00-00-000Z_${id}.jsonl`;
mkdirSync(join(session, ".."), { recursive: true });
const at = (ms) => new Date(started + ms).toISOString();
writeFileSync(session, `${currentFormat([
  { type: "session", id, cwd, title: "Print a pulley", timestamp: at(0) },
  { id: "u-1", type: "message", timestamp: at(0), message: { id: "mu-1", role: "user", content: [{ type: "text", text: "Make a double belt pulley." }] } },
  { id: "a-1", type: "message", timestamp: at(1_000), message: { id: "ma-1", role: "assistant", stopReason: "stop", content: [{ type: "text", text: `Ready to print:\n\n${reply}` }] } },
]).map((entry) => JSON.stringify(entry)).join("\n")}\n`);

const web = await startWebApp({ base: BASE });
const args = process.env.OMP_PULSE_STL_GPU === "1"
  ? ["--enable-gpu", "--use-angle=vulkan", "--enable-features=Vulkan", "--ignore-gpu-blocklist"]
  : ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"];
const browser = await launchBrowser({ args });
try {
  const page = await browser.newPage();
  const errors = [];
  let workerModule;
  page.on("workercreated", (worker) => { if (worker.url().includes("stl.worker")) workerModule = worker.url(); });
  page.on("pageerror", (error) => errors.push(String(error)));
  const cdp = await page.createCDPSession();
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
  await page.evaluateOnNewDocument(() => {
    // Count actual surface submissions (not callbacks on a timer) and read the matrices sent to GL.
    window.framesDrawn = [];
    const proto = WebGL2RenderingContext.prototype;
    const draw = proto.drawElements, turn = proto.uniformMatrix3fv, scale = proto.uniform3f, pan = proto.uniform2f;
    let rotation, zoom, offset;
    proto.uniformMatrix3fv = function(loc, transpose, values) { rotation = [...values]; return turn.call(this, loc, transpose, values); };
    proto.uniform3f = function(loc, x, y, z) { zoom = x; return scale.call(this, loc, x, y, z); };
    proto.uniform2f = function(loc, x, y) { offset = [x, y]; return pan.call(this, loc, x, y); };
    proto.drawElements = function(mode, ...rest) {
      if (mode === this.TRIANGLES && this.canvas.closest?.("[data-testid=file-model]")) {
        window.framesDrawn.push({ t: performance.now(), rotation, zoom, offset, triangles: rest[0] / 3 });
      }
      return draw.call(this, mode, ...rest);
    };
    // From transfer to delivery, including worker startup. No instrumentation in production code.
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function(data, ...args) {
      if (data instanceof Blob) {
        const start = performance.now();
        this.addEventListener("message", () => { window.decodeTime = performance.now() - start; }, { once: true });
      }
      return send.call(this, data, ...args);
    };
  });
  const selector = "[data-testid=file-model] canvas";
  const inspection = "[data-testid=model-inspection]";
  const frame = () => page.evaluate(() => window.framesDrawn.at(-1));
  const count = () => page.evaluate(() => window.framesDrawn.length);
  const text = (query) => page.$eval(query, (el) => el.textContent.trim());
  const shot = async (name) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) }); };
  const rested = async () => {
    await atRest(page);
    await page.waitForFunction(() => {
      const before = window.lastDraw;
      window.lastDraw = window.framesDrawn.length;
      window.quietFrames = before === window.lastDraw ? window.quietFrames + 1 : 0;
      return window.quietFrames >= 5;
    }, { polling: "raf", timeout: 5000 });
  };
  const open = async (name, failed = null) => {
    await page.evaluate(() => document.querySelector("[data-testid=made-files-all]")?.click());
    const row = `[data-testid=made-file][aria-label='Open ${name}']`;
    await page.waitForSelector(row, { visible: true });
    if (name === missing) unlinkSync(join(dir, name));
    const before = await count();
    await page.$eval(row, (button) => button.click());
    if (failed) await page.waitForSelector(failed, { visible: true, timeout: 8000 });
    else await page.waitForFunction((n) => window.framesDrawn.length > n, { timeout: 10_000 }, before);
    await rested();
  };
  const close = async () => {
    await page.tap("[aria-label='Close model']");
    await page.waitForSelector("[aria-label='Close model']", { hidden: true, timeout: 4000 });
    await atRest(page);
  };
  const touch = (type, ...points) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y], id) => ({ id, x, y })) });
  const drawAfter = async (n) => page.waitForFunction((count) => window.framesDrawn.length > count, { polling: "raf", timeout: 3000 }, n);
  const fit = async () => {
    await page.keyboard.press("0");
    await rested();
  };
  const pixels = async (picture) => page.evaluate(async (src) => {
    const img = new Image();
    img.src = src;
    await img.decode();
    const height = Math.round(img.height * 390 / img.width);
    const ctx = new OffscreenCanvas(390, height).getContext("2d");
    ctx.drawImage(img, 0, 0, 390, height);
    const { data } = ctx.getImageData(0, 0, 390, height);
    let minX = 390, maxX = -1, top = height, bottom = 0, area = 0, red = 0, leftRed = 390, bottomRed = 0;
    for (let y = 70; y < height - 55; y++) for (let x = 0; x < 390; x++) {
      const i = 4 * (y * 390 + x);
      if (data[i] > 160 && data[i + 1] < 100 && data[i + 2] < 100) {
        red++; leftRed = Math.min(x, leftRed); bottomRed = Math.max(y, bottomRed);
      }
      if (data[i + 1] < 28) continue;
      area++;
      minX = Math.min(x, minX); maxX = Math.max(x, maxX);
      top = Math.min(y, top); bottom = Math.max(y, bottom);
    }
    return { minX, maxX, top, bottom, area, red, leftRed, bottomRed, height };
  }, picture ?? `data:image/png;base64,${await page.screenshot({ encoding: "base64" })}`);
  const throttle = (rate) => cdp.send("Emulation.setCPUThrottlingRate", { rate });
  async function profile() {
    const { triangles } = await frame();
    console.log(`      ${triangles} triangles: worker read + index + creases + pick tree + delivery ${Math.round(await page.evaluate(() => window.decodeTime))} ms`);
    for (const gesture of ["orbit", "pinch"]) {
      const points = (i) => gesture === "orbit" ? [[80 + i * 6, 420 + 40 * Math.sin(i / 8)]] : [[115 - i * 1.5, 390 + i], [235 + i * 1.5, 390 + i]];
      const first = await count();
      await touch("touchStart", ...points(0));
      // A 120 Hz digitiser doesn't wait a round trip through DevTools between samples.
      // Awaiting each dispatch separately caps a 60 Hz Chromium at about 30 draws/s.
      const moves = [];
      for await (const _ of setInterval(1000 / 120)) {
        moves.push(touch("touchMove", ...points((moves.length + 1) / 2)));
        if (moves.length === 72) break;
      }
      await Promise.all(moves);
      await touch("touchEnd");
      const elapsed = await page.evaluate((from) => {
        const times = window.framesDrawn.slice(from).map(({ t }) => t);
        return times.slice(1).map((t, i) => t - times[i]);
      }, first);
      elapsed.sort((a, b) => a - b);
      const percentile = (p) => elapsed[Math.floor((elapsed.length - 1) * p)]?.toFixed(1);
      const dropped = elapsed.reduce((sum, ms) => sum + Math.max(0, Math.round(ms * 60 / 1000) - 1), 0);
      console.log(`      ${gesture} ${triangles}: ${elapsed.length} intervals p50/p95/max ${percentile(0.5)}/${percentile(0.95)}/${percentile(1)} ms; ${dropped} dropped vs 60 Hz`);
      check(`${gesture} submits successive frames`, elapsed.length > 1);
      await fit();
    }
  }

  await openPairedPage(page, `${web.url}#s=${encodeURIComponent(session)}`, TOKEN, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-testid=made-files]", { visible: true });
  await atRest(page);
  await throttle(4);
  await open(small);
  const gpu = await page.$eval(selector, (canvas) => {
    const gl = canvas.getContext("webgl2");
    return gl.getParameter(gl.getExtension("WEBGL_debug_renderer_info").UNMASKED_RENDERER_WEBGL);
  });
  console.log(`      ${gpu}, 390×844 DPR 3 touch, 4× CPU`);
  const reducedMotion = (on) => page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: on ? "reduce" : "no-preference" }]);
  await reducedMotion(true);
  await profile();
  await throttle(1);
  await reducedMotion(false);
  await shot("opening");
  const initial = await frame(), opening = await pixels();
  check("the whole stage belongs to the model", await page.$eval(selector, (canvas) => canvas.clientWidth === innerWidth && canvas.clientHeight === innerHeight && canvas.width <= 2 * innerWidth));
  check("the pulley is fitted, lit, with its real dimensions", opening.minX >= 10 && opening.minX < 27 && opening.maxX >= 364 && opening.maxX < 380 && opening.area > 50_000 && await text("[data-testid=model-size]") === "80 × 80 × 30 mm", JSON.stringify(opening));
  const idle = await count();
  await atRest(page);
  check("no more surface draws at rest", idle === await count());
  // Give the drag a real finger's cadence. A slow DevTools round trip while reading
  // the last matrix must not turn the flick into a stationary hold before release.
  const release = Date.now() / 1000;
  for (let i = 0; i <= 8; i++) {
    await cdp.send("Input.dispatchTouchEvent", {
      type: i ? "touchMove" : "touchStart", touchPoints: [{ id: 0, x: 100 + i * 10, y: 400 }],
      timestamp: release - (9 - i) / 60,
    });
  }
  await drawAfter(idle);
  const moved = await frame();
  check("dragging right carries the front to the right", moved.rotation[3] < initial.rotation[3] - 0.2, `${initial.rotation[3]} to ${moved.rotation[3]}`);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [], timestamp: release });
  const lifted = await count();
  await drawAfter(lifted + 1);
  check("the turn carries on after release", (await frame()).rotation[3] < moved.rotation[3]);
  await touch("touchStart", [50, 190]);
  await atRest(page);
  const stopped = await count();
  await atRest(page);
  check("touch stops the glide", stopped === await count());
  await touch("touchEnd");
  await fit();
  // Pinch around (140,430), then translate that centre by (14,16).
  await touch("touchStart", [100, 430], [180, 430]);
  for (let i = 1; i <= 8; i++) await touch("touchMove", [100 - 4 * i, 430 + 2 * i], [180 + 7.5 * i, 430 + 2 * i]);
  await touch("touchEnd");
  await rested();
  const pinched = await frame();
  const ratio = pinched.zoom / initial.zoom, centre = 195 + pinched.offset[0] * 195, y = 422 - pinched.offset[1] * 422;
  const anchored = centre + (140 - 195 - initial.offset[0] * 195) * ratio;
  check("pinch scales and pans about the fingers", Math.abs(ratio - 2.15) < 0.04 && Math.abs(anchored - 154) < 2 && Math.abs(y + (8 + initial.offset[1] * 422) * ratio - 446) < 2, `scale ${ratio}, anchor ${anchored}`);
  check("zoom fills more real pixels", (await pixels()).area > opening.area * 1.5);
  await page.touchscreen.tap(145, 415);
  await page.touchscreen.tap(145, 415);
  await rested();
  check("double tap returns to fit", Math.abs((await frame()).zoom - initial.zoom) < 1e-5 && Math.abs((await pixels()).minX - opening.minX) < 2);

  const beforeLoss = await count();
  await page.$eval(selector, (canvas) => {
    const ext = canvas.getContext("webgl2").getExtension("WEBGL_lose_context");
    canvas.addEventListener("webglcontextlost", () => requestAnimationFrame(() => ext.restoreContext()), { once: true });
    ext.loseContext();
  });
  await drawAfter(beforeLoss);
  check("GL context restoration redraws the part", Math.abs((await pixels()).area - opening.area) < 1000);

  await reducedMotion(true);
  await close();
  await open(ascii);
  check("ASCII, uppercase extension and a zero-thickness face", await text("[data-testid=model-size]") === "30 × 60 × 0 mm" && (await pixels()).area > 3000);
  await close();
  await open(broken, "[data-testid=file-unreadable]");
  await shot("damaged");
  check("a broken STL offers the original file", /damaged/.test(await text("[data-testid=file-unreadable]")) && /Share|Download/.test(await text("[data-testid=file-unreadable] button")));
  await close();
  await open(missing, "[data-testid=file-raw-error]");
  check("a file removed since the reply says so on stage", /no longer/.test(await text("[data-testid=file-raw-error]")));
  await close();
  for (const name of other) {
    await open(name);
    await shot(name.slice(0, -4));
    check(`${name} draws`, (await pixels()).area > 500, `${await text("[data-testid=model-size]")}, ${(await frame()).triangles} triangles`);
    await close();
  }
  await throttle(4);
  const beforeDense = await count();
  await open(large);
  check("the dense mesh was not simplified", (await frame()).triangles === 300_000);
  // Layout can change twice while a dialog opens; only a change of pose would be motion.
  const settled = await page.evaluate((from) => window.framesDrawn.slice(from).every(({ rotation, zoom }) =>
    Math.abs(rotation[3] - window.framesDrawn.at(-1).rotation[3]) < 1e-6 && Math.abs(zoom - window.framesDrawn.at(-1).zoom) < 1e-6), beforeDense);
  check("reduced motion opens straight at fit", settled);
  await profile();
  await throttle(1);
  for (const view of ["front", "right", "top"]) {
    await page.tap(`[aria-label='Show ${view} view']`);
    await rested();
  }
  const plan = await pixels();
  const scale = (plan.maxX + 1 - plan.minX) / 80;
  const x = Math.round(195 - 38 * scale), row = Math.round(422 + 8 * scale);
  await throttle(4);
  await page.evaluate(() => {
    const target = document.querySelector("[data-testid=file-model]");
    target.addEventListener("click", () => {
      const start = performance.now();
      const observer = new MutationObserver(() => {
        if (!target.querySelector("[data-testid=model-inspection]")) return;
        window.pickMs = performance.now() - start;
        observer.disconnect();
      });
      observer.observe(target, { childList: true });
    }, { once: true, capture: true });
  });
  await page.touchscreen.tap(x, row);
  await page.waitForSelector(inspection, { timeout: 4000 });
  const coords = (await text(inspection)).match(/-?[\d.]+/g).map(Number);
  console.log(`      300000 triangles: click → point ${await page.evaluate(() => window.pickMs.toFixed(1))} ms at 4× CPU`);
  await throttle(1);
  check("known top outer corner is in the STL's axes", Math.abs(coords[0] + 38) < 0.35 && Math.abs(coords[1] + 8) < 0.35 && Math.abs(coords[2] - 30) < 0.01, coords.join(", "));
  await shot("point");
  await page.touchscreen.tap(x + Math.round(45 * scale), row);
  await page.waitForSelector("[data-testid=file-model] line", { timeout: 4000 });
  const distance = parseFloat(await text(inspection));
  check("the second tap measures to the hub", Math.abs(distance - 45) < 0.35, `${distance} mm`);
  await shot("measure");
  await page.tap("[aria-label='Comment on model']");
  await page.waitForSelector("[data-testid=comment-note]", { visible: true, timeout: 4000 });
  await page.keyboard.type("Make this 45 mm");
  await rested();
  await shot("comment");
  const pin = "[data-testid=model-pin]";
  const spot = await page.$eval(pin, (el) => {
    const rect = el.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  });
  check("the measurement becomes pin one", await text(pin) === "1" && Math.abs(spot.x - x) < 2);
  await page.tap("[data-testid=comment-save]");
  await page.waitForSelector("[data-testid=comment-note]", { hidden: true, timeout: 6000 });
  await page.tap("[aria-label='Show iso view']");
  await rested();
  const turned = await page.$eval(pin, (el) => {
    const { x, y, width, height } = el.getBoundingClientRect();
    const canvasHeight = el.closest("[data-testid=file-model]").clientHeight;
    return { x: x + width / 2, y: y + height / 2, canvasHeight };
  });
  const { rotation, offset, zoom } = await frame();
  const axis = (i) => coords[0] * rotation[i] + coords[1] * rotation[i + 3] + (coords[2] - 15) * rotation[i + 6];
  const expectedX = 195 * (1 + offset[0] + zoom * axis(0));
  const expectedY = turned.canvasHeight / 2 * (1 - offset[1]) - 195 * zoom * axis(1);
  check("the saved point follows the part around", spot.y - turned.y > 40 && Math.hypot(turned.x - expectedX, turned.y - expectedY) < 1, `${turned.x.toFixed(1)}, ${turned.y.toFixed(1)}`);
  await page.touchscreen.tap(130, 360);
  await page.waitForSelector("[data-testid=comment-note]", { visible: true, timeout: 4000 });
  await page.keyboard.type("Check clearance");
  await rested();
  await shot("pin");
  await page.tap("[data-testid=comment-send-now]");
  const sent = await until("omp to record the message", () => readSessionEntries(session)?.find((entry) => entry.message?.role === "user" && entry.id !== "u-1")?.message.content);
  const said = sent.filter((part) => part.type === "text").map((part) => part.text).join("");
  const photos = sent.filter((part) => part.type === "image");
  check("omp receives the measurement and both coordinates", said.includes(`on \`out/${large}\`, at the ${distance} mm between x ${coords[0]}, y ${coords[1]}, z ${coords[2]} and x `) && said.includes("Make this 45 mm"), said.split("\n")[0]);
  check("omp receives the second point and a separate picture for the new view", /at the point x [\d.-]+, y [\d.-]+, z [\d.-]+ mm/.test(said) && said.includes("Check clearance") && photos.length === 2, `${photos.length} pictures`);
  if (photos.length) {
    const { data, mimeType } = photos[0];
    const source = data.startsWith("blob:") ? Buffer.from(await (await fetch(`${BASE}/api/blob/${data.split(":").at(-1)}`, { headers: { Authorization: `Bearer ${TOKEN}` } })).arrayBuffer()).toString("base64") : data;
    const marked = await pixels(`data:${mimeType};base64,${source}`);
    check("the attached picture shows the model, marked where the finger was", marked.area > 50_000 && marked.red > 15 && Math.abs(marked.leftRed - spot.x) < 25 && Math.abs(marked.bottomRed - spot.y) < 25, JSON.stringify(marked));
  }
  if (process.env.OMP_PULSE_STL_MAIN_THREAD) {
    // DevTools' page throttle doesn't promise to slow a separate worker. Run the exact
    // deployed module in a blank frame too, to time the work taken off the UI thread.
    await throttle(4);
    const baseline = await page.evaluate(async ({ module, url, token }) => {
      const data = await (await fetch(url, { headers: { Authorization: `Bearer ${token}` } })).blob();
      const frame = document.createElement("iframe");
      frame.hidden = true;
      document.body.append(frame);
      const win = frame.contentWindow;
      const script = win.document.createElement("script");
      const loaded = Promise.withResolvers();
      script.type = "module";
      script.src = module;
      script.onload = loaded.resolve;
      script.onerror = loaded.reject;
      win.document.head.append(script);
      await loaded.promise;
      let triangles;
      win.postMessage = ({ model }) => { triangles = model.indices.length / 3; };
      const start = performance.now();
      await win.onmessage({ data });
      const ms = performance.now() - start;
      frame.remove();
      return { triangles, ms };
    }, { module: workerModule, url: `/api/raw?${new URLSearchParams({ session, path: `out/${large}` })}`, token: TOKEN });
    check("same module on throttled UI thread", baseline.triangles === 300_000, `${baseline.triangles} triangles, ${Math.round(baseline.ms)} ms at 4× CPU`);
  }
  check("no page errors", !errors.length, errors.join("; "));
} finally {
  await browser.close();
  web.stop();
}
process.exitCode = failures;
