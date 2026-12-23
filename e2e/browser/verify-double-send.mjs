#!/usr/bin/env node
// Regression proof against duplicate sends: a double-tap (or Enter repeat)
// before the first render lands reuses the same closure text and must not
// POST twice. The composer carries an in-flight guard; the controller adds a
// 1200ms same-text backstop for every other entry point.
//
// Deterministic by construction: both taps dispatch synchronously in one
// task, so only the guards — never timing — decide the POST count. /api/prompt
// is stubbed at the browser (no model call): what matters is that exactly one
// request leaves the phone.

import { mkdirSync, writeFileSync, utimesSync } from "fs";
import { launchBrowser, startWebApp } from "../lib/env.mjs";

import { openPairedPage } from "../lib/browser-pairing.mjs";
import { showSessionsList } from "../lib/chat-nav.mjs";
import { atRest, until } from "../lib/wait.mjs";

const BASE = process.env.OMP_PULSE_TEST_BASE;
const TOKEN = process.env.OMP_PULSE_TEST_TOKEN;
const SESSIONS = process.env.OMP_PULSE_TEST_SESSIONS;

if (!BASE || !TOKEN || !SESSIONS) {
  console.error("run through e2e/with-test-daemon.sh");
  console.error("  e2e/with-test-daemon.sh node e2e/browser/verify-double-send.mjs");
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

const DIR = "-tmp-verify-double-send";
const FILE = "2026-08-20T12-10-00-000Z_019ff400-0000-7000-0000-0000000000e4.jsonl";
const entries = [
  { type: "session", id: "019ff400-0000-7000-0000-0000000000e4", cwd: "/tmp/verify-double-send", title: "Double send fixture" },
  {
    id: "d-e-u-1", type: "message", timestamp: "2026-08-20T12:00:00.000Z",
    message: { id: "d-m-u-1", role: "user", content: [{ type: "text", text: "Hello." }] },
  },
  {
    id: "d-e-a-1", type: "message", timestamp: "2026-08-20T12:00:01.000Z",
    message: { id: "d-m-a-1", role: "assistant", content: [{ type: "text", text: "Hi there." }] },
  },
];

const dir = `${SESSIONS}/${DIR}`;
mkdirSync(dir, { recursive: true });
writeFileSync(`${dir}/${FILE}`, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
const when = new Date(Date.now() - 2 * 60 * 1000);
utimesSync(`${dir}/${FILE}`, when, when);

const webApp = await startWebApp({ base: BASE });

try {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });

  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));

  // Stub the send: count POSTs and return the real receipt envelope without a
  // model call. The request still has to carry a durable command id.
  const promptCalls = [];
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    if (req.url().includes("/api/prompt") && req.method() === "POST") {
      const body = JSON.parse(req.postData() || "{}");
      promptCalls.push(body);
      const now = Date.now();
      void req.respond({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          receipt: {
            commandId: body.commandId,
            sessionPath: body.sessionPath,
            state: "accepted",
            createdAt: now,
            updatedAt: now,
          },
        }),
      });
    } else {
      void req.continue();
    }
  });

  await openPairedPage(page, webApp.url, TOKEN, { waitUntil: "domcontentloaded" });
  await showSessionsList(page);
  await page.waitForSelector("[data-testid='session-row']", { timeout: 20000 });
  await page.evaluate(() => {
    const els = Array.from(document.querySelectorAll("[data-testid='session-row']"));
    const t = els.find((r) => (r.textContent || "").includes("Double send")) || els[0];
    if (t instanceof HTMLElement) t.click();
  });
  await page.waitForSelector("[data-testid='composer-input']", { timeout: 20000 });
  await atRest(page);
  check("chat opens with a composer", true);

  await page.click("[data-testid='composer-input']");
  await page.type("[data-testid='composer-input']", "hello double", { delay: 10 });
  const sendEnabled = await page.waitForSelector("[data-testid='composer-send-btn']:enabled", { timeout: 5000 }).then(() => true, () => false);
  check("typed text enables send", sendEnabled);

  // Two taps, one task: only guards — never timing — decide the POST count.
  await page.evaluate(() => {
    const btn = document.querySelector("[data-testid='composer-send-btn']");
    if (btn instanceof HTMLElement) {
      btn.click();
      btn.click();
    }
  });
  const cleared = await page.waitForFunction(() => {
    const ta = document.querySelector('textarea[name="message"]');
    return ta instanceof HTMLTextAreaElement && ta.value === "";
  }, { timeout: 5000 }).then(() => true, () => false);

  // The outbox sends what it holds in the order it was made (`flush` in
  // web/src/runtime/offline-queue.ts), so a second copy would leave before this.
  await page.type("[data-testid='composer-input']", "the next one");
  await page.click("[data-testid='composer-send-btn']:enabled");
  await until("the next message to leave", () => promptCalls.some((call) => call.text === "the next one"));
  const doubles = promptCalls.filter((call) => call.text !== "the next one");
  check(
    "double tap sends exactly one POST with a command id",
    doubles.length === 1 && doubles[0].text === "hello double" && typeof doubles[0].commandId === "string" && doubles[0].commandId.length > 0,
    `posts=${doubles.length}`,
  );

  check("composer clears after send", cleared);

  check("no page errors during double send", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
  await browser.close();
} finally {
  webApp.stop();
}

if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("all checks passed");
