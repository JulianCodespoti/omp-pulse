#!/usr/bin/env node
// Regression proof for drafts shared by two views of one conversation.
//
// Reproduced fault: both windows mount the same empty composer, one types and
// saves, and the untouched window's blur or close wrote its own empty snapshot
// back over the saved draft. Send cleanup had the same shape — it removed the
// saved draft outright, so a draft another view wrote while the send was in
// flight was erased with it.
//
// Two real same-origin documents, one real composer, one real session. No model
// call: the send-cleanup contract is checked on the module the composer calls.
// Run through e2e/with-test-daemon.sh like every other suite.

import { mkdirSync, writeFileSync, utimesSync } from "fs";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { launchBrowser, startWebApp } from "../lib/env.mjs";
import { atRest, until } from "../lib/wait.mjs";


const BASE = process.env.OMP_PULSE_TEST_BASE;
const TOKEN = process.env.OMP_PULSE_TEST_TOKEN;
const SESSIONS = process.env.OMP_PULSE_TEST_SESSIONS;

if (!BASE || !TOKEN || !SESSIONS) {
  console.error("run through e2e/with-test-daemon.sh");
  console.error("  e2e/with-test-daemon.sh node e2e/browser/verify-shared-drafts.mjs");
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

const DIR = "-tmp-verify-shared-drafts";
const SID = "019ff400-0000-7000-0000-0000000000f1";
const TITLE = "Shared Draft Alpha";
/**
 * Longer than a draft waits to be written: 300 ms after the last key
 * (`DEBOUNCE_MS` in web/src/app/composer/use-draft.ts). On blur and on close it
 * is written at once, so after this nothing is left that could still write.
 */
const AUTOSAVED = 600;
const sessionPath = `${SESSIONS}/${DIR}/2026-08-20T12-30-00-000Z_${SID}.jsonl`;
mkdirSync(`${SESSIONS}/${DIR}`, { recursive: true });
writeFileSync(
  sessionPath,
  [
    { type: "session", id: SID, cwd: "/tmp/verify-shared-drafts", title: TITLE },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
);
const when = new Date(Date.now() - 2 * 60 * 1000);
utimesSync(`${SESSIONS}/${DIR}`, when, when);

// vite only for the module that the last checks call: compiling the whole app for
// each view took most of this suite.
const [webApp, sources] = await Promise.all([startWebApp({ base: BASE }), startWebApp({ base: BASE, vite: true })]);

try {
  const browser = await launchBrowser();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const origin = webApp.url;
  const pageErrors = [];

  const openConversation = async (page) => {
    await openPairedPage(page, `${origin}#s=${encodeURIComponent(sessionPath)}`, TOKEN, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("[data-testid='composer-input']", { timeout: 20000 });
    await atRest(page);
    // Counted to know that a view has been left.
    await page.evaluate(() => {
      window.__left = 0;
      window.addEventListener("blur", () => { window.__left++; });
      document.addEventListener("visibilitychange", () => { if (document.hidden) window.__left++; });
    });
  };
  const left = (page) => page.evaluate(() => window.__left);

  const composerText = (page) =>
    page.evaluate(() => {
      const el = document.querySelector("[data-testid='composer-input']");
      return el instanceof HTMLTextAreaElement ? el.value : null;
    });

  /** Where the draft is kept (`keyFor` in use-draft.ts) and what is there. */
  const stored = (page) =>
    page.evaluate((path) => {
      const key = Object.keys(localStorage).find((name) => name.startsWith("omp-draft:") && name.endsWith(`:${path}`));
      return key ? { key, value: localStorage.getItem(key) } : null;
    }, sessionPath);
  const savedDraft = async (page) => (await stored(page))?.value ?? "";

  // Taking focus is a real window focus and visibility change: it is what a
  // user switching back to this view does.
  const focusComposer = async (page) => {
    await page.bringToFront();
    const box = await page.evaluate(() => {
      const el = document.querySelector("[data-testid='composer-input']");
      if (!(el instanceof HTMLElement)) return null;
      const rect = el.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    if (!box) throw new Error("composer input not found");
    await page.mouse.click(box.x, box.y);
  };

  /**
   * Typing into one view must not take focus away from another: bringing a
   * view to the front would flush the other one, which is the opposite of two
   * people editing at once. Typing over the whole selection replaces it in a
   * single edit, so a view never publishes an empty draft on the way.
   */
  const typeInto = async (page, text) => {
    await page.evaluate(() => {
      const el = document.querySelector("[data-testid='composer-input']");
      if (el instanceof HTMLElement) el.focus();
    });
    await page.keyboard.down("Control");
    await page.keyboard.press("KeyA");
    await page.keyboard.up("Control");
    await page.keyboard.type(text);
  };

  const newView = async () => {
    const page = await browser.newPage();
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
    page.on("pageerror", (error) => pageErrors.push(String(error).slice(0, 140)));
    await openConversation(page);
    return page;
  };

  // A document at the address of a module is inert: no app, no pairing.
  const module = browser.newPage().then(async (page) => {
    const source = "src/app/composer/use-draft.ts";
    await page.goto(`${sources.url}${source}`);
    await page.evaluate(async (path, token) => {
      localStorage.setItem("omp-remote-token", token);
      window.draft = await import(path);
    }, `/${source}`, TOKEN);
    return page;
  });
  module.catch(() => undefined); // awaited where it is used
  const first = await newView();
  const second = await newView();
  check("both views open the same conversation",
    (await composerText(first)) === (await composerText(second)));

  // 1. One view edits. The other has typed nothing at all.
  /** The saved draft once it is `text`, or what it is instead after 5 s. */
  const saved = async (text) => {
    await until("the draft", async () => (await savedDraft(first)) === text, { timeout: 5000 }).catch(() => undefined);
    return savedDraft(first);
  };
  await typeInto(first, "alpha draft");
  const savedByFirst = await saved("alpha draft");
  check("the editing view saved its draft", savedByFirst === "alpha draft", JSON.stringify(savedByFirst));

  // 2. The untouched view loses focus and takes it back. It must not write.
  const leaves = await left(second);
  await focusComposer(first);
  await until("the untouched view to be left", async () => (await left(second)) > leaves);
  await focusComposer(second);
  await sleep(AUTOSAVED);
  const afterBlur = await savedDraft(first);
  check("an untouched view's blur does not erase the saved draft",
    afterBlur === "alpha draft", JSON.stringify(afterBlur));
  const followed = await composerText(second);
  check("the untouched view follows the saved draft",
    followed === "alpha draft", JSON.stringify(followed));

  // 3. Closing an untouched view must not write either.
  const third = await newView();
  await third.close();
  await sleep(AUTOSAVED);
  const afterClose = await savedDraft(first);
  check("closing an untouched view does not erase the saved draft",
    afterClose === "alpha draft", JSON.stringify(afterClose));

  // A successful save ends edit ownership. A later edit in the other view
  // must not be merged with this view's already-saved, obsolete text on blur.
  await typeInto(second, "replacement draft");
  await saved("replacement draft");
  await until("the other view to follow", async () => (await composerText(first)) === "replacement draft", { timeout: 5000 }).catch(() => undefined);
  await first.evaluate(() => window.dispatchEvent(new Event("blur")));
  await sleep(AUTOSAVED);
  check("a previously edited view cannot resurrect its saved snapshot on blur",
    (await savedDraft(first)) === "replacement draft"
      && (await composerText(first)) === "replacement draft"
      && (await composerText(second)) === "replacement draft");

  // 4. Both views type before either has saved. Neither may lose its words.
  await typeInto(first, "alpha concurrent");
  await sleep(150);
  await typeInto(second, "beta concurrent");
  await until("both texts", async () => {
    const text = await savedDraft(first);
    return text.includes("alpha concurrent") && text.includes("beta concurrent");
  }, { timeout: 5000 }).catch(() => undefined);
  await sleep(AUTOSAVED);
  const merged = await savedDraft(first);
  check("two views editing keep both texts",
    merged.includes("alpha concurrent") && merged.includes("beta concurrent"),
    JSON.stringify(merged));

  // 5. Send cleanup only clears the snapshot it submitted. A draft written
  //    since then is newer unsent work and must survive.
  const cleanup = await (await module).evaluate((path, { key, value }) => {
    const { draft } = window;
    localStorage.setItem(key, value);
    const namespace = draft.getDraftNamespace();
    const before = draft.readDraft(path);
    draft.removeDraft(path, namespace, "text that was already sent");
    const afterStale = draft.readDraft(path);
    draft.removeDraft(path, namespace, before);
    return { before, afterStale, afterMatch: draft.readDraft(path) };
  }, sessionPath, await stored(first));
  check("send cleanup with a stale snapshot keeps the newer draft",
    cleanup.before === merged && cleanup.afterStale === cleanup.before, JSON.stringify(cleanup));
  check("send cleanup clears the draft it actually sent",
    cleanup.afterMatch === "", JSON.stringify(cleanup));

  check("no page errors during the shared-draft journey",
    pageErrors.length === 0, pageErrors.slice(0, 2).join(" | "));
  await browser.close();
} finally {
  sources.stop();
}

if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("all checks passed");
