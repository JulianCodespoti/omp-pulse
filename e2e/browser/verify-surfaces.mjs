#!/usr/bin/env node
// The surfaces nothing else opens: session search, the chat's Files tab, and
// the timeline in its Tasks tab.
//
// All three are one tap away and none had coverage. A sheet that opens onto a
// permanent empty state, or a search that filters nothing, is the kind of thing
// that is invisible from the code and obvious the first time you use the app on
// a phone.
//
// Asserts real content, not just that a dialog appeared — "it opened" is
// satisfied equally well by a broken sheet showing its empty state.
//
// Runs under e2e/with-test-daemon.sh. No model call. Exit = failure count.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync, utimesSync, mkdtempSync } from "fs";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { showSessionsList } from "../lib/chat-nav.mjs";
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
  console.error("refusing to run against the live daemon on 7682");
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(ok ? `ok    ${name}` : `FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

// A cwd with real files, so the Files sheet has something to list.
const REPO = realpathSync(mkdtempSync(`${SESSIONS}/../omp-surfaces-`));
const CWD = `${REPO}/web`;
mkdirSync(`${CWD}/src`, { recursive: true });
// A nested cwd forces the Changes -> Files handoff to translate git paths.
execFileSync("git", ["init", "-q", REPO]);
const report = "<!doctype html>\r\n<h1>Budget</h1>\r\n";
writeFileSync(`${CWD}/report.html`, report);
writeFileSync(`${CWD}/README.md`, "# fixture\n");
writeFileSync(`${CWD}/src/main.ts`, "export const answer = 42;\n");
writeFileSync(`${CWD}/package.json`, '{"name":"surfaces-fixture"}\n');

const dir = `${SESSIONS}/-tmp-surfaces`;
mkdirSync(dir, { recursive: true });
const UNIQUE = "Zanzibar";
// Fixture timestamps are shifted to be recent: the Sessions screen hides conversations whose
// newest message is older than 7 days (RECENT_WINDOW_MS), so fixed dates aged this fixture out.
// Offsets relative to 2026-08-21T01:05:00.000Z (the newest stamp) are preserved exactly.
const BASE_MS = Date.now() - 2 * 60 * 60 * 1000;
const SHIFT_MS = BASE_MS - Date.parse("2026-08-21T01:05:00.000Z");
const shiftTs = (iso) => new Date(Date.parse(iso) + SHIFT_MS).toISOString();

const file = `${dir}/2026-08-21T01-00-00-000Z_019ff400-0000-7000-0000-0000000ff60c.jsonl`;
const entries = [
  { type: "session", id: "019ff400-0000-7000-0000-0000000ff60c", cwd: CWD, title: `Surfaces fixture ${UNIQUE}` },
];
// Entries need a top-level `id` and `timestamp`: the transcript derives
// sourceEntryId from them, and the timeline's jump points are user turns that
// HAVE one. A fixture without ids renders "No turns yet" no matter how many
// messages it contains — which looks exactly like a broken timeline.
for (let i = 0; i < 6; i++) {
  const ts = shiftTs(`2026-08-21T01:0${i}:00.000Z`);
  entries.push({
    id: `e-u-${i}`, type: "message", timestamp: ts,
    message: { id: `m-u-${i}`, role: "user", content: [{ type: "text", text: `Turn ${i} question` }] },
  });
  entries.push({
    id: `e-a-${i}`, type: "message", timestamp: ts,
    // With the model it came from: the notice about a chat without one covers the terminal's Run button as the agent starts.
    message: { id: `m-a-${i}`, role: "assistant", provider: "pulsefixture", model: "scripted", content: [{ type: "text", text: `Turn ${i} answer.` }] },
  });
}
writeFileSync(file, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
const when = new Date(Date.now() - 60_000);
utimesSync(file, when, when);

// A second session so search has something to filter OUT.
const other = `${dir}/2026-08-21T01-05-00-000Z_019ff400-0000-7000-0000-0000000ff70d.jsonl`;
writeFileSync(
  other,
  JSON.stringify({ type: "session", id: "019ff400-0000-7000-0000-0000000ff70d", cwd: CWD, title: "Unrelated other session" }) + "\n",
);
utimesSync(other, when, when);

const webApp = await startWebApp({ base: BASE });

try {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e).slice(0, 140)));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const rowCount = () => page.evaluate(() => document.querySelectorAll("[data-testid='session-row']").length);

  await openPairedPage(page, webApp.url, TOKEN, { waitUntil: "domcontentloaded" });
  await showSessionsList(page);
  await page.waitForSelector("[data-testid='session-row']", { timeout: 20000 });
  await until("both chats", async () => await rowCount() >= 2);
  await atRest(page);

  // ── search ────────────────────────────────────────────────────────────────
  const before = await rowCount();
  await page.click("[data-testid='switcher-search-toggle']");
  const sessionSearch = "[data-testid='session-search']";
  await page.waitForFunction(selector => document.activeElement === document.querySelector(selector), {}, sessionSearch);
  {
    await page.keyboard.type(UNIQUE);
    // A list that never gets there is for the check below to report.
    const rowsReach = (condition) => until("the list", async () => condition(await rowCount()), { timeout: 10_000 }).catch(() => undefined);
    await rowsReach((rows) => rows > 0 && rows < before);
    await page.waitForFunction((u) => [...document.querySelectorAll("[data-testid='session-row']")].some((row) => row.textContent.includes(u)), { timeout: 5000 }, UNIQUE).catch(() => undefined);
    await atRest(page);
    const after = await rowCount();
    const showsMatch = await page.evaluate((u) => (document.body.textContent || "").includes(u), UNIQUE);
    check("search narrows the list", after < before && after > 0, `${before} -> ${after} rows`);
    check("search keeps the matching session", showsMatch);

    const clearPresent = await page.evaluate(
      () => document.querySelector("[data-testid='clear-search']") !== null,
    );
    check("a clear-search affordance appears while filtering", clearPresent);
    // Measures the EFFECTIVE target: the painted box unioned with an
    // absolutely-positioned ::after carrying negative insets. This control is
    // deliberately a compact 28px circle and reaches 44px that way.
    const clearTap = await page.evaluate(() => {
      const el = document.querySelector("[data-testid='clear-search']");
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const a = getComputedStyle(el, "::after");
      const px = (v) => (v && v.endsWith("px") ? parseFloat(v) : 0);
      const grow = a.content && a.content !== "none" && a.position === "absolute";
      const w = r.width + (grow ? -px(a.left) - px(a.right) : 0);
      const h = r.height + (grow ? -px(a.top) - px(a.bottom) : 0);
      return { w: Math.round(w), h: Math.round(h) };
    });
    check(
      "the clear-search control meets the 44px touch minimum",
      clearTap !== null && clearTap.w >= 44 && clearTap.h >= 44,
      clearTap ? `${clearTap.w}x${clearTap.h}` : "not found",
    );
    await page.evaluate(() => {
      const b = document.querySelector("[data-testid='clear-search']");
      if (b instanceof HTMLElement) b.click();
    });
    // The list re-queries and is ETag-revalidated, so poll rather than sleep.
    await rowsReach((rows) => rows >= before);
    const restored = await rowCount();
    check("clearing search restores the list", restored >= before, `${after} -> ${restored} rows (was ${before})`);

    // Refresh-while-filtered is a SECOND write site into the store, and it was
    // missed when the search effect was fixed: it replaced the rows without
    // dropping the controller's listing ETag, so the clear that followed got a
    // 304 and the list stayed filtered for good.
    await page.type(sessionSearch, UNIQUE);
    await rowsReach((rows) => rows > 0 && rows < before);
    const filteredAgain = await rowCount();
    check("search narrows again", filteredAgain < before, `${filteredAgain} rows`);
    const refreshing = await page.evaluate(() => {
      const b = Array.from(document.querySelectorAll("button")).find((x) =>
        /refresh/i.test(x.getAttribute("aria-label") || ""),
      );
      if (b instanceof HTMLElement) b.click();
      return b !== undefined;
    });
    // The drawer has no Refresh button at present, and then there is no answer to wait for.
    if (refreshing) await wait(2500);
    await page.evaluate(() => {
      const b = document.querySelector("[data-testid='clear-search']");
      if (b instanceof HTMLElement) b.click();
    });
    await rowsReach((rows) => rows >= before);
    const afterRefreshClear = await rowCount();
    check(
      "clearing search still restores the list after a refresh while filtered",
      afterRefreshClear >= before,
      `${afterRefreshClear} rows (was ${before})`,
    );
  }

  // ── open the fixture session ──────────────────────────────────────────────
  await page.evaluate((u) => {
    const rows = Array.from(document.querySelectorAll("[data-testid='session-row']"));
    const t = rows.find((r) => (r.textContent || "").includes(u)) || rows[0];
    if (t instanceof HTMLElement) t.click();
  }, UNIQUE);
  await page.waitForFunction(() => /Turn 5 answer/.test(document.querySelector(".chat-scroll:not(.opacity-0)")?.textContent)
    && !document.querySelector("[data-testid='session-switcher'][data-open]"), { timeout: 20000 });
  await atRest(page);

  // Files and the timeline are pages of the chat's pinned tab row (Files, and
  // Tasks: the todo list, then one row per turn), NOT behind slash commands or
  // the header's "Session actions" sheet. /files is not a command at all and
  // /tree is not in the daemon's list, so reaching for the palette tested a
  // path that does not exist and reported the surfaces as broken.
  // Not while a notice lies over it: the click would land on that.
  const press = async selector => {
    await page.waitForFunction(selector => {
      const element = document.querySelector(selector), box = element?.getBoundingClientRect();
      return !!box && (box.bottom > innerHeight || element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)));
    }, { timeout: 10000 }, selector).catch(() => undefined);
    await page.locator(selector).setTimeout(10000).click();
  };
  // A selected tab can still be sliding in. Wait for its page, not just
  // aria-selected: focusing a moving field interrupts the snap on Chromium.
  const openTab = async value => {
    const tab = `[data-testid='workspace-tabs'] [data-value='${value}']`;
    await press(tab);
    await page.waitForFunction((tab, value) => {
      const pager = document.querySelector("[data-testid='session-pager']");
      const panel = document.querySelector(`[data-testid='workspace-tab-${value}']`);
      return document.querySelector(tab)?.getAttribute("aria-selected") === "true" &&
        pager?.clientWidth && panel && !panel.inert && !panel.getAnimations().length &&
        Math.abs(pager.getBoundingClientRect().left - panel.getBoundingClientRect().left) < 1;
    }, { timeout: 8000 }, tab, value);
    return true;
  };
  await press("[data-testid='open-workspace']");

  // ── timeline ──────────────────────────────────────────────────────────────
  check("the Tasks tab is offered in the chat's tab row", await openTab("tasks"));
  // The tab mounts lazily and reads the tree after it shows: wait for rows (or
  // the empty state a broken timeline would settle on) instead of a fixed sleep.
  await page
    .waitForFunction(
      () => {
        const el = document.querySelector("[data-testid='workspace-tab-tasks'] [data-testid='tasks-tab']");
        return !!el && (el.querySelector("[data-timeline-row-id]") || /no turns yet|no tasks yet/i.test(el.textContent || ""));
      },
      { timeout: 15000 },
    )
    .catch(() => undefined);
  const timeline = await page.evaluate(() => {
    const el = document.querySelector("[data-testid='workspace-tab-tasks'] [data-testid='tasks-tab']");
    if (!el) return { open: false };
    const text = (el.textContent || "").trim();
    const rows = Array.from(el.querySelectorAll("[data-timeline-row-id]")).map((r) => (r.textContent || "").trim());
    return { open: true, empty: /no turns yet|no tasks yet/i.test(text), rows, text: text.slice(0, 80) };
  });
  check("the timeline opens in the Tasks tab", timeline.open);
  const listed = timeline.open ? [0, 1, 2, 3, 4, 5].filter((i) => timeline.rows.some((r) => r.includes(`Turn ${i} question`))) : [];
  check(
    "the timeline lists the session's turns, not an empty state",
    timeline.open && timeline.empty === false && listed.length === 6,
    timeline.empty ? "showed 'No turns yet' for a session with 6 turns" : `${listed.length} of 6 turns listed: ${timeline.text || "not open"}`,
  );

  // The drawer trims inactive tabs after five seconds. Stop must reattach
  // to the same invocation, not start a second command or cancel the turn.
  check("open Terminal", await openTab("terminal"));
  const command = "[data-testid='terminal-tab'] [aria-label='Command']";
  const stop = "[aria-label='Stop command']";
  await page.waitForSelector(command, { visible: true });
  await page.focus(command);
  await page.keyboard.type("printf 'working\\n'; sleep 45");
  let runs = 0;
  page.on("request", req => { if (new URL(req.url()).pathname === "/api/bash") runs++; });
  await press("[data-testid='bash-run']");
  await page.waitForSelector(stop, { visible: true, timeout: 5000 });
  await page.waitForFunction(() => document.querySelector("[data-testid='bash-live']")?.textContent.includes("working"), { timeout: 15000 });
  check("switch to Changes", await openTab("changes"));
  await press("[data-testid='workspace-close']");
  await page.waitForFunction(sel => !document.querySelector(sel), { timeout: 10000 }, command);
  await press("[data-testid='open-workspace']");
  check("reopen Terminal after it unmounts", await openTab("terminal"));
  await page.waitForSelector(stop, { visible: true, timeout: 5000 });
  await press(stop);
  const output = "[data-testid='bash-output']";
  await page.waitForSelector(output, { visible: true, timeout: 10000 });
  check("the command ran exactly once", runs === 1);
  check("Stop cancels the original command", await page.$eval(output, el => /cancelled|stopped/i.test(el.textContent)));

  check("open Changes", await openTab("changes"));
  const diff = "[data-testid='changes-file'] button[aria-label*='web/report.html']";
  await page.waitForSelector(diff, { visible: true });
  await press(diff);
  const tap = async (id) => {
    const selector = `[data-testid='${id}']`;
    await page.waitForSelector(selector, { visible: true, timeout: 10000 });
    await press(selector);
  };
  await tap("changes-open-file");
  await tap("file-edit");
  const editor = "[data-testid='file-editor']";
  await page.waitForSelector(editor, { visible: true });
  await page.$eval(editor, el => { el.focus(); el.setSelectionRange(el.value.indexOf("Budget"), el.value.indexOf("Budget")); });
  await page.keyboard.type("Retry ");
  await tap("file-save");
  await tap("file-preview-page");
  check("saving the working file preserves CRLF", readFileSync(`${CWD}/report.html`, "utf8") === report.replace("Budget", "Retry Budget"));
  const frame = await page.waitForSelector("[data-testid='preview-iframe']", { visible: true });
  const view = await frame.contentFrame();
  await view.waitForSelector("h1", { timeout: 10000 });
  check("the sandbox renders the newly saved page", await view.$eval("h1", el => el.textContent === "Retry Budget") &&
    await frame.evaluate(el => el.hasAttribute("sandbox") && !el.sandbox.contains("allow-same-origin")));
  await page.keyboard.press("Escape");
  await page.waitForSelector("[data-testid='preview-iframe']", { hidden: true });
  await page.keyboard.press("Escape");
  await page.waitForSelector("[data-testid='file-edit']", { hidden: true });
  await page.waitForFunction(() => document.querySelector("[data-testid='changes-file'] [data-testid='changes-open-file']")?.closest("section")?.textContent.includes("Retry Budget"), { timeout: 10000 });

  // ── files ─────────────────────────────────────────────────────────────────
  check("the Files tab is offered in the chat's tab row", await openTab("files"));
  await page
    .waitForFunction(() => /README\.md|package\.json|no folder for this session|empty folder/i.test(document.querySelector("[data-testid='workspace-tab-files'] [data-testid='files-tab']")?.textContent || ""), { timeout: 15000 })
    .catch(() => undefined);
  const files = await page.evaluate(() => {
    const el = document.querySelector("[data-testid='workspace-tab-files'] [data-testid='files-tab']");
    if (!el) return { open: false };
    const text = (el.textContent || "").trim();
    return {
      open: true,
      empty: /no folder for this session|empty folder/i.test(text),
      hasFixture: /README\.md|package\.json|src/.test(text),
      text: text.slice(0, 90),
    };
  });
  check("the files tab opens", files.open, "Files tapped but no files-tab in the DOM");
  check(
    "the files tab lists the session's directory",
    files.open && files.empty === false && files.hasFixture,
    files.text || "",
  );
  const search = "[data-testid='project-file-search']";
  await page.type(search, "main.ts");
  const nested = "[data-testid='project-file-results'] button";
  await page.waitForSelector(nested, { visible: true });
  check("file search reaches a nested path", await page.$eval(nested, row => row.textContent.includes("main.ts") && row.textContent.includes("src")));
  await press(nested);
  await page.waitForSelector("[data-testid='file-edit']", { visible: true });
  check("the result opens the matching project file", await page.evaluate(() => document.body.textContent.includes("answer = 42")));

  check("no page errors across these surfaces", pageErrors.length === 0, pageErrors[0] || "");

  console.log(failures === 0 ? "\nall checks passed" : `\n${failures} failed`);
  await browser.close();
} finally {
  webApp.stop();
}

process.exit(failures === 0 ? 0 : 1);
