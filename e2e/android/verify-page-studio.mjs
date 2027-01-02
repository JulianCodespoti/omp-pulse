#!/usr/bin/env node
// Reviewing a page that runs, in the installed app: a real dev server in its
// WebView, a real finger, the phone's own keyboard, and the screen photographed
// by Android.
//
// Only here can these be seen. A desktop browser has no keyboard that takes half
// of the screen, and lets no page have the pixels of another: there the previewed
// page draws itself (e2e/browser/verify-page-comments.mjs).
//
//   e2e/with-test-daemon.sh --scripted-model e2e/with-emulator.sh node e2e/android/verify-page-studio.mjs
//
// OMP_PULSE_SHOTS=<dir> also saves the screen at each step. Exit code = number of failures.

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stripTypeScriptTypes } from "node:module";
import { adb, first, hangUp, pageOf, pair, screenshot, targets } from "../lib/computer-pages.mjs";
import { startDevApp } from "../lib/dev-app.mjs";
import { pulley } from "../lib/pulley.mjs";
import { currentFormat, readSessionEntries } from "../lib/session-file.mjs";
import { until } from "../lib/wait.mjs";

const { OMP_PULSE_SHOTS: SHOTS } = process.env;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(ok ? `ok    ${name}` : `FAIL  ${name}${detail ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
  if (!ok) failures++;
};
const byId = (id) => `document.querySelector("[data-testid='${id}']")`;

const shop = await startDevApp(join(mkdtempSync(`${first.scratch}/page-studio-`), "shop"));
mkdirSync(join(shop.cwd, "out"));
writeFileSync(join(shop.cwd, "out/pulley.stl"), pulley(300, 2));
const id = "019ff400-0000-7000-0000-0000000007e4";
const session = `${first.sessions}/-tmp-verify-page-studio/2026-08-22T02-00-00-000Z_${id}.jsonl`;
mkdirSync(join(session, ".."), { recursive: true });
const at = new Date(Date.now() - 60_000).toISOString();
writeFileSync(session, `${currentFormat([
  { type: "session", id, cwd: shop.cwd, title: "Page studio fixture", timestamp: at },
  { id: "u-1", type: "message", timestamp: at, message: { id: "mu-1", role: "user", content: [{ type: "text", text: "Start the shop." }] } },
  { id: "a-1", type: "message", timestamp: at, message: { id: "ma-1", role: "assistant", stopReason: "stop", content: [{ type: "text", text: "The shop is running, and the pulley for its grinder is in `out/pulley.stl`." }] } },
]).map((entry) => JSON.stringify(entry)).join("\n")}\n`);

/** The app's page, and the page that it shows, which has a realm of its own. */
let socket, calls = 0, view;
const waiting = new Map();
async function connect() {
  const target = (await targets()).find((one) => one.url?.startsWith(first.url));
  view = JSON.parse(target.description);
  socket = new WebSocket(target.webSocketDebuggerUrl);
  const { promise, resolve, reject } = Promise.withResolvers();
  socket.onopen = resolve;
  socket.onerror = reject;
  socket.onmessage = ({ data }) => { const { id: call, result, error } = JSON.parse(data); waiting.get(call)?.(error ? { error } : result); waiting.delete(call); };
  await promise;
}
function cdp(method, params = {}) {
  const { promise, resolve } = Promise.withResolvers();
  waiting.set(++calls, resolve);
  socket.send(JSON.stringify({ id: calls, method, params }));
  return promise;
}
async function evaluate(expression, contextId) {
  const { result, exceptionDetails } = await cdp("Runtime.evaluate", { expression, contextId, awaitPromise: true, returnByValue: true });
  if (exceptionDetails) throw new Error(`${expression}: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
  return result?.value;
}
async function inPreview(expression) {
  const { frameTree } = await cdp("Page.getFrameTree");
  const shown = frameTree.childFrames?.at(-1);
  const { executionContextId } = await cdp("Page.createIsolatedWorld", { frameId: shown?.frame.id });
  return evaluate(expression, executionContextId);
}
const seen = (testid, timeout = 15_000) => until(testid, () => evaluate(`!!${byId(testid)}?.getBoundingClientRect().height`), { timeout });
const gone = (testid) => until(`no ${testid}`, () => evaluate(`!${byId(testid)}`));
const atRest = () => until("the screen at rest", () => evaluate(`document.documentElement.dataset.nav === undefined
  && !document.getAnimations().some((one) => one.playState === "running" && Number.isFinite(one.effect?.getComputedTiming().endTime))`));

/** CSS pixels of the app's page, as pixels of the phone's screen. */
const onScreen = async (x, y) => {
  const ratio = await evaluate("devicePixelRatio");
  return [view.screenX + x * ratio, view.screenY + y * ratio].map((value) => String(Math.round(value)));
};
const touch = async (x, y) => adb("shell", "input", "tap", ...await onScreen(x, y));
const middle = `(element) => { const { left, top, width, height } = element.getBoundingClientRect(); return { left, top, width, height, x: left + width / 2, y: top + height / 2 }; }`;
async function tap(testid) {
  await seen(testid);
  await atRest();
  const { x, y } = await evaluate(`(${middle})(${byId(testid)})`);
  await touch(x, y);
}
/** Where an element of the previewed page is, in the app's page. */
async function inside(selector) {
  const room = await evaluate(`(${middle})(${byId("preview-iframe")})`);
  const box = await inPreview(`(${middle})(document.querySelector(${JSON.stringify(selector)}))`);
  return { ...box, left: room.left + box.left, top: room.top + box.top, x: room.left + box.x, y: room.top + box.y };
}
async function painted() {
  await atRest();
  // The first callback still runs before paint. The next sees the frame it produced.
  await evaluate(`(() => {
    const { promise, resolve } = Promise.withResolvers();
    requestAnimationFrame(() => requestAnimationFrame(resolve));
    return promise;
  })()`);
}
async function shot(name) {
  if (!SHOTS) return;
  await painted();
  screenshot(join(SHOTS, `android-${name}.png`));
}
/** How much of a picture is of a colour that only the button has, before and after. */
const colours = (source) => evaluate(`(async () => {
  const bitmap = await createImageBitmap(await (await fetch(${JSON.stringify(source)})).blob());
  const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d");
  context.drawImage(bitmap, 0, 0);
  const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
  let amber = 0, lime = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i] > 235 && data[i + 1] > 180 && data[i + 1] < 225 && data[i + 2] < 90) amber++;
    if (data[i] > 90 && data[i] < 160 && data[i + 1] > 180 && data[i + 2] < 60) lime++;
  }
  return { width: bitmap.width, height: bitmap.height, amber: amber / (data.length / 4), lime: lime / (data.length / 4) };
})()`);
const keyboard = async (up) => until(`the keyboard ${up ? "up" : "down"}`, () => adb("shell", "dumpsys", "input_method").includes(`mInputShown=${up}`));
const messages = (role) => readSessionEntries(session).filter((entry) => entry.message?.role === role);

try {
  adb("shell", "am", "start", "-n", "com.omppulse.app/.MainActivity");
  await pageOf(first.url);
  await pair(first);
  await connect();
  // Said again until it is there: an app that has just started is still choosing what to show.
  await until("the chat", () => evaluate(`(() => {
    if (document.body.innerText.includes("The shop is running")) return true;
    location.hash = ${JSON.stringify(`#s=${encodeURIComponent(session)}`)};
  })()`), { every: 500 });

  // ── the page ──────────────────────────────────────────────────────────────
  await seen("preview-chip");
  await atRest();
  const opened = evaluate(`new Promise((done) => addEventListener("pointerdown", () => {
    const from = performance.now();
    const look = () => document.querySelector("[data-testid='live-page'][data-painted]") ? done(Math.round(performance.now() - from)) : requestAnimationFrame(look);
    look();
  }, { once: true, capture: true }))`);
  await tap("preview-chip");
  console.log(`      tap to page, in the app: ${await opened} ms`);
  await until("the page", () => inPreview(`!!document.querySelector("[data-testid='add-bag']")`));
  check("the dev server's page runs in the app, on an origin of its own", await inPreview("location.hostname === 'localhost'") && await inPreview("origin") !== await evaluate("origin"));
  check("nothing of the phone's is in the page's reach", await inPreview("[typeof OmpNative, typeof OmpLocal, typeof OmpShellBridge, typeof androidBridge].every((kind) => kind === 'undefined')"));
  const button = await inside("[data-testid='add-bag']");
  await touch(button.x, button.y);
  check("a finger presses its button", await until("the basket", () => inPreview(`document.querySelector("[data-testid='bags']").textContent === "1 in basket"`)).catch(() => false));
  await shot("page");

  // ── a comment, with the phone's keyboard ──────────────────────────────────
  const room = await evaluate("innerHeight");
  await tap("page-comment");
  await until("the page to take comments", () => evaluate(`${byId("comment-hint")}?.textContent === "Tap what should change"`));
  await atRest();
  await touch(button.x, button.y);
  await seen("comment-note");
  await keyboard(true);
  let stood;
  check("the words stand above the keyboard, and what they are about above them", await until("the page to make room", async () => {
    const [lifted, words, height] = [await inside("[data-testid='add-bag']"), await evaluate(`(${middle})(${byId("comment-panel")})`), await evaluate("visualViewport.height")];
    stood = { lifted, words, height };
    return height < room - 100 && lifted.top >= 0 && lifted.top + lifted.height <= words.top && words.top + words.height <= height + 1;
  }, { timeout: 5_000 }).catch(() => false), stood);
  check("the tap did not press the button", await inPreview(`document.querySelector("[data-testid='bags']").textContent === "1 in basket"`));
  adb("shell", "input", "text", "Make%sthis%sgreen");
  await until("the words", () => evaluate(`${byId("comment-note")}.value === "Make this green"`));
  await shot("comment");
  await tap("comment-save");
  await gone("comment-editor");
  await keyboard(false);
  await shot("pin");

  // ── an area, under a held finger ──────────────────────────────────────────
  const card = await inside("main li:nth-child(3)");
  adb("shell", "input", "draganddrop", ...await onScreen(card.left + 8, card.top + 8), ...await onScreen(card.left + card.width + 60, card.top + card.height - 8), "900");
  await seen("comment-note");
  await keyboard(true);
  check("a held finger draws an area", await evaluate(`${byId("comment-element")}.textContent`).then((said) => said.startsWith("list")));
  adb("shell", "input", "text", "Same%swidth");
  await until("the words", () => evaluate(`${byId("comment-note")}.value === "Same width"`));
  await shot("area");

  // ── what reaches omp ──────────────────────────────────────────────────────
  await tap("comment-send-now");
  const sent = await until("the message in omp's session file", () => messages("user")[1], { timeout: 30_000 });
  const said = sent.message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
  check("omp is told both, with the element and its line", said.includes('`[data-testid="add-bag"]`, component Hero, `src/Hero.tsx:') && /at an area of \d+ × \d+ px/.test(said), said);
  const pictures = await Promise.all(sent.message.content.filter((part) => part.type === "image").map(async ({ mimeType, data }) => {
    const bytes = data.startsWith("blob:")
      ? Buffer.from(await (await fetch(`${first.base}/api/blob/${data.split(":").at(-1)}`, { headers: { Authorization: `Bearer ${first.token}` } })).arrayBuffer())
      : Buffer.from(data, "base64");
    return { mimeType, bytes };
  }));
  if (SHOTS) pictures.forEach(({ mimeType, bytes }, i) => writeFileSync(join(SHOTS, `android-sent-${i + 1}.${mimeType.split("/")[1]}`), bytes));
  const ratio = await evaluate("devicePixelRatio");
  const look = await colours(`data:${pictures[0].mimeType};base64,${pictures[0].bytes.toString("base64")}`);
  check("the picture is the phone's own, sharp, and of the button", pictures.length === 2 && look.amber > 0.02 && look.width >= Math.min(300 * ratio, 768), { ...look, pictures: pictures.length });

  // ── before and after ──────────────────────────────────────────────────────
  await until("omp to finish", () => messages("assistant").length > 1, { timeout: 30_000 });
  shop.edit("src/Hero.tsx", "bg-amber-300 px-5", "bg-lime-500 px-5");
  await until("the change in the page", () => inPreview(`document.querySelector("[data-testid='add-bag']").className.includes("bg-lime-500")`));
  await tap("preview-compare");
  await until("both pictures", () => evaluate(`[...document.querySelectorAll("[data-testid='compare-stage'] img")].filter((img) => img.naturalWidth).length === 2`));
  await shot("compare");
  const [after, before] = await Promise.all((await evaluate(`[...document.querySelectorAll("[data-testid='compare-stage'] img")].map((img) => img.src)`)).map(colours));
  check("the phone's own pictures show the old button and the new one", before.amber > 0.004 && before.lime < 0.0004 && after.lime > 0.004 && after.amber < 0.0004, { before, after });
  adb("shell", "input", "keyevent", "KEYCODE_BACK");
  await gone("compare-stage");
  check("Back leaves the comparison, and the page is still there", await evaluate(`!!document.querySelector("[data-testid='live-page'][data-painted]")`));
  adb("shell", "input", "keyevent", "KEYCODE_BACK");
  await gone("live-page");
  check("and again leaves the page for the chat", await evaluate(`!!${byId("preview-chip")}`));

  // ── a 3D print ────────────────────────────────────────────────────────────
  await evaluate(`${byId("made-file")}.scrollIntoView({ block: "center" })`);
  await tap("made-file");
  await until("the model's size", () => evaluate(`${byId("model-size")}?.textContent.trim() === "80 × 80 × 30 mm"`));
  await shot("model");
  const stage = await evaluate(`(${middle})(${byId("file-model")})`);
  const source = stripTypeScriptTypes(readFileSync(new URL("../../web/src/platform/native-shell.ts", import.meta.url), "utf8"));
  const module = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
  const photo = async () => {
    await painted();
    return evaluate(`(async () => {
      const { captureScreen } = await import('${module}');
      const picture = await captureScreen({
        left: ${stage.left}, top: ${stage.top + 80}, width: ${stage.width}, height: ${stage.height - 160}
      });
      if (!picture) return null;
      const hash = await crypto.subtle.digest("SHA-256", await picture.arrayBuffer());
      return new Uint8Array(hash).join();
    })()`);
  };
  const still = await photo();
  adb("shell", "input", "swipe", ...await onScreen(stage.x - 90, stage.y), ...await onScreen(stage.x + 90, stage.y + 60), "400");
  const turned = await photo();
  check("a 3D print opens in the app and turns under a finger", !!still && !!turned && turned !== still);
  await shot("model-turned");
  adb("shell", "input", "keyevent", "KEYCODE_BACK");
  await gone("file-model");
} catch (error) {
  failures++;
  console.log(`FAIL  ${error.stack}`);
  if (SHOTS) screenshot(join(SHOTS, "android-failed.png"));
} finally {
  socket?.close();
  hangUp();
  await shop.stop();
}
console.log(failures ? `${failures} failed` : "all passed");
process.exit(Math.min(failures, 100));
