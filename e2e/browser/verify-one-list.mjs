#!/usr/bin/env node
// One chat list for all computers: two real daemons, and the page of one that shows the chats
// of both. A tap on a chat of the other computer opens it there, and that computer's list then
// shows the chats of the first.
//
// The Android app does the asking (bridge/OtherChats.java, checked by
// mobile/android/host-tests/other-chats and, in the app itself, e2e/android/verify-computers.mjs).
// Here this file stands in for it: it asks the daemons for the same answers and hands them over
// in the same shape.
//
// Runs under e2e/with-test-daemon.sh and starts a second one for the other computer; no model.
// Exit code = number of failures.

import { appendFileSync } from "node:fs";
import { showSessionsList } from "../lib/chat-nav.mjs";
import { launchBrowser } from "../lib/env.mjs";
import { chatOn, startSecondDaemon } from "../lib/second-daemon.mjs";
import { atRest, until } from "../lib/wait.mjs";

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

// Names of their own, as two computers have: *.localhost is this machine.
const computer = (name, daemon) => ({ ...daemon, name, url: `http://${name}.localhost:${new URL(daemon.base).port}/app/`, state: "online", seen: null });
const second = await startSecondDaemon();
const studio = computer("studio", { base: BASE, token: TOKEN, sessions: SESSIONS, scratch: SCRATCH }), desk = computer("desk", second);
const all = [studio, desk];
chatOn(studio, "Fix the checkout", 40);
const weekly = chatOn(studio, "Weekly report", 5);
const registry = chatOn(desk, "Registry clean-up", 90);
const driver = chatOn(desk, "Port the printer driver", 20);

/** The answer of a computer to the app, as it is. */
async function ask({ base, token }, path) {
  const response = await fetch(base + path, { headers: { authorization: `Bearer ${token}` } });
  if (!response.ok) throw new Error(`${path}: ${response.status}`);
  return response.text();
}

const browser = await launchBrowser();
const page = await browser.newPage();
await page.setViewport({ width: 411, height: 840, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
const pageErrors = [];
page.on("pageerror", (error) => pageErrors.push(String(error).slice(0, 200)));
await page.evaluateOnNewDocument((computers) => {
  const mine = computers.find(({ url }) => new URL(url).origin === location.origin);
  if (!mine) return;
  localStorage.setItem("omp-remote-token", mine.token);
  localStorage.getItem("omp-appearance") ?? localStorage.setItem("omp-appearance", JSON.stringify({ sessionTime: "relative" }));
  window.fromApp = { revision: "", computers: [] };
  window.toApp = [];
  window.OmpLocal = {
    state: () => JSON.stringify({ supported: false, mode: "laptop", phase: "idle", installed: false, progress: -1, appUrl: null, laptopUrl: mine.url, computers: computers.map(({ url }) => url), downloadBytes: 0, ompVersion: "" }),
    access: () => "{}",
    computerStatus: () => "{}",
    otherChats: (known) => {
      window.readRevision = window.fromApp.revision;
      return window.readRevision === known ? "" : JSON.stringify(window.fromApp);
    },
    keepSeen: (markers) => { window.toApp.push(["keepSeen", markers]); },
    openChatOn: (url, path) => { window.toApp.push(["openChatOn", url, path]); return '{"ok":true}'; },
    useComputer: (url) => { window.toApp.push(["useComputer", url]); return '{"ok":true}'; },
    openListOn: (url) => { window.toApp.push(["openListOn", url]); return '{"ok":true}'; },
    expectChatOn: () => {},
    settled: () => { window.toApp.push(["settled"]); },
    shared: () => "",
    share: () => {},
  };
}, all.map(({ url, token }) => ({ url, token })));

let shownOn = studio, revision = 0;
/** What the app does while a page asks: read the other computer, and hand it over when it changed. */
async function app() {
  const other = all.find((one) => one !== shownOn);
  const calls = await page.evaluate(() => (window.toApp ?? []).splice(0));
  for (const [call, value] of calls) if (call === "keepSeen") shownOn.seen = value;
  const answer = other.state === "online"
    ? { url: other.url, state: "online", chats: await ask(other, "/api/sessions?limit=50"), awaiting: await ask(other, "/api/awaiting"), seen: other.seen }
    : { url: other.url, state: other.state, chats: null, awaiting: null, seen: other.seen };
  await page.evaluate((next, id) => {
    if (JSON.stringify(window.fromApp?.computers) !== JSON.stringify(next)) window.fromApp = { revision: id, computers: next };
  }, [answer], String(++revision));
  return calls;
}
const LIST = "[data-testid='session-switcher'][data-open]";
const rows = () => page.$$eval(`${LIST} [data-testid='session-row']`, (all) => all.map((row) => ({
  title: row.querySelector("[data-testid='session-title']").textContent, computer: row.dataset.computer ?? null, state: row.dataset.state,
  line: row.querySelector("[data-testid='session-line']")?.textContent ?? null, label: row.querySelector("[data-testid='session-computer']")?.textContent ?? null, spoken: row.getAttribute("aria-label"),
})));
const listed = (what, is) => until(what, async () => { await app(); const now = await rows(); return is(now) && now; }, { timeout: 20_000 });
const order = (now) => now.map((row) => row.title).join(", ");
const tapRow = async (title) => {
  const handle = await page.waitForFunction((list, title) => [...document.querySelectorAll(`${list} [data-testid='session-row']`)].find((row) => row.textContent.includes(title)), {}, LIST, title);
  await atRest(page);
  await handle.tap();
};
/** Another computer's page, as the app has one for each. */
async function start(on, path) {
  await app();
  shownOn = on;
  await page.goto(`${on.url}${path ? `#s=${encodeURIComponent(path)}` : ""}`, { waitUntil: "domcontentloaded" });
}

try {
  await start(studio);
  await page.waitForSelector("[data-testid='new-session-screen'], [data-testid='session-actions'], [data-testid='chat-message']", { timeout: 30_000 });
  await showSessionsList(page);
  let now = await listed("the chats of both", (found) => found.length === 4);
  check("the chats of both computers stand in one list, newest first", order(now) === "Weekly report, Port the printer driver, Fix the checkout, Registry clean-up", order(now));
  check("those of one computer go without a name, the others say where they are", now.map((row) => row.label).join() === "studio,,studio," && now[0].spoken.includes("on studio"), now[0].spoken);

  // The tap goes to that chat, on that computer.
  await tapRow("Port the printer driver");
  const opened = await until("the app to be told", async () => (await app()).find(([call]) => call === "openChatOn"));
  check("a tap asks for that chat on that computer", opened[1] === desk.url && opened[2] === driver, opened.join(" "));
  const going = await until("the row to say so", async () => (await rows()).find((row) => row.line === "Opening on desk…"));
  check("the row says that it is on its way", going.title === "Port the printer driver");
  await start(desk, driver);
  await page.waitForFunction(() => document.body.textContent.includes("Port the printer driver is done."), { timeout: 30_000 });
  check("the chat is open on the other computer", true);
  await showSessionsList(page);
  now = await listed("the other way round", (found) => found.length === 4);
  check("its list is the same, seen from there", order(now) === "Weekly report, Port the printer driver, Fix the checkout, Registry clean-up" && now.map((row) => row.label).join() === "studio,,studio,", order(now));

  // Read on desk, then something new happens there while studio's page is open.
  await until("desk to hand over what was read", async () => { await app(); return desk.seen?.includes("a0000002") || desk.seen?.includes(driver); });
  await start(studio);
  await page.waitForSelector("[data-testid='new-session-screen'], [data-testid='session-actions'], [data-testid='chat-message']", { timeout: 30_000 });
  await showSessionsList(page);
  now = await listed("both again", (found) => found.length === 4);
  check("a chat that was read there is not news here", now[1].state === "idle", JSON.stringify(now[1]));
  appendFileSync(driver, `${JSON.stringify({ type: "message", id: "a0000003", parentId: "a0000002", timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: "It prints. Two pages in a row." }], stopReason: "stop" } })}\n`);
  now = await listed("the new reply", (found) => found[0]?.title === "Port the printer driver");
  check("a new reply there is unread here, with what it says", now[0].state === "unread" && now[0].line === "It prints. Two pages in a row.", JSON.stringify(now[0]));

  // A project is a folder of this computer.
  await page.waitForSelector(`${LIST} [data-testid='switcher-project']`);
  await atRest(page);
  await (await page.$(`${LIST} [data-testid='switcher-project']`)).tap();
  now = await listed("one project", (found) => found.length === 2);
  check("a project's list holds this computer's chats alone", now.every((row) => row.label === null), order(now));
  await (await page.$("[data-testid='switcher-clear-project']")).tap();
  await listed("all of them", (found) => found.length === 4);

  // Android keeps the whole page when it goes into the background. Reading the
  // list filter is a synchronous trip from the renderer to the app, not a JS
  // property lookup. Count the waits rather than assuming how fast they are.
  await atRest(page);
  await page.evaluate(() => {
    let choice = "";
    window.OmpLocal.shared = (name) => {
      if (name !== "computer") return "";
      if (!document.hidden) window.askedForFilter.push(performance.now());
      return choice;
    };
    window.OmpLocal.share = (name, value) => { if (name === "computer") choice = value; };
    window.askedForFilter = [];
  });
  const outside = await browser.newPage();
  for (const [why, filter, count] of [
    ["the same list", "", 4],
    ["studio alone", new URL(studio.url).origin, 2],
    ["the list left on desk", new URL(desk.url).origin, 4],
  ]) {
    await outside.bringToFront();
    await until("Chats to be hidden", () => page.evaluate(() => document.hidden));
    await page.evaluate((list, filter) => {
      window.OmpLocal.share("computer", filter);
      window.askedForFilter = [];
      window.firstPaint = undefined;
      document.addEventListener("visibilitychange", () => {
        const observer = new IntersectionObserver(([frame]) => {
          observer.disconnect();
          window.firstPaint = frame.time;
        });
        observer.observe(document.querySelector(list));
      }, { once: true });
    }, LIST, filter);
    await page.bringToFront();
    await page.waitForFunction(() => window.firstPaint !== undefined);
    await atRest(page);
    const { reads, before } = await page.evaluate(() => ({
      reads: window.askedForFilter.length,
      before: window.askedForFilter.filter((time) => time <= window.firstPaint).length,
    }));
    now = await rows();
    check(`back to ${why}: the right chats`, now.length === count && now.filter((row) => !row.computer).length === 2, order(now));
    check(`back to ${why}: one blocking call for the filter`, reads === 1, `${reads} calls, ${before} before paint`);
  }
  await outside.close();

  // Off: its chats cannot be opened, so they go, and the list says why.
  desk.state = "offline";
  now = await listed("only studio's", (found) => found.length === 2);
  const note = await page.$eval("[data-testid='switcher-missing-note']", (node) => node.textContent);
  check("a computer that is off takes its chats with it, and the list says so", note === "desk is offline" && now.every((row) => row.label === null), note);

  desk.state = "online";
  await listed("desk back online", (found) => found.length === 4);

  // A computer's page is kept behind the new one. It stops drawing as
  // soon as the switch succeeds, so a menu exit scheduled then can play
  // over the chat we come back for, rather than over the list we left.
  await tapRow("Weekly report");
  await page.waitForSelector('[data-testid="chat-message"]');
  await atRest(page);
  await showSessionsList(page);
  await atRest(page);
  // Android's state() synchronously checks the runtime on disk. Keep the
  // list over a chat so both connection indicators are mounted on return.
  const cover = await browser.newPage();
  for (const changed of [false, true]) {
    await cover.bringToFront();
    await until("the list to leave the screen", () => page.evaluate(() => document.hidden));
    if (changed) {
      chatOn(desk, "Colour proof", 15);
      await until("desk to list the proof", async () => JSON.parse(await ask(desk, "/api/sessions?limit=50")).sessions.length === 3);
      await app();
    }
    await page.evaluate(list => {
      const state = window.OmpLocal.state;
      window.runtimeReads = [];
      window.OmpLocal.state = () => {
        if (!document.hidden) window.runtimeReads.push(performance.now());
        return state();
      };
      window.restoreState = () => { window.OmpLocal.state = state; };
      window.firstListPaint = undefined;
      document.addEventListener("visibilitychange", () => {
        const observer = new IntersectionObserver(([frame]) => {
          observer.disconnect();
          window.firstListPaint = frame.time;
        });
        observer.observe(document.querySelector(list));
      }, { once: true });
    }, LIST);
    await page.bringToFront();
    await page.waitForFunction(() => window.firstListPaint !== undefined);
    await atRest(page);
    const { reads, before } = await page.evaluate(() => {
      window.restoreState();
      return { reads: window.runtimeReads.length, before: window.runtimeReads.filter(t => t <= window.firstListPaint).length };
    });
    now = await rows();
    check("the right computer is named after returning", now.length === (changed ? 5 : 4) &&
      now.every(row => row.label === (row.computer ? null : "studio")), order(now));
    // A changed list can ask which computer was paired first, but the
    // document cannot have switched between phone and computer mode.
    check(`back to ${changed ? "changed" : "unchanged"} Chats without repeated runtime checks`,
      reads <= (changed ? 1 : 0), `${reads} calls, ${before} before paint`);
  }
  await cover.close();

  await page.tap(`${LIST} [data-testid='switcher-computer']`);
  const choice = await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="run-on-switcher-option"]')]
    .find((button) => button.textContent.includes("desk")));
  await atRest(page);
  await choice.tap();
  await until("the app to show desk", async () => (await app()).find(([call, url]) => call === "openListOn" && url === desk.url));
  const menu = '[data-testid="run-on-switcher-sheet"]';
  check("the menu stays until the switch", await page.$eval(menu, (el) => el.textContent.includes("Switching")));
  const there = await browser.newPage();
  await there.setViewport(page.viewport());
  await there.goto(desk.url, { waitUntil: "domcontentloaded" });
  await there.waitForSelector('[data-testid="new-session-screen"], [data-testid="chat-message"]');
  await showSessionsList(there);
  await atRest(there);
  await until("studio hidden and the choice made", () => page.evaluate((selector) =>
    document.hidden && !document.querySelector(`${selector}[data-open]`), menu));
  // ShellPage.applyDeepLink sends the route before exposing the page.
  // The shell asks for the first drawn frame from settled() onwards.
  await page.evaluate((selector, path) => {
    window.OmpLocal.settled = () => {
      const popup = document.querySelector(selector);
      if (!popup) { window.leftOver = { visible: 0 }; return; }
      const observer = new IntersectionObserver(([{ intersectionRect }]) => {
        observer.disconnect();
        const opacity = popup.checkVisibility({ opacityProperty: true }) ? Number(getComputedStyle(popup).opacity) : 0;
        window.leftOver = { visible: opacity ? Math.round(intersectionRect.height) : 0, opacity };
      });
      observer.observe(popup);
    };
    history.replaceState(null, "", `#s=${encodeURIComponent(path)}`);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  }, menu, weekly);
  await page.bringToFront();
  const leftover = await until("studio to show the chat", () => page.evaluate(() => window.leftOver));
  check("the first chat frame is clear of the old computer menu", !leftover.visible, JSON.stringify(leftover));
  await atRest(page);
  await there.close();
  await showSessionsList(page);
  await atRest(page);
  await page.tap(`${LIST} [data-testid='switcher-computer']`);
  await page.waitForSelector(`${menu}[data-open]`);
  check("the menu can switch again", !(await page.$eval(menu, (el) => el.textContent.includes("Switching"))));

  // An answer from the other computer can move the next chat under a finger
  // already on the glass. The browser decides what it clicked at the lift.
  await page.keyboard.press("Escape");
  await page.waitForSelector(menu, { hidden: true });
  await atRest(page);
  await listed("driver first", (found) => found[0]?.title === "Port the printer driver");
  const driverRow = await page.waitForSelector(`${LIST} [data-testid='session-row'][data-session-path="${driver}"]`);
  const painted = () => driverRow.evaluate((row) => new Promise((resolve) => {
    const observer = new IntersectionObserver(([{ boundingClientRect: box }]) => {
      observer.disconnect();
      resolve({ x: Math.round(box.right - 20), y: Math.round(box.top + box.height / 2), top: Math.round(box.top) });
    });
    observer.observe(row);
  }));
  const before = await painted();
  appendFileSync(registry, `${JSON.stringify({ type: "message", id: "a0000003", parentId: "a0000002", timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: "Registry checked." }], stopReason: "stop" } })}\n`);
  await until("desk to have the new reply", async () => JSON.parse(await ask(desk, "/api/sessions?limit=50")).sessions[0]?.path === registry);
  const finger = await page.touchscreen.touchStart(before.x, before.y);
  await app();
  await page.waitForFunction(() => window.readRevision === window.fromApp.revision);
  await atRest(page);
  const held = await painted();
  check("a reply on desk leaves the pressed row in place", held.top === before.top, `moved ${held.top - before.top} px`);
  await finger.end();
  const target = await until("the tap to open a chat", async () => (await app()).find(([call]) => call === "openChatOn"));
  check("the tap opens the pressed chat", target[1] === desk.url && target[2] === driver, target[2] === registry ? "Registry clean-up" : target[2] === driver ? "Port the printer driver" : "another chat");
  now = await listed("refresh after lift", (found) => found[0]?.title === "Registry clean-up");
  check("the new reply leads the list after the finger lifts", now[1]?.title === "Port the printer driver", order(now));

  // That tap has this page on its way to desk. Read on from a fresh one.
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="chat-message"]');
  await atRest(page);
  await showSessionsList(page);
  await atRest(page);

  // The reader is looking through older chats. A reply at the
  // bottom of the list goes to the top, entirely outside the screen.
  const older = Array.from({ length: 36 }, (_, i) => chatOn(desk, `Print job ${i}`, 100 + i));
  await listed("the full list", found => found.length === 5 + older.length);
  const job = i => `${LIST} [data-session-path=${JSON.stringify(older[i])}]`;
  const answer = i => appendFileSync(older[i], `${JSON.stringify({
    type: "message", id: "a0000003", parentId: "a0000002", timestamp: new Date().toISOString(),
    message: { role: "assistant", content: [{ type: "text", text: "Printed." }], stopReason: "stop" },
  })}\n`);
  const place = i => page.$eval(job(i), row => new Promise(resolve => {
    const observer = new IntersectionObserver(([frame]) => {
      observer.disconnect();
      resolve(frame.isIntersecting ? Math.round(frame.boundingClientRect.top) : null);
    });
    observer.observe(row);
  }));
  for (const [index, away] of [[35, false], [34, true]]) {
    await page.$eval(job(16), row => row.scrollIntoView({ block: "center", behavior: "instant" }));
    await atRest(page);
    const before = await place(16);
    const outside = away ? await browser.newPage() : null;
    if (outside) await until("the list to be hidden", () => page.evaluate(() => document.hidden));
    answer(index);
    if (outside) {
      await until("the new reply on desk", async () => JSON.parse(await ask(desk, "/api/sessions?limit=50")).sessions[0]?.path === older[index]);
      await app();
      await page.bringToFront();
      await outside.close();
    }
    await listed("the completed job at the top", found => found[0]?.title === `Print job ${index}`);
    const after = await place(16);
    check(`off-screen activity keeps the reader's place ${away ? "on return" : "in Chats"}`,
      before !== null && after !== null && Math.abs(after - before) <= 1, `Print job 16 at ${before} then ${after} px`);
  }
  // Chromium can also pick the promoted chat itself as the scroll
  // anchor. If that chat was in view, don't follow it to the top.
  await page.$eval(job(16), row => row.scrollIntoView({ block: "center", behavior: "instant" }));
  await atRest(page);
  const neighbour = await place(17);
  answer(16);
  await listed("the middle job is now first", found => found[0]?.title === "Print job 16");
  const stayed = await place(17);
  check("a reply in view does not take the reader back to the top",
    neighbour !== null && stayed !== null && Math.abs(stayed - neighbour) <= 1, `Print job 17 at ${neighbour} then ${stayed} px`);

  const trigger = `${LIST} [data-testid='switcher-computer']`;
  await page.$eval(trigger, button => { button.closest("nav").parentElement.scrollTop = 0; });
  const header = () => page.$eval(trigger, button => Math.round(button.getBoundingClientRect().top));
  const top = await header();
  answer(33);
  await listed("the newest reply at the top", found => found[0]?.title === "Print job 33");
  check("at the top the reader still sees the newest chats", await header() === top && await page.$eval(job(33), row => row.getBoundingClientRect().bottom < innerHeight));

  // Director's short list and the drawer read the same Android snapshot.
  // Count the live clocks that actually cross the bridge, not elapsed time:
  // a slow machine can miss a tick. Neither timers nor the bridge are delayed.
  await page.evaluate(() => {
    const every = window.setInterval, clear = window.clearInterval;
    const read = window.OmpLocal.otherChats;
    let ticking;
    const clocks = new Set();
    window.polls = { clocks, calls: 0 };
    window.setInterval = (fn, ms, ...args) => {
      if (typeof fn !== "function") return every(fn, ms, ...args);
      const id = every((...params) => {
        ticking = id;
        try { return fn.apply(window, params); } finally { ticking = undefined; }
      }, ms, ...args);
      return id;
    };
    window.clearInterval = (id) => { clocks.delete(id); clear(id); };
    window.OmpLocal.otherChats = (known) => {
      if (ticking !== undefined) {
        clocks.add(ticking);
        window.polls.calls++;
      }
      return read(known);
    };
  });
  await page.tap(`${LIST} [data-testid='switcher-director']`);
  await page.waitForSelector("[data-testid='director-header']");
  await atRest(page);
  await showSessionsList(page);
  await listed("desk in Chats over Director", found => found.some(row => row.title === "Print job 33"));
  const back = await browser.newPage();
  await until("the two lists to be hidden", () => page.evaluate(() => document.hidden));
  await page.evaluate(() => { window.polls.calls = 0; });
  await page.bringToFront();
  await back.close();
  await page.waitForFunction(() => window.polls.calls >= 3);
  const clocks = await page.evaluate(() => window.polls.clocks.size);
  check("Chats over Director waits on Android once per tick", clocks === 1, `${clocks} clocks reading otherChats`);
  answer(32);
  await listed("desk still refreshes on return", found => found[0]?.title === "Print job 32");
  check("the reply on desk is visible", true);

  check("no page errors", pageErrors.length === 0, pageErrors.join(" | "));
} catch (error) {
  check("the suite runs to its end", false, `${String(error).slice(0, 300)} ${JSON.stringify(await rows().catch(() => null))}`);
} finally {
  await browser.close();
  await second.stop();
}
process.exit(failures);
