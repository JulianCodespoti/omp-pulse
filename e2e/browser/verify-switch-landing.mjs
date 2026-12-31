#!/usr/bin/env node
// A new chat opens at the live edge. A return to an interrupted read must
// instead recover the entry and the selection, even if the file grew and
// Chromium went offline in the background. No model calls or live profiles.

import { appendFileSync, mkdirSync, readFileSync, writeFileSync, utimesSync } from "fs";

import { openPairedPage } from "../lib/browser-pairing.mjs";
import { showSessionsList } from "../lib/chat-nav.mjs";

// Fixture timestamps are shifted to be recent: the Sessions screen hides conversations whose
// newest message is older than 7 days (RECENT_WINDOW_MS), so fixed dates aged this fixture out.
// Offsets relative to 2026-08-20T12:00:01.000Z (the newest stamp) are preserved exactly.
const BASE_MS = Date.now() - 2 * 60 * 60 * 1000;
const SHIFT_MS = BASE_MS - Date.parse("2026-08-20T12:00:01.000Z");
const shiftTs = (iso) => new Date(Date.parse(iso) + SHIFT_MS).toISOString();

import { launchBrowser, startWebApp } from "../lib/env.mjs";
import { atRest, until } from "../lib/wait.mjs";


const BASE = process.env.OMP_PULSE_TEST_BASE;
const TOKEN = process.env.OMP_PULSE_TEST_TOKEN;
const SESSIONS = process.env.OMP_PULSE_TEST_SESSIONS;

if (!BASE || !TOKEN || !SESSIONS) {
  console.error("run through e2e/with-test-daemon.sh");
  console.error("  e2e/with-test-daemon.sh node e2e/browser/verify-switch-landing.mjs");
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

const DIR = "-tmp-verify-switch-landing";
// `minute` offsets a session's message times: the list and the switcher
// rank by the newest message (activeAt), so two sessions with identical
// timestamps tie and their order is arbitrary.
const mkSession = (file, sid, title, turns, minute = 0, folder = DIR) => {
  const entries = [
    // Version 3 with a parent chain: omp rewrites an older file on first open
    // and gives every entry a new id, and the ids are what this suite follows.
    { type: "session", version: 3, id: sid, timestamp: shiftTs("2026-08-20T12:00:00.000Z"), cwd: `${SESSIONS}/${DIR}`, title },
  ];
  for (let i = 1; i <= turns; i++) {
    const t = String(i).padStart(3, "0");
    entries.push({
      id: `${sid}-u-${t}`, type: "message", timestamp: shiftTs(`2026-08-20T12:0${minute}:00.000Z`),
      message: { id: `${sid}-mu-${t}`, role: "user", content: [{ type: "text", text: `${title} turn ${t}` }] },
    });
    if (process.env.OMP_PULSE_STRESS === "1" && title === "Landing Alpha") {
      for (let j = 0; j < 25; j++) {
        const id = `read-${i}-${j}`;
        const timestamp = shiftTs("2026-08-20T12:00:00.500Z");
        entries.push(
          {
            type: "message", id: `${id}-call`, timestamp, message: {
              role: "assistant",
              content: [{ type: "toolCall", id, name: "read", arguments: { path: `fixture-${i}-${j}.txt` } }]
            }
          },
          {
            type: "message", id, timestamp, message: {
              role: "toolResult", toolCallId: id, toolName: "read", isError: false,
              content: [{ type: "text", text: "synthetic line\n".repeat(i === 4 && j === 2 ? 489336 : 1720) }]
            }
          },
        );
      }
    }
    entries.push({
      id: `${sid}-a-${t}`, type: "message", timestamp: shiftTs(`2026-08-20T12:0${minute}:01.000Z`),
      message: { id: `${sid}-ma-${t}`, role: "assistant", content: [{ type: "text", text: `${title} reply ${t}.` }] },
    });
  }
  for (let i = 1; i < entries.length; i++) entries[i].parentId = i > 1 ? entries[i - 1].id : null;
  writeFileSync(`${SESSIONS}/${folder}/${file}`, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
};

mkdirSync(`${SESSIONS}/${DIR}`, { recursive: true });
const alpha = "2026-08-20T12-10-00-000Z_019ff400-0000-7000-0000-0000000000e1.jsonl";
mkSession(
  alpha,
  "019ff400-0000-7000-0000-0000000000e1",
  "Landing Alpha",
  60,
);
mkSession(
  "2026-08-20T12-11-00-000Z_019ff400-0000-7000-0000-0000000000e2.jsonl",
  "019ff400-0000-7000-0000-0000000000e2",
  "Landing Beta",
  60,
  1,
);
// The newest by activity and never opened: list order puts it above Beta,
// a most-recently-viewed order would put it below.
mkSession(
  "2026-08-20T12-12-00-000Z_019ff400-0000-7000-0000-0000000000e3.jsonl",
  "019ff400-0000-7000-0000-0000000000e3",
  "Landing Gamma",
  3,
  2,
);
const when = new Date(Date.now() - 2 * 60 * 1000);
utimesSync(`${SESSIONS}/${DIR}`, when, when);

const webApp = await startWebApp({ base: BASE });

try {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });

  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  const atBottom = () =>
    page.evaluate(() => {
      const el = document.querySelector(".chat-scroll");
      if (!(el instanceof HTMLElement)) return null;
      return el.scrollTop + el.clientHeight >= el.scrollHeight - 48;
    });

  await openPairedPage(page, webApp.url, TOKEN, { waitUntil: "domcontentloaded" });
  await showSessionsList(page);
  await page.waitForSelector("[data-testid='session-switcher'][data-open] [data-testid='session-row']", { timeout: 20000 });
  const TITLES = ["Landing Alpha", "Landing Beta", "Landing Gamma"];
  // Titles in the order a container's session rows show them.
  const orderIn = (selector) =>
    page.evaluate(
      (selector, titles) =>
        Array.from(document.querySelectorAll(`${selector} [data-testid='session-row']`))
          .map((el) => titles.find((t) => (el.textContent || "").includes(t)))
          .filter(Boolean),
      selector,
      TITLES,
    );
  await until("the three chats", async () => (await orderIn("[data-testid='session-switcher']")).length === 3);
  await atRest(page);
  const listOrder = await orderIn("[data-testid='session-switcher']");

  const waitForChat = title => page.waitForFunction(title => {
    const scroll = document.querySelector(".chat-scroll");
    const drawer = document.querySelector("[data-testid='session-switcher']");
    return scroll?.textContent.includes(title) && getComputedStyle(scroll).opacity === "1" &&
      document.querySelector("[data-testid='jump-next']") && (!drawer || drawer.closest("[hidden]"));
  }, { timeout: 20000 }, title);
  const openFromList = async (title) => {
    await page.evaluate((title) => {
      const els = Array.from(document.querySelectorAll("[data-testid='session-switcher'] [data-testid='session-row']"));
      const t = els.find((r) => (r.textContent || "").includes(title));
      if (t instanceof HTMLElement) t.click();
    }, title);
    await waitForChat(title);
  };

  // In-chat switch via the session switcher: header button -> left panel -> row.
  const openSwitcher = async () => {
    await page.evaluate(() => document.querySelector("[data-testid='session-back']")?.click());
    return page
      .waitForSelector("[data-testid='session-switcher'] [data-testid='session-row']", { timeout: 5000 })
      .then(() => true, () => false);
  };
  const switchViaSwitcher = async (title) => {
    if (!(await openSwitcher())) return false;
    await page.waitForSelector("[data-testid='session-switcher'][data-open]", { visible: true });
    await page.evaluate(() => Promise.allSettled(
      document.querySelector("[data-testid='session-switcher']").getAnimations().map(animation => animation.finished),
    ));
    const found = await page.evaluate((title) => {
      const rows = Array.from(document.querySelectorAll("[data-testid='session-switcher'] [data-testid='session-row']"));
      const t = rows.find((el) => (el.textContent || "").includes(title));
      if (t instanceof HTMLElement) {
        t.click();
        return true;
      }
      return false;
    }, title);
    if (!found) return false;
    await waitForChat(title);
    return true;
  };
  // The drawer stays mounted while closed (App.tsx keepMounted) and Base UI marks it `hidden`: closed means absent or hidden.
  const switcherOpen = () => page.evaluate(() => { const el = document.querySelector("[data-testid='session-switcher']"); return el !== null && el.closest("[hidden]") === null; });
  // At the live edge "Jump to latest" stays mounted but faded and inert.
  const jumpHidden = () =>
    page.evaluate(() => document.querySelector("[data-testid='jump-next']")?.getAttribute("aria-hidden") === "true");

  // Watch the real DOM rather than sleeping for the expected close duration.
  // No change of chat should paint through the closing drawer, even on a
  // warm return where the selected transcript is already in memory.
  await page.evaluate(() => {
    window.switchDuringExit = false;
    let hash = location.hash;
    function watch() {
      const panel = document.querySelector("[data-testid='session-switcher']");
      if (hash !== location.hash && panel && !panel.closest('[hidden]') &&
          panel.getAnimations().some(a => a.playState === 'running')) window.switchDuringExit = true;
      hash = location.hash;
      requestAnimationFrame(watch);
    }
    watch();
  });
  await openFromList("Landing Alpha");
  const input = "[data-testid=composer-input]";
  const draft = "Preserve this unfinished thought";
  await page.type(input, draft);
  await page.$eval(input, field => { field.setSelectionRange(2, 8, "backward"); field.blur(); });
  // Typing starts omp for this chat. Its first lines follow the reply that was the last one when it read the
  // file. Written after the row this test adds, they left that on a branch the chat rightly does not show.
  const inFile = () => readFileSync(`${SESSIONS}/${DIR}/${alpha}`, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
  const started = await until("omp", () => inFile().some((entry) => entry.customType === "session_activation"), { timeout: 30_000 }).catch(() => false);
  check("omp has started for the chat with the draft", started);
  // One page of collapsed tools can be shorter than one screen. A reader
  // keeps scrolling as pages arrive, not just setting scrollTop to zero once.
  await page.mouse.move(170, 350);
  for (let i = 0; i < 8; i++) {
    await page.mouse.wheel({ deltaY: -960 });
    const away = await page.waitForFunction(() => {
      const el = document.querySelector(".chat-scroll");
      return el.scrollHeight - el.scrollTop >= 2 * el.clientHeight &&
        document.querySelector("[data-testid=jump-next][aria-hidden=false]");
    }, { timeout: 500 }).then(() => true, () => false);
    if (away) break;
  }
  // A little on into the older page that has just arrived. The line being read is still in the newest one, and with that alone
  // there is too little above it to put it back where it was: it came up that much too high, and stayed there.
  await page.waitForFunction((held) => document.querySelectorAll(".chat-scroll [data-entry-id]").length > held, { timeout: 5000 }, 25);
  await page.mouse.wheel({ deltaY: -50 });
  await page.waitForSelector("[data-testid=jump-next][aria-hidden=false]", { timeout: 3000 });
  const readPlace = () => page.evaluate(async () => {
    const el = document.querySelector(".chat-scroll");
    // Chromium resolves content-visibility estimates after the scroll event.
    // Sample the painted row, not the placeholder from the previous frame.
    let last;
    for (let i = 0; i < 30; i++) {
      await new Promise(requestAnimationFrame);
      // What is behind the header is on the page but not to be seen, and need not be there again for the reader to be back.
      const top = Math.max(el.getBoundingClientRect().top, document.querySelector("header").getBoundingClientRect().bottom);
      const rows = Array.from(el.querySelectorAll("[data-entry-id]"));
      const row = rows.find(item => {
        const y = item.getBoundingClientRect().top;
        return y >= top && y < top + el.clientHeight;
      }) ?? rows.find(item => item.getBoundingClientRect().bottom > top);
      if (!row) continue;
      // Prepending the rest of a folded run changes its first call, not its last.
      const next = { id: row.dataset.readingId ?? row.dataset.entryId, offset: row.getBoundingClientRect().top - el.getBoundingClientRect().top };
      if (i >= 2 && last?.id === next.id && last.offset === next.offset) return next;
      last = next;
    }
    throw new Error("The visible transcript did not settle");
  });
  const before = await readPlace();

  // The dismiss animation used to show Alpha again after the reader
  // chose Beta. Watch the next frame, not how fast the test machine is.
  await page.evaluate(() => {
    window.handoff = new Promise(resolve => {
      const panel = document.querySelector("[data-testid=session-switcher]");
      const previous = document.querySelector(".chat-scroll");
      panel.addEventListener("click", () => requestAnimationFrame(() => {
        resolve({
          previous: previous.isConnected,
          dismissing: panel.getAnimations().some(a => a.playState === "running"),
        });
      }), { capture: true, once: true });
    });
  });
  check("switcher switch lands at the bottom", (await switchViaSwitcher("Landing Beta")) && (await atBottom()) === true);
  const handoff = await page.evaluate(() => window.handoff);
  check("the first frame after selecting Beta is free of Alpha and the old list",
    !handoff.previous && !handoff.dismissing, JSON.stringify(handoff));
  check("the switcher closes after a switch", (await switcherOpen()) === false);
  check("after the switch the jump-to-latest button is hidden (at the live edge)", await jumpHidden());
  check("Beta has its own empty editor", await page.$eval(input, field => field.value === ""));
  const background = await browser.newPage();
  await page.setOfflineMode(true);
  await page.waitForFunction(() => document.hidden && !navigator.onLine, { polling: 50 });
  appendFileSync(`${SESSIONS}/${DIR}/${alpha}`, JSON.stringify({
    id: "alpha-arrival", parentId: inFile().at(-1).id, type: "message", timestamp: shiftTs("2026-08-20T12:00:02.000Z"),
    message: { role: "assistant", content: [{ type: "text", text: "Arrived while away" }] },
  }) + "\n");
  await page.setOfflineMode(false);
  await page.bringToFront();
  await background.close();
  await page.waitForFunction(() => !document.hidden && navigator.onLine);
  // The viewport puts the line back in a resize observer. Look after it
  // has done that, not at a guessed scrollTop before layout. Busy chats
  // can change height below this line on every frame.
  await page.evaluate(({ id, offset }) => {
    window.returnPaint = [];
    const sample = () => {
      const scroll = document.querySelector(".chat-scroll");
      const row = scroll && Array.from(scroll.querySelectorAll("[data-entry-id]"))
        .find(item => (item.dataset.readingId ?? item.dataset.entryId) === id);
      if (row) {
        const observer = new IntersectionObserver(([seen]) => {
          observer.disconnect();
          const drift = seen.boundingClientRect.top - seen.rootBounds.top - offset;
          window.returnPaint.push({ time: seen.time, drift, visible: getComputedStyle(scroll).opacity !== "0" });
        }, { root: scroll });
        observer.observe(row);
      }
      window.returnFrame = requestAnimationFrame(sample);
    };
    sample();
  }, before);
  check("can return after an interruption", await switchViaSwitcher("Landing Alpha"));
  // Measure the original entry, not the first row now visible. Earlier pages
  // fill the blank gap above it. Keep watching through that second layout.
  const drift = await page.evaluate(async ({ id, offset }) => {
    const scroll = document.querySelector(".chat-scroll");
    let worst = 0;
    for (let i = 0; i < 36; i++) {
      await new Promise(requestAnimationFrame);
      const anchor = Array.from(scroll.querySelectorAll("[data-entry-id]"))
        .find(row => (row.dataset.readingId ?? row.dataset.entryId) === id);
      if (!anchor) return null;
      const y = anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
      worst = Math.max(worst, Math.abs(y - offset));
    }
    return worst;
  }, before);
  const paints = await page.evaluate(() => {
    cancelAnimationFrame(window.returnFrame);
    return window.returnPaint.sort((a, b) => a.time - b.time);
  });
  const visible = paints.findIndex(p => p.visible);
  const ready = paints.slice(0, visible).filter(p => Math.abs(p.drift) <= 2);
  check("a restored line is shown by the next frame", visible >= 0 && ready.length <= 1,
    `frames hidden at its reading position: ${ready.length}`);
  check("the line stays put from the first visible frame", visible >= 0 && paints.slice(visible).every(p => Math.abs(p.drift) <= 2),
    paints.slice(0, 8).map(p => `${p.visible ? "shown" : "hidden"} ${p.drift.toFixed(1)}px`).join(", "));
  check("same entry at the same offset on return", drift !== null && drift <= 2, drift === null ? "missing row" : `worst drift: ${drift}px`);
  check("draft, range and direction survive", await page.$eval(input, (field, draft) =>
    field.value === draft && field.selectionStart === 2 && field.selectionEnd === 8 && field.selectionDirection === "backward", draft));
  await page.waitForSelector("[data-testid=jump-next][aria-hidden=false]");
  await page.tap("[data-testid=jump-next]");
  await page.waitForFunction(() => document.querySelector("[data-testid=jump-next]")?.getAttribute("aria-hidden") === "true", { timeout: 5000 });
  const arrival = await page.waitForFunction(() => document.querySelector(".chat-scroll")?.textContent.includes("Arrived while away"), { timeout: 8000 }).then(() => true, () => false);
  check("the arrival during disconnection is visible", arrival);
  check("jump reaches the new live edge", await atBottom());
  check("returning while following still opens at the bottom", await switchViaSwitcher("Landing Beta") &&
    await switchViaSwitcher("Landing Alpha") && await atBottom() && await jumpHidden());

  // List alignment: the drawer lists Recent newest activity first, the same
  // order as the sessions list, not the order they were viewed in: Gamma,
  // never opened, comes before Beta. The open chat is only marked current.
  await openSwitcher();
  await atRest(page);
  const switcherOrder = await orderIn("[data-testid='session-switcher']");
  const currentTitles = await page.evaluate(() =>
    Array.from(document.querySelectorAll("[data-testid='session-switcher'] [data-testid='session-row'][aria-current='true']"))
      .map((r) => r.querySelector("[data-testid='session-title']")?.textContent?.trim()));
  const expected = listOrder;
  check(
    "the switcher mirrors the sessions list order",
    JSON.stringify(listOrder) === JSON.stringify(["Landing Gamma", "Landing Beta", "Landing Alpha"]) &&
    JSON.stringify(switcherOrder) === JSON.stringify(expected),
    JSON.stringify({ list: listOrder, switcher: switcherOrder }),
  );
  check("the open chat is the one row marked current", JSON.stringify(currentTitles) === JSON.stringify(["Landing Alpha"]), JSON.stringify(currentTitles));

  // Catch Chats on its way out. Slow the spring, not the finger: the
  // second drag must take over before the first animation finishes.
  const cdp = await page.createCDPSession();
  const touch = (type, x) => cdp.send("Input.dispatchTouchEvent", {
    type, touchPoints: x === undefined ? [] : [{ x, y: 510, id: 1 }],
  });
  const panel = '[data-testid="session-switcher"]';
  await cdp.send("Animation.setPlaybackRate", { playbackRate: 0.1 });
  await touch("touchStart", 354);
  for (const x of [305, 260, 212, 171, 145, 127]) await touch("touchMove", x);
  await touch("touchEnd");
  await page.waitForFunction(selector => {
    const el = document.querySelector(selector);
    return !el.hasAttribute("data-open") && el.getAnimations().length && el.getBoundingClientRect().width;
  }, { timeout: 5000 }, panel);
  await touch("touchStart", 38);
  for (const x of [88, 136, 185, 238, 288, 328, 364]) await touch("touchMove", x);
  await cdp.send("Animation.setPlaybackRate", { playbackRate: 1 });
  await atRest(page);
  const caught = await page.$eval(panel, el => {
    const box = el.getBoundingClientRect();
    return { width: box.width, opacity: Number(getComputedStyle(el).opacity), rows: el.querySelectorAll('[data-testid="session-row"]').length };
  });
  check("reversing a closing swipe keeps Chats under the finger", caught.width > 0 && caught.opacity > 0.5 && caught.rows === 3, JSON.stringify(caught));
  await touch("touchEnd");
  await page.waitForSelector(`${panel}[data-open]`, { visible: true, timeout: 5000 });
  await atRest(page);
  check("letting go finishes opening the same list", JSON.stringify(await orderIn(panel)) === JSON.stringify(switcherOrder));

  // Back order: Android Back closes the panel first and leaves the chat open.
  await page.evaluate(() => window.__ompNativeBack?.("commit"));
  await until("the switcher to close", async () => !(await switcherOpen()), { timeout: 5000 }).catch(() => undefined);
  await atRest(page);
  check(
    "Back closes the switcher before leaving the chat",
    (await switcherOpen()) === false && (await page.evaluate(() => document.querySelector(".chat-scroll") !== null)),
  );

  check("chat does not change while the drawer is animating", !await page.evaluate(() => window.switchDuringExit));
  // Director used to rebuild the whole conversation on the tap, before
  // even the first frame of the exit. Check what actually paints behind
  // the moving glass, not how many milliseconds this machine takes.
  const fromChats = async (which, arrived) => {
    await showSessionsList(page);
    await atRest(page);
    await cdp.send("Animation.setPlaybackRate", { playbackRate: 0.2 });
    await page.$eval(panel, drawer => {
      const chat = document.querySelector(".chat-scroll");
      const paints = window.behindChats = [];
      const watch = () => {
        if (drawer.hidden || !drawer.isConnected) return;
        if (!drawer.hasAttribute("data-open") && drawer.getAnimations().some(a => a.playState === "running")) {
          const observer = new IntersectionObserver(([glass, previous]) => {
            observer.disconnect();
            if (glass.isIntersecting) paints.push(previous.isIntersecting);
          });
          observer.observe(drawer);
          observer.observe(chat);
        }
        requestAnimationFrame(watch);
      };
      requestAnimationFrame(watch);
    });
    await page.tap(`${panel} [data-testid="switcher-director"]`);
    await page.waitForSelector(panel, { hidden: true });
    await cdp.send("Animation.setPlaybackRate", { playbackRate: 1 });
    await arrived();
    await atRest(page);
    const paints = await page.evaluate(() => window.behindChats);
    check(`the old chat stays behind Chats until the drawer closes (${which})`,
      paints.length > 0 && paints.every(Boolean), `${paints.filter(Boolean).length} of ${paints.length} frames`);
    await page.tap('[data-testid="tab-chats"]');
    await waitForChat("Landing Alpha");
    await atRest(page);
  };
  await fromChats("first visit", () => page.waitForSelector('[data-testid="director-empty"]', { visible: true }));

  const directorId = "019ff400-0000-7000-0000-0000000000e5";
  mkdirSync(`${SESSIONS}/.pulse-director`, { recursive: true });
  mkSession(`2026-08-20T12-13-00-000Z_${directorId}.jsonl`, directorId, "Landing Director", 19, 3, ".pulse-director");
  await page.tap('[data-testid="tab-director"]');
  await waitForChat("Landing Director");
  await atRest(page);
  await page.tap('[data-testid="tab-chats"]');
  await waitForChat("Landing Alpha");
  await atRest(page);
  await fromChats("saved Director", () => waitForChat("Landing Director"));
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
  check("a reduced-motion close still honours the selection", await switchViaSwitcher("Landing Beta"));
  await showSessionsList(page);
  await atRest(page);
  await page.evaluate(() => {
    // The next transcript measures the capped prompts before its first
    // paint. Looking only at that paint misses a layout at the fallback
    // padding between two editors of the same height.
    const root = document.documentElement;
    const style = document.createElement("div").style;
    const heights = [];
    const note = css => {
      const height = css.getPropertyValue("--composer-height") || "fallback";
      if (height !== heights.at(-1)) heights.push(height);
    };
    note(root.style);
    const changes = new MutationObserver(records => {
      for (const record of records) {
        style.cssText = record.oldValue;
        note(style);
      }
      note(root.style);
    });
    changes.observe(root, { attributes: true, attributeFilter: ["style"], attributeOldValue: true });
    window.editorHeights = () => { changes.disconnect(); return heights; };
  });
  await page.tap(`${panel} [data-testid="switcher-director"]`);
  await waitForChat("Landing Director");
  check("a reduced-motion close opens Director too", await atBottom());
  await atRest(page);
  const heights = await page.evaluate(() => window.editorHeights());
  check("changing between empty editors keeps one height throughout layout",
    heights.length === 1 && heights[0] !== "fallback", heights.join(", "));
  check("no page errors during switches", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));

  // Back pops the entry for a chat but keeps that chat behind the drawer.
  // Its replacement must not borrow the entry that belongs to home: New
  // chat would then go back to the page before Pulse, not to the editor.
  const tab = await browser.newPage();
  await tab.setViewport({ width: 411, height: 840, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true });
  await tab.goto("data:text/html,<title>Previous page</title>");
  await openPairedPage(tab, webApp.url, TOKEN, { waitUntil: "domcontentloaded" });
  const pick = async name => {
    const row = await tab.waitForFunction(title => Array.from(document.querySelectorAll(
      '[data-testid="session-switcher"][data-open] [data-testid="session-row"]',
    )).find(el => el.textContent.includes(title)), {}, name);
    await atRest(tab);
    await row.asElement().tap();
    await tab.waitForFunction(title => document.querySelector(".chat-scroll")?.textContent.includes(title), {}, name);
    await atRest(tab);
  };
  await showSessionsList(tab);
  await pick("Landing Beta");
  await tab.goBack();
  await pick("Landing Alpha");
  await tab.tap('[data-testid="session-actions"]');
  const item = '[data-testid="session-actions-sheet"][data-open] [data-testid="session-new-chat"]';
  await tab.waitForSelector(item, { visible: true });
  await atRest(tab);
  await tab.tap(item);
  // Home can appear briefly before the browser leaves the site. Wait for
  // both the address and the document to agree on where we landed.
  await tab.waitForFunction(() => location.protocol === "data:" || (!location.hash &&
    document.querySelector('[data-screen="home"] [data-testid="new-session-input"]')?.checkVisibility()));
  const landed = await tab.evaluate(() => location.protocol === "data:" ? "previous site" : "new editor");
  check("Back, another chat and New chat stay in Pulse", landed === "new editor", landed);
  await tab.close();
  await browser.close();
} finally {
  webApp.stop();
}

if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("all checks passed");
