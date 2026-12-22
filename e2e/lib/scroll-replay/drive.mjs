// Plays a schedule in a page with a real finger: touch points sent through the
// browser's input pipeline, so the compositor scrolls, flings and hands over
// exactly as it does on a phone. Nothing here assigns scrollTop.

const PHONE = { width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** How often a phone's digitiser reports, near enough. */
const TOUCH_MS = 8;

/**
 * @param scale device pixels per CSS pixel; a fraction, as on many phones, puts text between whole pixels
 * @param slower how many times slower than this computer the page runs: frames are dropped, as on a busy phone
 */
export async function openReplayPage(browser, url, { scale = 1, slower = 1 } = {}) {
  // Its own window: a tab behind another renders no frames.
  const context = await browser.createBrowserContext();
  // The app the reader switches to: a tab in the same window, so that bringing it forward hides the chat.
  const cover = await context.newPage();
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  const phone = { ...PHONE, deviceScaleFactor: scale };
  await page.setViewport(phone);
  await page.goto(url);
  await page.waitForFunction(() => Boolean(window.replay));
  if (slower > 1) await page.emulateCPUThrottling(slower);
  const cdp = await page.createCDPSession();
  return { context, page, cover, cdp, errors, phone, sideways: false, finger: false, hand: Promise.resolve() };
}

/** One reader, one thumb: a gesture begins when the last one is over. */
function byHand(tab, act) {
  return (tab.hand = tab.hand.then(act, act));
}

/** Down until the screen it is on goes away. */
function touch(tab, type, x, y) {
  if (type === "touchStart") tab.finger = true;
  else if (!tab.finger) return Promise.resolve();
  else if (type !== "touchMove") tab.finger = false;
  // Not awaited by a moving finger: a real one does not wait for a busy page either.
  return tab.cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" || type === "touchCancel" ? [] : [{ x, y, id: 1, radiusX: 8, radiusY: 8, force: 1 }] }).catch(() => {});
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

async function gesture(tab, g) {
  const x = 190;
  if (g.do === "tapFold" || g.do === "latest") {
    const spot = await tab.page.evaluate((what) => window.replay.find(what), g.do === "latest" ? "latest" : g.which);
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
  await tab.cover.bringToFront();
  await sleep(ms);
  await tab.page.bringToFront();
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
