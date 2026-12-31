#!/usr/bin/env node
// The warm tail is alive, and the authoritative page does not cost the reader
// his place.
//
// Two bugs this file exists to keep dead. Both were in openSession:
//   1. The warm paint was disabled by a 999999ms delay constant, so opening a
//      session over Tailscale showed nothing at all until the round trip
//      finished. The cached tail had been written on every load the whole time
//      and was only ever read after the network had already failed.
//   2. The offline fallback did `await optimistic` on that same timer, so an
//      open with no daemon reachable sat blank for 16.7 minutes before showing
//      the cache and the offline state.
//
// The fix is a content latch, not a longer timer: openSession records WHAT is
// on screen and exactly WHICH content (last message id + count), and when the
// authoritative page turns out to be that same tail it adopts the page's
// cursors, ledger and markers while skipping the list write. The write is what
// costs the reader his anchor — verify-nav-paging caught the old turn-by-turn
// up-walk going 119, 118, 119, 118 when the transcript was written twice.
//
// /api/history is held back here until the suite lets it go, which is the only
// way any of this is observable on loopback where the daemon answers in ~28ms.
//
// NOT observable from here, by construction: when the page equals the painted
// tail, skipping the write and doing it are identical in the DOM, and the
// socket's bundle frame merges the authoritative entries BY ID within ms of
// the open anyway, so a doctored cache heals immediately. The skip itself was
// measured with temporary in-source instrumentation: keepListIfKey === tailKey(page), no
// setHistory call. What this file pins down is everything around it.
//
// No model calls: the fixture is a session file and every check is metadata,
// paint timing or scroll geometry.
//
// Runs under e2e/with-test-daemon.sh. Exit code = number of failures.

import { mkdirSync, writeFileSync, utimesSync } from "fs";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { chooseInChatMenu, showSessionsList } from "../lib/chat-nav.mjs";
import { currentFormat } from "../lib/session-file.mjs";


import { launchBrowser, startWebApp } from "../lib/env.mjs";
import { atRest, until } from "../lib/wait.mjs";


const BASE = process.env.OMP_PULSE_TEST_BASE;
const TOKEN = process.env.OMP_PULSE_TEST_TOKEN;
const SESSIONS = process.env.OMP_PULSE_TEST_SESSIONS;
if (!BASE || !TOKEN || !SESSIONS) {
  console.error("run through e2e/with-test-daemon.sh");
  process.exit(2);
}
if (BASE.includes("7682")) {
  console.error("refusing to run against the live daemon on 7682 — it would cache a real session on this profile");
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

// --- fixture: 30 turns, 61 entries: more than the 20-entry first page of an
// open (FIRST_HISTORY_PAGE), so the idle prefetch of the page above has work.
// Fixture timestamps are shifted to be recent: the Sessions screen hides conversations whose
// newest message is older than 7 days (RECENT_WINDOW_MS), so fixed dates aged this fixture out.
// Offsets relative to 2026-08-20T12:15:59.000Z (the newest stamp) are preserved exactly.
const BASE_MS = Date.now() - 2 * 60 * 60 * 1000;
const SHIFT_MS = BASE_MS - Date.parse("2026-08-20T12:15:59.000Z");
const shiftTs = (iso) => new Date(Date.parse(iso) + SHIFT_MS).toISOString();

const DIR = "-tmp-verify-warm-tail";
const FILE = "2026-08-20T12-10-00-000Z_019ff400-0000-7000-0000-0000000000f1.jsonl";
const TURNS = 30;
const PROBE = "STALE CACHE PROBE";

const filler = (n) =>
  Array.from(
    { length: n },
    () => "Filler text that wraps at 390px and gives this assistant turn real height on a phone.",
  ).join("\n\n");

const entries = [
  { type: "session", id: "019ff400-0000-7000-0000-0000000000f1", cwd: `${SESSIONS}/${DIR}`, title: "Warm tail fixture" },
];
for (let i = 1; i <= TURNS; i++) {
  const t = String(i).padStart(2, "0");
  const mm = String(Math.floor(i / 2)).padStart(2, "0");
  const ss = String((i * 7) % 60).padStart(2, "0");
  entries.push({
    id: `e-u-${t}`,
    type: "message",
    timestamp: shiftTs(`2026-08-20T12:${mm}:${ss}.000Z`),
    message: { id: `m-u-${t}`, role: "user", content: [{ type: "text", text: `WARM TURN ${t}` }] },
  });
  // The first saved turn starts a page earlier. Hiding its reserved
  // check row until the computer replies moved the text below by 44 px.
  if (i === 21) entries.push({
    id: "e-step-21",
    type: "message",
    timestamp: shiftTs(`2026-08-20T12:${mm}:${String(+ss + 1).padStart(2, "0")}.000Z`),
    message: { id: "m-step-21", role: "assistant", content: [{ type: "text", text: "Checking the result." }] },
  });
  entries.push({
    id: `e-a-${t}`,
    type: "message",
    timestamp: shiftTs(`2026-08-20T12:${mm}:${String((i * 7 + 3) % 60).padStart(2, "0")}.000Z`),
    message: { id: `m-a-${t}`, role: "assistant", content: [{ type: "text", text: filler(i % 4 === 0 ? 8 : 2) }] },
  });
}

const dir = `${SESSIONS}/${DIR}`;
mkdirSync(dir, { recursive: true });
const fixture = `${dir}/${FILE}`;
writeFileSync(fixture, currentFormat(entries).map((e) => JSON.stringify(e)).join("\n") + "\n");
const when = new Date(Date.now() - 2 * 60 * 1000);
utimesSync(fixture, when, when);

const webApp = await startWebApp({ base: BASE });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });

  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));

  // The first open is a real one: the socket brings the page. After it, exercise
  // the delayed HTTP fallback with a socket that does not negotiate bundle
  // history. Otherwise a fast bundle wins before the warm timer, and delaying
  // /api/history proves nothing about cached painting.
  const negotiateHistory = () => {
    const NativeWebSocket = window.WebSocket;
    window.WebSocket = class extends NativeWebSocket {
      constructor(url, protocols) {
        const endpoint = new URL(url, location.href);
        if (endpoint.pathname === "/ws" && localStorage.getItem("e2e-no-bundle")) {
          endpoint.searchParams.set("caps", (endpoint.searchParams.get("caps") || "")
            .split(",").filter((cap) => cap !== "bundle").join(","));
        }
        super(endpoint, protocols);
      }
    };
  };
  await page.evaluateOnNewDocument(negotiateHistory);
  // Every backward read is held once `hold` is called: the opening tail page
  // and the idle prefetch of the page above it (LoadEarlier, a `before=` read
  // that follows the tail page at once). Holding the prefetch for longer keeps
  // the parked reader's measurements about the authoritative page alone.
  const held = { tail: null, earlier: null };
  const hold = () => { held.tail = []; held.earlier = []; };
  const release = (kind) => {
    for (const req of held[kind] ?? []) void req.continue().catch(() => {});
    held[kind] = null;
  };
  let tailResponses = 0;
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    const url = req.url();
    const queue = url.includes("/api/history") && !url.includes("after=") ? held[url.includes("before=") ? "earlier" : "tail"] : null;
    if (queue) queue.push(req);
    else void req.continue().catch(() => {});
  });
  // Only the opening tail page (no cursor) counts as "the page landed";
  // `before=` reads are the pages above it.
  let earlierResponses = 0;
  page.on("response", (res) => {
    const url = res.url();
    if (!url.includes("/api/history") || url.includes("after=")) return;
    if (url.includes("before=")) earlierResponses++;
    else tailResponses++;
  });

  const rendered = () => page.evaluate(() => document.querySelectorAll("[data-entry-id]").length);
  const hasProbe = (probe) =>
    page.evaluate((p) => (document.querySelector(".chat-scroll")?.textContent ?? "").includes(p), probe);
  // The ONE offline indicator: a status line above the transcript. The header
  // no longer carries connection words.
  const offlineHint = () =>
    page.evaluate(() => {
      const el = document.querySelector("[data-testid='chat-offline-hint']");
      return {
        text: el ? (el.textContent || "").trim() : null,
        role: el ? el.getAttribute("role") : null,
        inHeader: !!el?.closest("header"),
        count: document.querySelectorAll("[data-testid='chat-offline-hint']").length,
      };
    });
  // The VIEW, not the raw offset. The authoritative page legitimately reveals
  // the Load-earlier control above the reader, which moves scrollTop while
  // keeping the same content under his eyes — so the assertion is "same turn,
  // same distance from the top of the scroller", the way verify-nav-paging
  // measures landings.
  const viewState = () =>
    page.evaluate(() => {
      const el = document.querySelector(".chat-scroll");
      if (!(el instanceof HTMLElement)) return null;
      const top = el.getBoundingClientRect().top;
      let first = null;
      for (const row of document.querySelectorAll("[data-entry-id]")) {
        const m = (row.textContent || "").match(/WARM TURN (\d+)/);
        if (!m) continue;
        const off = row.getBoundingClientRect().top - top;
        if (off > -40 && (first === null || off < first.off)) first = { turn: +m[1], off: Math.round(off) };
      }
      return {
        scrollTop: Math.round(el.scrollTop),
        count: document.querySelectorAll("[data-entry-id]").length,
        first,
      };
    });
  const drawer = "[data-testid='session-switcher'][data-open]";
  const openRow = async () => {
    await page.evaluate((selector) => {
      const row = [...document.querySelectorAll(selector + " [data-testid='session-row']")]
        .find((r) => (r.textContent || "").includes("Warm tail"));
      if (!(row instanceof HTMLElement)) throw new Error("Warm tail missing from the open drawer");
      row.click();
    }, drawer);
  };
  // Opening the switcher alone leaves the chat mounted. Selecting that row
  // again merely dismisses it, yielding a bogus 10ms paint and no page read.
  const backToList = async () => {
    await chooseInChatMenu(page, "session-new-chat");
    await page.waitForSelector("[data-screen='home']:not([inert]) [data-testid='new-session-menu']");
    await page.waitForSelector(".chat-scroll", { hidden: true });
    await showSessionsList(page);
    await page.waitForSelector(drawer + " [data-testid='session-row']", { visible: true });
    await atRest(page);
  };
  // By the page's own clock, frame by frame: asked for from here every 25 ms, half of it on a busy machine was the asking.
  const timeToPaint = async (budgetMs) => {
    await page.evaluate(() => {
      const from = performance.now();
      window.__paintedAfter = null;
      const look = () => setTimeout(() => {
        if (document.querySelector(".chat-scroll:not(.opacity-0) [data-entry-id]")) window.__paintedAfter = Math.round(performance.now() - from);
        else requestAnimationFrame(look);
      }, 0);
      requestAnimationFrame(look);
    });
    await openRow();
    return page.waitForFunction(() => window.__paintedAfter, { timeout: budgetMs }).then((found) => found.jsonValue(), () => Infinity);
  };
  // No version argument: open whatever version the app created (offline-cache.ts
  // DB_VERSION). Pinning 1 failed with VersionError once the schema moved on,
  // which read as "the open wrote no cache".
  const readCache = () =>
    page.evaluate(
      () =>
        new Promise((res) => {
          const rq = indexedDB.open("omp-pulse-offline");
          rq.onsuccess = () => {
            const all = rq.result.transaction("history", "readonly").objectStore("history").getAll();
            all.onsuccess = () => {
              const rec = all.result[0];
              res(rec ? { count: rec.messages.length, lastId: rec.messages[rec.messages.length - 1]?.id, savedAt: rec.savedAt } : null);
            };
            all.onerror = () => res(null);
          };
          rq.onerror = () => res(null);
        }),
    );
  // Rewrite the cached tail so the authoritative page has something to correct:
  // keep three messages the page also has, without the ones after them, and
  // stamp a probe into one, so "the cache is on screen" is distinguishable from
  // "the page is on screen".
  const staleCache = (probe) =>
    page.evaluate(
      (p) =>
        new Promise((res) => {
          const rq = indexedDB.open("omp-pulse-offline");
          rq.onsuccess = () => {
            const db = rq.result;
            const rd = db.transaction("history", "readonly").objectStore("history").getAll();
            rd.onsuccess = () => {
              const rec = rd.result[0];
              const { messages, place } = rec ?? {};
              if (!(messages?.length >= 15)) return res(null);
              const first = messages.length - 12, line = (draws) => place.lines.findIndex((other) => other.draws === draws);
              rec.messages = messages.slice(first, first + 3);
              place.lines = place.lines.slice(line(first), line(first + 2) + 1).map((other) => ({ ...other, draws: other.draws === undefined ? undefined : other.draws - first }));
              place.lines[0].at = place.from;
              rec.messages[0] = { ...rec.messages[0], text: p, parts: [{ kind: "text", text: p }] };
              const wr = db.transaction("history", "readwrite").objectStore("history").put(rec);
              wr.onsuccess = () => res(rec.messages.length);
              wr.onerror = () => res(null);
            };
            rd.onerror = () => res(null);
          };
          rq.onerror = () => res(null);
        }),
      probe,
    );

  // The app reads the parts of a chat while it is idle. What is timed below is
  // the chat, not those downloads.
  const appStarted = () => page.waitForNetworkIdle({ idleTime: 300 });
  await openPairedPage(page, webApp.url, TOKEN, { waitUntil: "domcontentloaded" });
  await showSessionsList(page);
  await page.waitForSelector("[data-testid='session-row']", { timeout: 20000 });
  await appStarted();

  // No cached history exists on the first open. The page the socket brings must
  // be painted, without waiting for the HTTP fallback (1.5 s), and be persisted
  // for the following warm openings.
  const coldPaint = await timeToPaint(20000);
  // A page that is read without being asked for comes at the latest when the
  // opening counts as over, after 1.2 s (LoadEarlier's SETTLE_MS).
  const settled = sleep(1500);
  await page.evaluate(() => localStorage.setItem("e2e-no-bundle", "1"));
  await page.waitForSelector("[data-testid='jump-next']", { timeout: 20000 });
  await until("the page read ahead", () => earlierResponses > 0, { timeout: 20_000 }).catch(() => undefined);
  await settled;
  // The idle page should be ready to consume but not mounted above the reader.
  const authoritativeRows = await rendered();
  check(
    "cold open paints the authoritative page",
    authoritativeRows > 0 && coldPaint < 1500,
    `${authoritativeRows} rows in ${coldPaint}ms`,
  );
  const cached = await until("the saved tail", readCache, { timeout: 5000 }).catch(() => null);
  check("prefetch reads the cursor without adding offscreen rows",
    // omp's own line about the visit can be among the page's 20.
    earlierResponses === 1 && authoritativeRows > 15 && authoritativeRows <= 20,
    `${earlierResponses} backward reads, ${authoritativeRows} rows`);
  check("the open wrote a cached tail", !!cached && cached.count > 0, `cache=${JSON.stringify(cached)}`);

  // --- warm open on a slow network. The cache now holds exactly what the page
  // will return, which is the case the content latch exists for.
  await backToList();
  hold();
  const resBefore = tailResponses;
  const warmPaint = await timeToPaint(20000);
  check(
    "the cached tail paints while the page is still in flight",
    warmPaint < 400 && tailResponses === resBefore,
    `paint=${warmPaint}ms, page already back=${tailResponses !== resBefore}`,
  );
  // Park the reader mid-list and let layout settle BEFORE the page lands, so
  // the comparison measures the page's effect and not lazy markdown reflow.
  await page.evaluate(() => {
    const el = document.querySelector(".chat-scroll");
    if (el instanceof HTMLElement) el.scrollTop = Math.round(el.scrollHeight * 0.45);
  });
  // The page is asked for when the socket has not brought it in 1.5 s. Until then the layout settles.
  await until("the read of the authoritative page", () => held.tail.length > 0);
  await atRest(page);
  const parked = await viewState();
  const reserved = () => page.evaluate(() => document.querySelector('[data-testid="turn-checks-place"]')?.getBoundingClientRect().height ?? 0);
  const height = await reserved();
  const savedBefore = (await readCache())?.savedAt;
  release("tail");
  await until("the authoritative page", () => tailResponses > resBefore).catch(() => undefined);
  // What it brought is saved as soon as it is on the screen. The view is put right for half a second after that
  // (OPEN_SETTLE_MS in transcript-viewport.tsx).
  await until("the authoritative page to be taken", async () => (await readCache())?.savedAt > savedBefore);
  await sleep(700);
  check("the delayed authoritative page landed", tailResponses > resBefore);
  const after = await viewState();
  const liveHeight = await reserved();
  check("a turn cut by the page has room for checks on the first paint too", height > 0 && height === liveHeight,
    `check row before and after refresh: ${height}, ${liveHeight} px`);
  check(
    "the parked reader keeps the same content in view",
    !!parked &&
      !!after &&
      after.first?.turn === parked.first?.turn &&
      Math.abs((after.first?.off ?? 0) - (parked.first?.off ?? 0)) <= 12,
    `turn ${parked?.first?.turn}@${parked?.first?.off}px -> ${after?.first?.turn}@${after?.first?.off}px (scrollTop ${parked?.scrollTop}->${after?.scrollTop})`,
  );
  check(
    "the transcript window is unchanged by the authoritative page",
    !!parked && !!after && after.count === parked.count,
    `${parked?.count} -> ${after?.count} rows`,
  );
  // Load-bearing: the skipped list write must NOT skip the page's cursors. If
  // historyCursor and the page ledger were dropped with it, scroll-up paging
  // would silently die and catch-up would refetch from offset 0. Scrolling to
  // the top is the only paging gesture: the LoadEarlier sentinel fetches the
  // next page by cursor.
  release("earlier");
  const beforePaging = await rendered();
  await until("a page above", async () => {
    await page.evaluate(() => {
      const el = document.querySelector(".chat-scroll");
      if (!(el instanceof HTMLElement)) return;
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -400, bubbles: true }));
      el.scrollTop = 0;
    });
    return (await rendered()) > beforePaging;
  }, { timeout: 6000, every: 200 }).catch(() => undefined);
  const afterPaging = await rendered();
  check(
    "the warm open still adopted the page cursors (scrolling to the top pages in)",
    afterPaging > beforePaging,
    `${beforePaging} -> ${afterPaging} rows`,
  );

  // --- stale cache. A tail whose key does not match must still paint warm,
  // then converge on the authoritative window: the latch skips a write, it
  // never suppresses one that is needed.
  await backToList();
  // A tail is written every two seconds at most, and what waits for that when the page goes. It would undo this.
  const tailOnDisk = async () => JSON.stringify(await readCache());
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await until("the last tail to be written", async () => {
    const before = await tailOnDisk();
    await sleep(150);
    return before === await tailOnDisk();
  });
  const staleCount = await staleCache(PROBE);
  check("cache replaced with a mismatching tail", staleCount === 3, `${staleCount} cached messages`);
  // A page reload also drops this process's hot copy and its reading place.
  // Only the IndexedDB copy was changed by the fixture above.
  await page.reload({ waitUntil: "domcontentloaded" });
  await showSessionsList(page);
  await page.waitForSelector(drawer + " [data-testid='session-row']", { visible: true });
  await appStarted();
  hold();
  const resBeforeStale = tailResponses;
  const stalePaint = await timeToPaint(20000);
  const staleRows = await rendered();
  const probeOnPaint = await hasProbe(PROBE);
  check(
    "the stale tail paints warm too",
    stalePaint < 400 && staleRows === 3 && probeOnPaint,
    `paint=${stalePaint}ms with ${staleRows} rows, probe=${probeOnPaint}`,
  );
  await until("the read of the correcting page", () => held.tail.length > 0);
  release("tail");
  release("earlier");
  await until("the correcting page", () => tailResponses > resBeforeStale).catch(() => undefined);
  check("the page correcting the stale tail landed", tailResponses > resBeforeStale);
  let staleAfterRows = 0;
  let probeAfter = true;
  await until("the correction", async () => {
    staleAfterRows = await rendered();
    probeAfter = await hasProbe(PROBE);
    return !probeAfter && staleAfterRows > staleRows;
  }, { timeout: 10_000 }).catch(() => undefined);
  check(
    "a mismatching tail converges on the authoritative window",
    !probeAfter && staleAfterRows > staleRows && (await hasProbe(`WARM TURN ${TURNS}`)),
    `probe still present=${probeAfter}, ${staleRows} -> ${staleAfterRows} rows (cold open: ${authoritativeRows})`,
  );

  // --- offline open. The cached tail plus the offline state, promptly. This is
  // the 16.7-minute stall: under the old catch arm this screen stayed blank.
  await backToList();
  await page.setOfflineMode(true);
  const t0 = Date.now();
  await openRow();
  let offlineRows = 0;
  let hint = { text: null, role: null, inHeader: false, count: 0 };
  for (let i = 0; i < 120; i++) {
    offlineRows = await rendered();
    hint = await offlineHint();
    if (offlineRows > 0 && hint.text && /saved copy/i.test(hint.text)) break;
    await sleep(50);
  }
  const offlineMs = Date.now() - t0;
  check(
    "offline open shows the cached tail promptly",
    offlineRows > 0 && offlineMs < 4000,
    `${offlineRows} rows in ${offlineMs}ms`,
  );
  check(
    "offline open names the cause and says it is showing a saved copy",
    hint.role === "status" &&
      /^(Can.t reach Pulse|You.re offline|Connecting…|Pulse unavailable)?Saved copy(Retry|Retrying…)?$/.test(hint.text ?? ""),
    `hint="${hint.text}" role=${hint.role}`,
  );
  check(
    "one connection hint in the header, none floating over the transcript",
    hint.inHeader && hint.count === 1,
    `inHeader=${hint.inHeader} count=${hint.count}`,
  );
  await page.setOfflineMode(false);

  // A separate phone with no saved copy. Keep the first page in flight
  // until the outline has painted, then stop just the CSS clock. Even on
  // a slow device the first frame must have either outlines or writing.
  const phone = await browser.createBrowserContext();
  const cold = await phone.newPage();
  cold.on("pageerror", e => pageErrors.push(String(e)));
  await cold.setViewport({ width: 411, height: 840, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  await cold.evaluateOnNewDocument(negotiateHistory);
  await cold.evaluateOnNewDocument(() => localStorage.setItem("e2e-no-bundle", "1"));
  let pending;
  await cold.setRequestInterception(true);
  cold.on("request", req => {
    if (!pending && new URL(req.url()).pathname === "/api/history") pending = req;
    else void req.continue();
  });
  await openPairedPage(cold, `${webApp.url}#s=${encodeURIComponent(fixture)}`, TOKEN, { waitUntil: "domcontentloaded" });
  const outline = '[data-testid="chat-opening-skeleton"]';
  await cold.waitForSelector(outline, { visible: true });
  const request = await until("the opening page", () => pending);
  const cdp = await cold.createCDPSession();
  await cdp.send("Animation.enable");
  await cdp.send("Animation.setPlaybackRate", { playbackRate: 0 });
  await request.continue();
  await cold.waitForSelector(".chat-scroll:not(.opacity-0) [data-entry-id]");
  const first = await cold.evaluate(selector => new Promise(resolve => {
    const chat = document.querySelector(".chat-scroll");
    const observer = new IntersectionObserver(() => {
      observer.disconnect();
      const skeleton = document.querySelector(selector);
      const opacity = el => el?.getClientRects().length ? Number(getComputedStyle(el).opacity) : 0;
      resolve({ outline: opacity(skeleton), chat: opacity(chat) });
    });
    observer.observe(chat);
  }), outline);
  await cdp.send("Animation.setPlaybackRate", { playbackRate: 1 });
  check("no blank frame between the outline and the chat", first.outline + first.chat >= 0.99, JSON.stringify(first));
  await cold.waitForFunction(selector => !document.querySelector(selector) && getComputedStyle(document.querySelector(".chat-scroll")).opacity === "1", {}, outline);
  await phone.close();

  check("no page errors", pageErrors.length === 0, pageErrors.slice(0, 2).join("; ") || "none");

  console.log(failures === 0 ? "\nall checks passed" : `\n${failures} failed`);
  await browser.close();
} finally {
  webApp.stop();
}

process.exit(failures === 0 ? 0 : 1);
