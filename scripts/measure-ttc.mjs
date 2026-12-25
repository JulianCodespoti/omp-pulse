#!/usr/bin/env node
// Tap to content, measured: how long after a tap the screen it opens shows
// its real content, not a skeleton or a spinner.
//
// "Feels instant" is not a spec; a number is. Each interaction is a tap on a
// real control (pointerdown, then the click ~90ms later, as a finger does) and
// is timed from the click to the first frame in which the target is on screen
// with no loading marker inside it. Loading markers are the app's own:
// `[data-loading]` (row skeletons, screen fallbacks) and `[aria-busy="true"]`
// (sheet spinners). A screen that paints a skeleton fast still counts as
// waiting until the skeleton is gone.
//
// Every interaction is measured three ways, because they are three different
// promises:
//
//   first    first visit after a cold start with empty caches (IndexedDB and
//            the daemon's admin cache as the corpus left them): the network
//            and the daemon's omp reads are on the clock.
//   again    the same tap a second time in the same app session: in-memory
//            caches. Should be one or two frames.
//   reopen   after a reload that keeps the browser's storage: the app was
//            closed and opened again, so only persisted caches help.
//
// Profiles (the network is what Pulse adds over a local app):
//
//   phone    (default) 4x CPU, 80ms added latency per request, 10/5 Mbit/s:
//            a mid phone reaching the computer over Tailscale.
//   flagship 2x CPU, 40ms.
//   local    no throttling: the daemon's own cost.
//
//   e2e/with-test-daemon.sh node scripts/measure-ttc.mjs
//   e2e/with-test-daemon.sh node scripts/measure-ttc.mjs --profile=local --runs=3
//   e2e/with-test-daemon.sh node scripts/measure-ttc.mjs --gate
//
// --gate fails an interaction whose median breaches its budget: `again` and
// `reopen` must land within 150ms (one tap's worth of patience on a 4x CPU),
// `first` within its per-interaction budget below. Exit code = breaches.
// --json=<file> writes the rows for comparison between builds.
//
// Needs a running app: OMP_PULSE_BASE + OMP_PULSE_TOKEN, or the TEST variants
// e2e/with-test-daemon.sh sets. It opens screens and leaves: no prompt is
// sent and no setting is changed.
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { loadPuppeteer, chromium } from "../e2e/lib/env.mjs";

const BASE = process.env.OMP_PULSE_BASE ?? process.env.OMP_PULSE_TEST_BASE;
const TOKEN = process.env.OMP_PULSE_TOKEN ?? process.env.OMP_PULSE_TEST_TOKEN;
if (!BASE || !TOKEN) {
  console.error("set OMP_PULSE_BASE and OMP_PULSE_TOKEN (or run under e2e/with-test-daemon.sh)");
  process.exit(2);
}
// Measuring a live daemon is allowed (it only reads), but its numbers depend on
// whatever its caches hold, so --gate refuses it like measure-motion does.
const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null;
const GATE = process.argv.includes("--gate");
if (GATE && !process.env.OMP_PULSE_TEST_SESSIONS) {
  console.error("--gate needs a controlled corpus: run it under e2e/with-test-daemon.sh");
  process.exit(2);
}
const PROFILES = {
  phone: { cpu: 4, latency: 80, down: 10e6 / 8, up: 5e6 / 8 },
  flagship: { cpu: 2, latency: 40, down: 50e6 / 8, up: 20e6 / 8 },
  local: { cpu: 1, latency: 0, down: -1, up: -1 },
};
const PROFILE_NAME = arg("profile") ?? "phone";
const PROFILE = PROFILES[PROFILE_NAME];
if (!PROFILE) {
  console.error(`unknown --profile=${PROFILE_NAME}: ${Object.keys(PROFILES).join(", ")}`);
  process.exit(2);
}
const RUNS = Math.max(1, Math.min(9, Number(arg("runs") ?? (GATE ? 3 : 1)) || 1));
const ONLY = arg("only");
const JSON_OUT = arg("json");
const TIMEOUT_MS = 20_000;
const WARM_BUDGET_MS = 150;

// What "loaded" means everywhere: present, and nothing inside still loading.
const LOADING = "[data-loading], [aria-busy='true']";
// Real content: rows, or the shared empty state (a page with nothing to list
// has loaded too).
const ROWS = "[data-slot='row'], [data-slot='row-body'], [data-slot='empty-state']";

// One small conversation, so "open chat" and the chat's model picker measure
// the same thing every run. Only under the test harness: never written into a
// real sessions root. Its cwd must exist, or omp cannot switch into it.
const SESSIONS = process.env.OMP_PULSE_TEST_SESSIONS;
const FIXTURE_TITLE = "TTC fixture";
if (SESSIONS) {
  const cwd = `${SESSIONS}/../ttc-fixture`;
  mkdirSync(cwd, { recursive: true });
  const dir = `${SESSIONS}/-tmp-ttc-fixture`;
  mkdirSync(dir, { recursive: true });
  const id = "019ff400-0000-7000-0000-0000000000f1";
  const file = `${dir}/2026-08-20T12-20-00-000Z_${id}.jsonl`;
  const entries = [
    // First line, no `title` line above it: omp resumes a session only when
    // that line is its own fixed-width slot, and the picker then never loaded.
    { type: "session", version: 3, id, timestamp: new Date(Date.now() - 300_000).toISOString(), cwd, title: FIXTURE_TITLE },
    // The chat's model chip needs a known model.
    { type: "model_change", id: "t-model", timestamp: new Date(Date.now() - 200_000).toISOString(), model: "anthropic/claude-sonnet-4-5", thinkingLevel: "medium" },
  ];
  for (let i = 1; i <= 30; i++) {
    const at = (offset) => new Date(Date.now() - (100 - i) * 1000 + offset).toISOString();
    entries.push({ id: `t-u-${i}`, type: "message", timestamp: at(0), message: { id: `m-u-${i}`, role: "user", content: [{ type: "text", text: `TTC TURN ${i}` }] } });
    entries.push({ id: `t-a-${i}`, type: "message", timestamp: at(500), message: { id: `m-a-${i}`, role: "assistant", content: [{ type: "text", text: "A reply long enough to wrap on a phone screen. ".repeat(3) }] } });
  }
  writeFileSync(file, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const when = new Date(Date.now() - 60_000);
  utimesSync(file, when, when);
}

/**
 * One tap → one screen. `open` reaches the screen the tap starts from, `tap`
 * is the control, `ready` the element whose content must be there, `content`
 * a selector that must exist inside it (real rows, not an empty frame), and
 * `leave` returns to where `open` can run again. `first` is the cold budget.
 */
const settingsPage = (row, page, first = 1500, content = ROWS) => ({
  name: `settings > ${page}`,
  open: openSettings,
  tap: `[data-testid='${row}']`,
  ready: `[data-settings-page='${page}']`,
  content,
  leave: closeSettings,
  first,
});
const INTERACTIONS = [
  {
    name: "settings",
    open: openDrawer,
    tap: "[data-testid='switcher-settings']",
    ready: "[data-testid='settings-screen'] [data-settings-page='root']",
    content: "[data-testid='settings-appearance']",
    leave: closeSettings,
    first: 600,
  },
  settingsPage("settings-providers", "providers"),
  settingsPage("settings-omp", "omp-settings", 3000),
  settingsPage("settings-agents-and-roles", "agents-and-roles", 3000),
  settingsPage("settings-skills", "skills", 3000),
  settingsPage("settings-omp-plugins", "omp-plugins", 3000),
  settingsPage("settings-appearance", "appearance", 600),
  settingsPage("settings-diagnostics", "diagnostics", 1500),
  {
    name: "new chat > model picker",
    open: goHome,
    tap: "[data-testid='new-session-model']",
    ready: "[data-testid='model-picker']",
    content: "[data-testid='model-item']",
    leave: escape,
    // Reads the project's catalogue through omp: the slowest read on purpose.
    first: 4000,
  },
  ...(SESSIONS ? [
    {
      name: "drawer > open chat",
      open: openDrawerList,
      tap: "[data-testid='session-switcher'] [data-testid='session-row'][data-ttc-fixture]",
      // Text exists under the opening curtain while the viewport pins. It is
      // not content on screen until OpenReveal has actually lifted it.
      ready: "[data-screen='chat']:not([inert]) .chat-scroll:not(.opacity-0)",
      text: "TTC TURN 30",
      leave: goHome,
      first: 1500,
    },
    {
      name: "chat > model picker",
      open: openFixtureChat,
      tap: "[data-screen='chat'] [data-testid='composer-model']",
      ready: "[data-testid='model-picker']",
      content: "[data-testid='model-item']",
      leave: escape,
      // The native picker asks the chat's omp: a child spawn when none runs.
      first: 4000,
    },
  ] : []),
].filter((i) => !ONLY || i.name.includes(ONLY));

const puppeteer = await loadPuppeteer();
const browser = await puppeteer.launch({
  headless: true,
  pipe: true,
  executablePath: chromium(),
  // Fail a stuck tap in a minute rather than Puppeteer's three.
  protocolTimeout: 60_000,
  args: ["--no-sandbox", "--disable-dev-shm-usage", "--window-size=390,844"],
  defaultViewport: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
});
// One profile directory per run: `first` must start from empty storage, and
// `reopen` must keep it.
let context = await browser.createBrowserContext();
let page;
let cdp;
const errors = [];

async function launch() {
  page = await context.newPage();
  page.on("pageerror", (error) => errors.push(String(error).slice(0, 200)));
  // A native dialog stalls every evaluate until it is answered.
  page.on("dialog", (dialog) => {
    errors.push(`dialog (${dialog.type()}): ${dialog.message().slice(0, 160)}`);
    console.error(`  dialog: ${dialog.message().slice(0, 160)}`);
    void dialog.dismiss();
  });
  cdp = await page.createCDPSession();
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: PROFILE.cpu });
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: PROFILE.latency,
    downloadThroughput: PROFILE.down,
    uploadThroughput: PROFILE.up,
  });
  await page.evaluateOnNewDocument((token) => localStorage.setItem("omp-remote-token", token), TOKEN);
  await load();
}

async function load() {
  await page.goto(`${BASE}/app/`, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await page.waitForSelector("[data-testid='new-session-menu'], [data-testid='session-back']", { timeout: 60_000 });
  // Let boot's own idle work (bootstrap hydration, chunk preloads) finish, as
  // it would before a person's first tap.
  await settle(1500);
}

const settle = (ms) => new Promise((r) => setTimeout(r, ms));
async function escape() {
  await page.keyboard.press("Escape");
  await settle(500);
}
async function goHome() {
  for (let i = 0; i < 4 && (await page.$("[data-testid='settings-screen'], [data-testid='model-picker']")); i++) await escape();
  for (let i = 0; i < 3 && !(await page.$("[data-screen='home']:not([inert]) [data-testid='new-session-model']")); i++) {
    // The app's own way home: "New chat" in the drawer, or in the chat's menu, which a first round opens.
    await page.evaluate(() => {
      const visible = (el) => el && el.getClientRects().length > 0 && !el.closest("[inert]");
      const button = ["switcher-new-chat", "session-new-chat", "session-actions"].map((id) => document.querySelector(`[data-testid='${id}']`)).find(visible);
      button?.click();
    });
    await settle(700);
  }
}
async function openDrawerList() {
  await goHome();
  await page.evaluate(() => document.querySelector("[data-testid='new-session-menu']")?.click());
  await page.waitForSelector("[data-testid='session-switcher'][data-open] [data-testid='session-row']", { timeout: TIMEOUT_MS });
  // Mark the fixture's row so the tap selector is exact.
  await page.evaluate((title) => {
    const row = [...document.querySelectorAll("[data-testid='session-switcher'] [data-testid='session-row']")]
      .find((r) => (r.textContent || "").includes(title));
    row?.setAttribute("data-ttc-fixture", "");
  }, FIXTURE_TITLE);
  await settle(500);
}
async function openFixtureChat() {
  const composer = "[data-screen='chat']:not([inert]) [data-testid='composer-input']";
  if (!(await page.$(composer))) {
    await openDrawerList();
    await page.evaluate(() => document.querySelector("[data-ttc-fixture]")?.click());
    await page.waitForSelector(composer, { visible: true, timeout: TIMEOUT_MS });
  }
  // The model stands on the composer while it is in use.
  await page.focus(composer);
  await page.waitForSelector("[data-screen='chat']:not([inert]) button[data-testid='composer-model']", { visible: true, timeout: TIMEOUT_MS }).catch(async (error) => {
    const shown = await page.evaluate(() => [...new Set([...document.querySelectorAll("[data-screen='chat'] [data-testid]")].map((e) => e.dataset.testid))].join(" "));
    throw new Error(`${String(error).slice(0, 80)}; chat shows: ${shown.slice(0, 600)}`);
  });
  await settle(1000);
}
async function openDrawer() {
  await goHome();
  await page.evaluate(() => document.querySelector("[data-testid='new-session-menu']")?.click());
  await page.waitForSelector("[data-testid='switcher-settings']", { timeout: TIMEOUT_MS });
  await settle(500);
}
async function openSettings() {
  if (await page.$("[data-testid='settings-screen'] [data-settings-page='root']")) {
    // Pop back to Settings' root if a sub-page is on top.
    for (let i = 0; i < 3 && (await page.$("[data-settings-page]:not([data-settings-page='root'])")); i++) await escape();
    return;
  }
  await openDrawer();
  await page.evaluate(() => document.querySelector("[data-testid='switcher-settings']")?.click());
  await page.waitForSelector("[data-testid='settings-screen'] [data-settings-page='root']", { timeout: TIMEOUT_MS });
  await settle(700);
}
async function closeSettings() {
  for (let i = 0; i < 4 && (await page.$("[data-testid='settings-screen']")); i++) await escape();
}

/** Tap `tap` and return ms from the click to the first frame with content. */
async function tapToContent(interaction) {
  await interaction.open();
  // A finger taps what is on screen once it stops moving: a closing drawer
  // or sliding page would take the touch instead.
  await page
    .waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running" || a.effect?.getTiming().iterations === Infinity), { timeout: 3000 })
    .catch(() => undefined);
  // Find the control and listen for the click its tap produces.
  const at = await page.evaluate((tap) => {
    const target = [...document.querySelectorAll(tap)].find((el) => el.getClientRects().length > 0);
    if (!target) {
      const shown = [...new Set([...document.querySelectorAll("[data-screen]:not([inert]) [data-testid], [role='dialog'] [data-testid]")].map((e) => e.dataset.testid))];
      return { error: `no control ${tap}; on screen: ${shown.join(" ").slice(0, 300)}` };
    }
    target.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
    window.__ttcClick = null;
    window.__ttcMiss = null;
    document.addEventListener("click", event => {
      if (!event.composedPath().includes(target)) {
        window.__ttcMiss = event.target.closest("[data-testid]")?.dataset.testid ?? event.target.tagName;
      }
      window.__ttcClick = performance.now();
    }, { capture: true, once: true });
    const rect = target.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  }, interaction.tap);
  if (at.error) return at;
  // A real touch through the browser's input pipeline, held ~90ms like a
  // finger: synthetic PointerEvents left the drawer's gesture code waiting.
  await page.touchscreen.touchStart(at.x, at.y);
  await settle(90);
  await page.touchscreen.touchEnd();
  return page.evaluate(
    async ({ ready, content, text, loading, timeout }) => {
      const start = performance.now();
      let painted = null;
      return await new Promise((resolve) => {
        const tick = () => {
          const now = performance.now();
          const t0 = window.__ttcClick;
          if (t0 === null) {
            if (now - start > 2000) resolve({ error: "the tap produced no click" });
            else schedule();
            return;
          }
          if (window.__ttcMiss) return resolve({ error: "tap landed on " + window.__ttcMiss });
          const root = [...document.querySelectorAll(ready)].at(-1);
          const visible = root && root.getClientRects().length > 0;
          // First frame with the screen up at all, skeleton or not.
          if (visible && painted === null) painted = now - t0;
          const filled = visible && (!content || root.querySelector(content)) && (!text || (root.textContent || "").includes(text));
          if (visible && !root.querySelector(loading) && filled) {
            resolve({ ms: now - t0, painted });
          } else if (now - t0 > timeout) {
            resolve({ error: visible ? "still loading" : "never shown", painted });
          } else {
            schedule();
          }
        };
        // rAF times the frame; the timer keeps polling when the page renders
        // no frames (a backgrounded or occluded tab stops rAF entirely).
        let queued = false;
        const run = () => { if (queued) { queued = false; tick(); } };
        const schedule = () => { queued = true; requestAnimationFrame(run); setTimeout(run, 16); };
        schedule();
      });
    },
    { ready: interaction.ready, content: interaction.content, text: interaction.text, loading: LOADING, timeout: TIMEOUT_MS },
  );
}

const samples = new Map(INTERACTIONS.map((i) => [i.name, { first: [], again: [], reopen: [], painted: [], errors: [] }]));
async function pass(phase) {
  for (const interaction of INTERACTIONS) {
    const result = await tapToContent(interaction).catch((error) => ({ error: String(error).slice(0, 400) }));
    const row = samples.get(interaction.name);
    // Progress on stderr, so a stuck interaction is visible while it runs.
    console.error(`  ${phase.padEnd(6)} ${interaction.name}: ${result.error ?? `${Math.round(result.ms)}ms`}`);
    if (result.error) row.errors.push(`${phase}: ${result.error}`);
    else {
      row[phase].push(result.ms);
      if (phase === "first" && result.painted !== null) row.painted.push(result.painted);
    }
    await interaction.leave().catch(() => undefined);
    await settle(300);
  }
}

for (let run = 0; run < RUNS; run++) {
  if (run > 0) {
    await context.close();
    context = await browser.createBrowserContext();
  }
  await launch();
  await pass("first");
  await pass("again");
  await load();
  await pass("reopen");
  await page.close();
}
await browser.close();

const median = (values) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.floor(sorted.length / 2)]);
};
const rows = INTERACTIONS.map((interaction) => {
  const s = samples.get(interaction.name);
  const row = {
    interaction: interaction.name,
    first: median(s.first),
    shown: median(s.painted),
    again: median(s.again),
    reopen: median(s.reopen),
    budget: interaction.first,
    errors: s.errors,
  };
  row.breaches = [
    row.first === null || row.first > interaction.first ? "first" : null,
    row.again === null || row.again > WARM_BUDGET_MS ? "again" : null,
    row.reopen === null || row.reopen > WARM_BUDGET_MS ? "reopen" : null,
  ].filter(Boolean);
  return row;
});

const cell = (v) => (v === null ? "—" : `${v}ms`).padStart(8);
console.log(`tap to content · profile ${PROFILE_NAME} (${PROFILE.cpu}x CPU, +${PROFILE.latency}ms) · median of ${RUNS}`);
console.log(`${"interaction".padEnd(28)}${"first".padStart(8)}${"shown".padStart(8)}${"again".padStart(8)}${"reopen".padStart(8)}  budget`);
for (const row of rows) {
  const flag = row.breaches.length ? `  over: ${row.breaches.join(", ")}` : "";
  console.log(`${row.interaction.padEnd(28)}${cell(row.first)}${cell(row.shown)}${cell(row.again)}${cell(row.reopen)}  ${row.budget}/${WARM_BUDGET_MS}ms${flag}`);
  for (const error of new Set(row.errors)) console.log(`   ${error}`);
}
console.log("shown = first frame with the screen up at all (skeleton or content), first visit");
if (errors.length) console.log(`page errors:\n  ${[...new Set(errors)].join("\n  ")}`);
if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify({ profile: PROFILE_NAME, runs: RUNS, rows }, null, 2) + "\n");
// A median must not hide a tap that never opened anything.
const breaches = rows.filter(row => row.breaches.length || row.errors.length).length + Number(!rows.length || errors.length !== 0);
process.exit(GATE ? breaches : 0);
