#!/usr/bin/env node
// Holding a key must not outrun the composer.
//
// Reported: holding BACKSPACE sometimes stopped updating the text box. The
// cause was the multiline-detect effect depending on [text], so every single
// keystroke tore down and rebuilt a ResizeObserver, re-added an input
// listener, and re-ran a measurement that forces TWO synchronous layouts —
// getComputedStyle is a style recalc and scrollHeight is a reflow. The
// observer and the listener both called back into setIsMultiline, whose
// render changed text, which re-ran the effect. Android key repeat is roughly
// 30/s, and that loop starved the main thread.
//
// This asserts the thing the user actually experiences: every keypress lands.
// It runs under a 4x CPU throttle, because on an unthrottled desktop the loop
// is fast enough to hide the bug completely.
//
// Runs under e2e/with-test-daemon.sh. Exit code = number of failures.

import { mkdirSync, readdirSync, readFileSync, writeFileSync, utimesSync } from "fs";
import { launchBrowser, startWebApp } from "../lib/env.mjs";

import { openPairedPage } from "../lib/browser-pairing.mjs";
import { showSessionsList } from "../lib/chat-nav.mjs";
import { atRest, until } from "../lib/wait.mjs";

const BASE = process.env.OMP_PULSE_TEST_BASE;
const TOKEN = process.env.OMP_PULSE_TEST_TOKEN;
const SESSIONS = process.env.OMP_PULSE_TEST_SESSIONS;
if (!BASE || !TOKEN || !SESSIONS) {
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

const CWD = "/tmp/verify-composer-input";
mkdirSync(CWD, { recursive: true });
const dir = `${SESSIONS}/-tmp-verify-composer-input`;
mkdirSync(dir, { recursive: true });
const file = `${dir}/2026-08-20T12-55-00-000Z_019ff400-0000-7000-0000-0000000000f1.jsonl`;
writeFileSync(
  file,
  [
    { type: "session", id: "019ff400-0000-7000-0000-0000000000f1", cwd: CWD, title: "Composer input fixture" },
    { type: "message", message: { role: "user", content: [{ type: "text", text: "hello" }] } },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n") + "\n",
);
const when = new Date(Date.now() - 2 * 60 * 1000);
utimesSync(file, when, when);

const webApp = await startWebApp({ base: BASE });

try {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  // The first key starts omp, which takes a core for seconds. Have it up before.
  await Promise.all([
    fetch(`${BASE}/api/rpc`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ sessionPath: file, command: "get_state" }) }),
    openPairedPage(page, webApp.url, TOKEN, { waitUntil: "domcontentloaded" }).then(() => showSessionsList(page)),
  ]);
  const chat = await page.waitForFunction(() =>
    Array.from(document.querySelectorAll("[data-testid='session-row']")).find((r) => r.textContent.includes("Composer input")), { timeout: 20_000 });
  await chat.evaluate((row) => row.click());
  await page.waitForSelector("[data-testid='chat-message']");
  await atRest(page);

  const ta = 'textarea[name="message"]';
  // The frame a key waits for is also late when other programs have the
  // processors: 69.6 ms beside five other suites, 15 ms alone, with the same
  // client. That only ever adds, and the kernel says how long Chromium was
  // kept waiting for one. So a key that is late by no more than that says
  // nothing, and the key is held again until enough of them say something.
  // Elsewhere than on Linux nothing is known of it, and every key counts.
  const cdp = await page.createCDPSession();
  await cdp.send("Performance.enable");
  const { processInfo } = await (await browser.target().createCDPSession()).send("SystemInfo.getProcessInfo");
  const waits = new Map();
  const keptWaiting = () => {
    for (const { id } of processInfo) {
      try {
        for (const thread of readdirSync(`/proc/${id}/task`)) waits.set(thread, Number(readFileSync(`/proc/${id}/task/${thread}/schedstat`, "utf8").split(" ")[1]) / 1e6);
      } catch { /* a thread that ended, or no /proc */ }
    }
    let ms = 0;
    for (const wait of waits.values()) ms += wait;
    return ms;
  };
  const N = 45;
  const LIMIT_MS = 50;
  const p95 = (samples) => samples.sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1];

  // Seed through the native setter so React's onChange sees it, exactly as
  // typing would, without spending 70 keypresses to get there.
  const START = "the quick brown fox jumps over the lazy dog again and again and again";
  const length = () => page.evaluate((sel) => document.querySelector(sel).value.length, ta);
  const seed = async () => {
    await page.focus(ta);
    await page.evaluate(
      (sel, s) => {
        const t = document.querySelector(sel);
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
        setter.call(t, s);
        t.dispatchEvent(new Event("input", { bubbles: true }));
        window.keyFrames = [];
      },
      ta,
      START,
    );
    await atRest(page);
    return length();
  };
  const before = await seed();
  check("the composer accepted the seed text", before === START.length, `${before} of ${START.length}`);

  // Measure from the event timestamp (including time queued behind JS) to
  // the next rendering opportunity, not the round trip through Puppeteer.
  await page.evaluate(sel => {
    document.querySelector(sel).addEventListener("keydown", event => {
      if (event.key !== "Backspace") return;
      const at = event.timeStamp;
      requestAnimationFrame(() => window.keyFrames.push(performance.now() - at));
    }, true);
  }, ta);
  // A phone-class main thread. Unthrottled, the old code kept up and the
  // regression this guards is invisible.
  const PHONE = 4;
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: PHONE });
  // Every key has to land, whether its time counts or not.
  const dropped = [];
  const frames = [];
  for (const end = performance.now() + 25_000; frames.length < N && performance.now() < end;) {
    await seed();
    const t0 = Date.now();
    const waited = [keptWaiting()];
    // ~30/s, which is Android's key-repeat rate.
    for (let i = 0; i < N; i++) {
      await page.keyboard.press("Backspace", { delay: 12 });
      waited.push(keptWaiting());
    }
    const elapsed = Date.now() - t0;
    await until("the keys to land", async () => await length() <= before - N && await page.evaluate((n) => window.keyFrames.length >= n, N), { timeout: 5000 }).catch(() => undefined);
    await atRest(page);
    waited.push(keptWaiting());
    const deleted = before - await length();
    const all = await page.evaluate(() => window.keyFrames);
    if (deleted !== N || all.length !== N) dropped.push(`deleted ${deleted} of ${N} in ${elapsed}ms (dropped ${N - deleted}), ${all.length} frames`);
    // The frame of a key can come while the next one is down.
    frames.push(...all.filter((ms, i) => ms < LIMIT_MS || ms - (waited[i + 2] - waited[i]) >= LIMIT_MS));
  }
  check("every backspace in a held repeat lands", dropped.length === 0, dropped.join("; "));
  check("key to next frame stays under 50ms at p95", frames.length >= N && p95(frames) < LIMIT_MS,
    `${frames.length}/${N} samples, ${p95(frames)?.toFixed(1)}ms`);

  // The visible box and React's state must agree afterwards. A drift here is
  // how the old loop presented: the DOM stopped moving while state ran ahead.
  const settled = await page.evaluate((sel) => {
    const t = document.querySelector(sel);
    return { dom: t.value, len: t.value.length };
  }, ta);
  check(
    "the box shows exactly what survived",
    settled.dom === START.slice(0, START.length - N),
    JSON.stringify(settled).slice(0, 120),
  );

  // The same limit on what a key costs the page itself: the processor time of
  // its main thread, in which waiting for a processor does not count. Nothing
  // is excused here. Sharing a core still costs a little, so the best of a few
  // holds is the page's own; work that a key really causes is in all of them.
  // Unthrottled, as the throttle spends processor time of its own.
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  const threadTime = async () => (await cdp.send("Performance.getMetrics")).metrics.find(({ name }) => name === "ThreadTime").value * 1000;
  let work = Infinity;
  for (let hold = 0; hold < 5 && work >= LIMIT_MS; hold++) {
    await seed();
    const spent = [];
    for (let i = 0; i < N; i++) {
      const from = await threadTime();
      await page.keyboard.press("Backspace");
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve))));
      spent.push((await threadTime() - from) * PHONE);
    }
    work = Math.min(work, p95(spent));
  }
  check("a key costs the page's main thread under 50ms at p95 on that phone", work < LIMIT_MS, `${work.toFixed(1)}ms`);

  await browser.close();
} finally {
  webApp.stop();
}

console.log(failures === 0 ? "\nall checks passed" : `\n${failures} failed`);
process.exit(failures);
