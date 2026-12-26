#!/usr/bin/env node
// When the computer goes away, the drawer must say so instead of loading
// forever, keep the chats it already had, and recover by itself when the link
// returns. The network is cut at the browser (setOfflineMode), which is what a
// phone with Tailscale off looks like: every request fails and the sockets die.
//
// No model calls.

import { mkdirSync, writeFileSync, utimesSync, rmSync } from "fs";
import { launchBrowser, startWebApp } from "../lib/env.mjs";

import { openPairedPage } from "../lib/browser-pairing.mjs";

const BASE = process.env.OMP_PULSE_TEST_BASE;
const TOKEN = process.env.OMP_PULSE_TEST_TOKEN;
const SESSIONS = process.env.OMP_PULSE_TEST_SESSIONS;

if (!BASE || !TOKEN || !SESSIONS || !process.env.OMP_PULSE_TEST_TMP) {
  console.error("run through e2e/with-test-daemon.sh");
  console.error("  e2e/with-test-daemon.sh node e2e/browser/verify-link-state.mjs");
  process.exit(2);
}
if (BASE.includes("7682")) {
  console.error("refusing to run against live daemon on 7682 — use e2e/with-test-daemon.sh");
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const CWD = process.env.OMP_PULSE_TEST_TMP;
const dir = `${SESSIONS}/${CWD.replaceAll("/", "-")}`;
mkdirSync(dir, { recursive: true });
mkdirSync(CWD, { recursive: true });
const stamp = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
const chats = Array.from({ length: 12 }, (_, i) => `Link ${i + 1}`);
for (const [i, title] of chats.entries()) {
  const sid = `019ff500-0000-7000-0000-0000000000${String(i + 1).padStart(2, "0")}`;
  const entries = [
    { type: "session", id: sid, cwd: CWD, title },
    { id: `${sid}-u`, type: "message", timestamp: stamp, message: { id: `${sid}-mu`, role: "user", content: [{ type: "text", text: "hi" }] } },
  ];
  writeFileSync(`${dir}/2026-08-20T12-${10 + i}-00-000Z_${sid}.jsonl`, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
}
const when = new Date(Date.now() - 2 * 60 * 1000);
utimesSync(dir, when, when);

const webApp = await startWebApp({ base: BASE });
try {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
  // Offline emulation fails new requests but leaves an open WebSocket delivering,
  // which a real dead link would not. Track the daemon's sockets so the cut can
  // drop them (not vite's HMR socket, whose loss reloads the page).
  await page.evaluateOnNewDocument(() => {
    const Native = window.WebSocket;
    window.__sockets = [];
    window.WebSocket = new Proxy(Native, {
      construct(target, args) {
        const socket = new target(...args);
        if (/\/ws(\/|\?)/.test(String(args[0]))) window.__sockets.push(socket);
        return socket;
      },
    });
  });
  const cutLink = async () => {
    await page.setOfflineMode(true);
    await page.evaluate(() => window.__sockets.forEach((s) => { try { s.close(); } catch { /* already closed */ } }));
  };
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await page.evaluate(fn).catch(() => false)) return true;
      await sleep(50);
    }
    return false;
  };
  const rows = () => page.evaluate(() => document.querySelectorAll("[data-testid='session-switcher'] [data-testid='session-row']").length);

  await openPairedPage(page, webApp.url, TOKEN, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-testid='new-session-menu']", { timeout: 20000 });
  await (await page.$("[data-testid='new-session-menu']")).click();
  await page.waitForSelector("[data-testid='session-switcher']", { timeout: 10000 });
  check("the drawer lists the chats while connected", await until(() => document.querySelectorAll("[data-testid='session-switcher'] [data-testid='session-row']").length === 12, 15000));
  check("no connection banner while the link is live", (await page.$("[data-testid='link-banner']")) === null);
  const before = await rows();
  // Keep measuring the first chat, not the drawer or scrollTop: those
  // both stayed in place while the warning pushed a row past the finger.
  const row = await page.waitForSelector('[data-testid="session-switcher"] [data-testid="session-row"]', { visible: true });
  const place = (control = row) => control.evaluate(button => new Promise(resolve => {
    const observer = new IntersectionObserver(([frame]) => {
      observer.disconnect();
      resolve(frame.isIntersecting ? Math.round(frame.boundingClientRect.top) : NaN);
    });
    observer.observe(button);
  }));
  const positions = [await place()];

  // The phone tried twice more while the network check was still in
  // progress. Hold that one fetch until both taps have landed. It will
  // fail like any other request on the offline page.
  await page.evaluate(() => {
    const send = window.fetch;
    const hold = Promise.withResolvers();
    window.finishCheck = () => { window.fetch = send; hold.resolve(); };
    window.fetch = async (...args) => {
      if (new URL(args[0]?.url ?? args[0], location.href).pathname === "/api/version") await hold.promise;
      return send(...args);
    };
  });
  await cutLink();
  check("cutting the link raises the banner without a tap", await until(() => !!document.querySelector("[data-testid='link-banner']"), 20000));
  const state = await page.$eval("[data-testid='switcher-computer']", (n) => n.getAttribute("data-state")).catch(() => "");
  // cutLink() takes the browser's network away, so the one indicator reads "offline" (unreachable plus no network).
  check("the computer row says the link is down, as the one indicator reads it", state === "unreachable" || state === "offline", state);
  check("the chats it already had stay on screen", (await rows()) === before && before === chats.length, `rows=${await rows()}/${before}`);
  check("no skeleton replaces them", (await page.$("[aria-label='Loading chats']")) === null);
  positions.push(await place());
  const retry = '[data-testid="session-switcher"] [data-testid="link-banner"] button';
  check("Retry is on screen and clear of the bottom actions", await page.$eval(retry, button => {
    const box = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)) &&
      box.bottom <= document.querySelector('[data-testid="sidebar-actions"]').getBoundingClientRect().top;
  }));
  const retryButton = await page.waitForSelector(retry, { visible: true });
  const idle = await place(retryButton);
  await retryButton.evaluate(button => {
    window.retryClicks = 0;
    button.addEventListener("click", () => { window.retryClicks++; });
  });
  await page.tap(retry);
  await page.waitForFunction(selector => document.querySelector(selector)?.textContent.startsWith("Retrying"), {}, retry);
  await page.tap(retry);
  await page.tap(retry);
  const pending = await retryButton.evaluate(button => ({
    enabled: !button.disabled,
    busy: button.getAttribute("aria-busy"),
    clicks: window.retryClicks,
    progress: !!button.closest('[data-testid="link-banner"]').querySelector('[data-slot="spinner"]')?.checkVisibility(),
  }));
  check("Retry shows progress and stops taking taps until the check ends",
    !pending.enabled && pending.busy === "true" && pending.clicks === 1 && pending.progress, JSON.stringify(pending));
  const busy = await place(retryButton);
  check("Retry stays put while checking", Math.abs(idle - busy) <= 1, `button at ${idle} then ${busy} px`);
  positions.push(await place());

  await page.evaluate(() => window.finishCheck());
  await page.waitForFunction(selector => document.querySelector(selector)?.textContent === "Retry", {}, retry);
  check("a failed check gives Retry back", await retryButton.evaluate(button =>
    !button.disabled && button.getAttribute("aria-busy") !== "true" && !button.closest('[data-testid="link-banner"]').querySelector('[data-slot="spinner"]')));

  await page.setOfflineMode(false);
  check("the banner clears by itself when the link returns", await until(() => !document.querySelector("[data-testid='link-banner']"), 45000));
  check("the computer row says Connected again", (await page.$eval("[data-testid='switcher-computer']", (n) => n.getAttribute("data-state")).catch(() => "")) === "ok");
  positions.push(await place());
  check("the same chat stays put through connection loss, Retry and recovery",
    positions.every(y => Math.abs(y - positions[0]) <= 1), `top in px: ${positions.join(", ")}`);

  // The other end: the reader scrolls to the last row while offline.
  // Dropping the warning must not clamp the list and put it under Settings.
  await cutLink();
  await page.waitForSelector(retry, { visible: true });
  const last = (await page.$$("[data-testid='session-switcher'] [data-testid='session-row']")).at(-1);
  await last.evaluate(el => {
    const list = el.closest('[data-testid="switcher-sessions"]').parentElement;
    list.scrollTop = list.scrollHeight;
  });
  const bottom = await place(last);
  check("the last chat is clear of the buttons", await last.evaluate(button => {
    const box = button.getBoundingClientRect();
    return box.bottom <= document.querySelector('[data-testid="sidebar-actions"]').getBoundingClientRect().top;
  }));
  await page.setOfflineMode(false);
  await page.waitForSelector(retry, { hidden: true });
  const back = await place(last);
  check("the same chat stays put at the end of the list", Math.abs(bottom - back) <= 1, `last row at ${bottom} then ${back} px`);

  // The chat is where the old "Reconnecting to your computer…" spinner sat for
  // as long as the computer was away, saying nothing.
  await page.click("[data-testid='session-switcher'] [data-testid='session-row']");
  await page.waitForSelector("[data-testid='composer-input']", { timeout: 20000 });
  check("a connected chat shows no connection pill", await until(() => !document.querySelector("[data-testid='chat-offline-hint']"), 15000));
  await cutLink();
  check("cutting the link puts the cause in the chat's pill", await until(() => /^(Can.t reach|You.re offline)/.test(document.querySelector("[data-testid='chat-offline-hint']")?.textContent ?? ""), 25000));
  check("the chat does not also raise a red timeout error beside the pill", await page.evaluate(() => !document.querySelector("[data-testid='chat-error']")));
  await page.click("[data-testid='session-back']").catch(() => undefined);
  check("one notice only: the drawer's banner is there and the chat's pill stands down", await until(() => !!document.querySelector("[data-testid='link-banner']") && !document.querySelector("[data-testid='chat-offline-hint']"), 10000));
  await page.setOfflineMode(false);
  check("the pill clears by itself when the link returns", await until(() => !document.querySelector("[data-testid='chat-offline-hint']"), 45000));
  check("no page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
  await browser.close();
} finally {
  webApp.stop();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("all checks passed");
