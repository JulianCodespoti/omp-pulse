// Plays a schedule in a page with a real finger: touch points sent through the
// browser's input pipeline, so the compositor scrolls, flings and hands over
// exactly as it does on a phone. Nothing here assigns scrollTop.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, headlessShell, loadPuppeteer } from "../env.mjs";
import { PHONES } from "./schedule.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** How often a phone's digitiser reports, near enough. */
const TOUCH_MS = 8;

/**
 * The replay page on one of the PHONES. Each is a browser of its own, because only a browser that was started at a scale scrolls
 * by that phone's own pixels: 1,000.38 px, never 1,000. Set for a page (`deviceScaleFactor`), a scale draws finer text over
 * positions that stay whole, and 8,500 schedules ran without one position a phone can have.
 */
export async function openPhone(url, { scale, hz, slower } = PHONES[0]) {
  const puppeteer = await loadPuppeteer();
  const shell = hz > 60 ? headlessShell() : null;
  const profile = mkdtempSync(join(tmpdir(), "omp-scroll-"));
  const browser = await puppeteer.launch({
    headless: shell ? "shell" : true,
    pipe: true,
    executablePath: shell ?? chromium(),
    args: [
      "--no-sandbox", "--disable-dev-shm-usage", `--force-device-scale-factor=${scale}`, `--user-data-dir=${profile}`,
      ...(shell ? ["--enable-begin-frame-control", "--run-all-compositor-stages-before-draw"] : []),
    ],
  });
  // The app the reader switches to: a tab in the same window, so that bringing it forward hides the chat.
  const cover = shell ? null : await browser.newPage();
  const page = shell ? await drawnOnDemand(browser) : await browser.newPage();
  const cdp = await page.createCDPSession();
  const screen = shell ? drawAt(cdp, hz) : null;
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  const phone = { width: 390, height: 844, deviceScaleFactor: scale, isMobile: true, hasTouch: true };
  await page.setViewport(phone);
  await page.goto(url);
  await page.waitForFunction(() => Boolean(window.replay));
  if (slower > 1) await page.emulateCPUThrottling(slower);
  return {
    page, cover, screen, cdp, errors, phone, calm: false, sideways: false, finger: false, hand: Promise.resolve(),
    async close() {
      await screen?.off();
      await browser.close();
      rmSync(profile, { recursive: true, force: true });
    },
  };
}

/** A page of the headless shell that is drawn when `drawAt` says so, and not before. */
async function drawnOnDemand(browser) {
  const root = await browser.target().createCDPSession();
  const { targetId } = await root.send("Target.createTarget", { url: "about:blank", enableBeginFrameControl: true });
  for (;;) {
    for (const target of browser.targets()) {
      if (target.type() !== "page") continue;
      const session = await target.createCDPSession();
      const { targetInfo } = await session.send("Target.getTargetInfo");
      await session.detach();
      if (targetInfo.targetId === targetId) return target.page();
    }
    await sleep(10);
  }
}

/** The screen of a page that is `drawnOnDemand`: a frame `hz` times a second. One that takes longer misses its next turn. */
function drawAt(cdp, hz) {
  const interval = 1000 / hz;
  let on = true;
  let shown = true;
  const drawing = (async () => {
    for (let next = performance.now(); on; next += interval * Math.max(1, Math.ceil((performance.now() - next) / interval))) {
      const wait = next - performance.now();
      if (wait > 0) await sleep(wait);
      if (shown && on) await cdp.send("HeadlessExperimental.beginFrame", { interval });
    }
  })().catch(() => { /* the page is gone */ });
  return {
    show(now) { shown = now; },
    off() { on = false; return drawing; },
  };
}

/** One reader, one thumb: a gesture begins when the last one is over. */
function byHand(tab, act) {
  return (tab.hand = tab.hand.then(act, act));
}

const point = (id, x, y) => ({ x, y, id, radiusX: 8, radiusY: 8, force: 1 });

/** Down until the screen it is on goes away. */
function touch(tab, type, x, y) {
  if (type === "touchStart") tab.finger = true;
  else if (!tab.finger) return Promise.resolve();
  else if (type !== "touchMove") tab.finger = false;
  const points = type === "touchEnd" || type === "touchCancel" ? [] : [...(tab.thumb ? [tab.thumb] : []), point(1, x, y)];
  // Not awaited by a moving finger: a real one does not wait for a busy page either.
  return tab.cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points }).catch(() => {});
}

/**
 * With another finger lying beside the transcript. DevTools can only lift all of them, but the page hears of one at a time: the
 * finger on the text first, with the thumb still down.
 */
async function withThumb(tab, act) {
  const spot = await tab.page.evaluate(() => window.replay.beside());
  tab.thumb = point(2, spot.x, spot.y);
  await tab.cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [tab.thumb] }).catch(() => {});
  await act();
  tab.thumb = null;
}

/** Moves a finger that is already down from `y` by `dy` over `ms`. */
async function move(tab, x, y, dy, ms) {
  const steps = Math.max(2, Math.round(ms / TOUCH_MS));
  const start = performance.now();
  for (let i = 1; i <= steps; i++) {
    const wait = start + (i * ms) / steps - performance.now();
    if (wait > 0) await sleep(wait);
    void touch(tab, "touchMove", x, y + (dy * i) / steps);
  }
  return y + dy;
}

async function tap(tab, x, y) {
  void touch(tab, "touchStart", x, y);
  await sleep(40);
  await touch(tab, "touchEnd");
}

async function gesture(tab, { thumb, ...g }) {
  if (thumb) return withThumb(tab, () => gesture(tab, g));
  const x = 190;
  if (g.do === "tapFold" || g.do === "latest") {
    const find = () => tab.page.evaluate(([what, beside]) => window.replay.find(what, beside), [g.do === "latest" ? "latest" : g.which, g.beside ?? 0]);
    let spot = await find();
    // How far up that one line is depends on the fonts of the machine.
    for (let i = 0; i < 12 && !spot && g.which === "steps"; i++) {
      await gesture(tab, { do: "drag", y: 260, dy: 240, ms: 200, rest: 160 });
      spot = await find();
    }
    if (spot) await tap(tab, spot.x, spot.y);
    return;
  }
  // Turned, or with a keyboard up, there is less transcript to put a finger on.
  const y = Math.min(g.y ?? 300, await tab.page.evaluate(() => window.replay.reach()));
  // The margin: anywhere else is a fold or the Down button.
  if (g.do === "tap") return tap(tab, 4, y);
  void touch(tab, "touchStart", x, y);
  if (g.do === "rest") {
    await sleep(g.ms);
  } else {
    await sleep(TOUCH_MS);
    const at = await move(tab, x, y, g.dy, g.ms);
    if (g.back) await move(tab, x, at, -g.back, g.ms);
    // A finger that has stopped before it lifts leaves no momentum behind.
    if (g.rest) await sleep(g.rest);
  }
  await touch(tab, "touchEnd");
}

/** Turns the phone, or turns it back. */
async function rotate(tab) {
  tab.sideways = !tab.sideways;
  const { width, height, deviceScaleFactor } = tab.phone;
  await tab.cdp.send("Emulation.setDeviceMetricsOverride", {
    width: tab.sideways ? height : width, height: tab.sideways ? width : height, deviceScaleFactor, mobile: true,
    screenOrientation: tab.sideways ? { type: "landscapePrimary", angle: 90 } : { type: "portraitPrimary", angle: 0 },
  });
}

/** Another app in front, then this one again. Hidden pages paint no frames but still receive what the computer sends. */
async function background(tab, ms) {
  // What a phone does with a finger that is on the glass when its app goes away.
  await touch(tab, "touchCancel");
  // The shell has no windows to put one behind another. What is left is what the page notices: it is told, and not drawn.
  const hide = (hidden) => tab.page.evaluate((h) => window.replay.hide(h), hidden);
  await (tab.cover ? tab.cover.bringToFront() : hide(true));
  tab.screen?.show(false);
  await sleep(ms);
  tab.screen?.show(true);
  await (tab.cover ? tab.page.bringToFront() : hide(false));
}

/** Sending, or going to a search hit: a tap beside the transcript, which also stops a view that is still coasting. */
const ask = (tab, action) => byHand(tab, async () => {
  const spot = await tab.page.evaluate(() => window.replay.beside());
  await tap(tab, spot.x, spot.y);
  await tab.page.evaluate((a) => window.replay.perform(a), action);
});

const mark = (tab, text) => tab.page.evaluate((t) => window.replay.mark(t), text);

/** What does not happen inside the page. */
const OUTSIDE = {
  rotate: async (tab) => { await mark(tab, "the phone is turned"); await rotate(tab); },
  background: async (tab, { ms }) => { await mark(tab, `another app for ${ms} ms`); await background(tab, ms); },
  send: ask,
  goto: ask,
};

/** @returns the frames that were painted, as page.jsx's `sample` records them */
export async function play(tab, schedule, { settle = 700 } = {}) {
  const { page } = tab;
  await page.bringToFront();
  if (tab.sideways) await rotate(tab);
  if (tab.calm !== Boolean(schedule.open.calm)) {
    tab.calm = Boolean(schedule.open.calm);
    await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: tab.calm ? "reduce" : "no-preference" }]);
  }
  await page.evaluate((open) => window.replay.open(open), schedule.open);
  const inside = schedule.app.filter((a) => !(a.do in OUTSIDE));
  const outside = schedule.app.filter((a) => a.do in OUTSIDE);
  await page.evaluate((actions) => window.replay.go(actions), inside);
  const start = performance.now();
  const until = async (at) => { const wait = start + at - performance.now(); if (wait > 0) await sleep(wait); };
  await Promise.all([
    (async () => {
      for (const g of schedule.finger) {
        await until(g.at);
        await byHand(tab, async () => {
          await mark(tab, `finger: ${g.do}${g.dy ? ` ${g.dy > 0 ? "down" : "up"} ${Math.abs(g.dy)} px in ${g.ms} ms` : ""}`);
          await gesture(tab, g);
        });
      }
    })(),
    (async () => {
      for (const a of outside) {
        await until(a.at);
        await OUTSIDE[a.do](tab, a);
      }
    })(),
  ]);
  const end = Math.max(0, ...schedule.finger.map((g) => g.at + (g.ms ?? 0)), ...schedule.app.map((a) => a.at));
  await until(end);
  await sleep(settle);
  return page.evaluate(() => window.replay.finish());
}
