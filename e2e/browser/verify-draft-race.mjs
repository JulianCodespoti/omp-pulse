#!/usr/bin/env node
// Regression: Send inside the composer's 300 ms autosave window must not leave
// the previous autosave behind. Storage holds "hello", the user types "!" and
// sends "hello!" before the debounce fires; clearDraft used to compare storage
// against the payload, skip the removal, and re-adopt "hello" as a draft the
// user then had to delete by hand.
//
// Use a real new session but intercept delivery. The draft must clear on the
// outbox receipt, without waiting for a model response.
// Exit code = number of failures.

import { openPairedPage } from "../lib/browser-pairing.mjs";
import { showSessionsList } from "../lib/chat-nav.mjs";
import { loadPuppeteer, chromium, startWebApp } from "../lib/env.mjs";

const puppeteer = await loadPuppeteer();

const BASE = process.env.OMP_PULSE_TEST_BASE;
const TOKEN = process.env.OMP_PULSE_TEST_TOKEN;
if (!BASE || !TOKEN) {
  console.error("run through e2e/with-test-daemon.sh");
  process.exit(2);
}
if (BASE.includes("7682")) {
  console.error("refusing to run against the live daemon on 7682 — it would send a prompt into a real conversation");
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(ok ? `ok    ${name}` : `FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const webApp = await startWebApp({ base: BASE, port: 5246 });

let browser;
try {
  browser = await puppeteer.launch({
    headless: true,
    executablePath: chromium(),
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  const pageErrors = [];
  let sessionPath = null;
  page.on("response", async (response) => {
    if (new URL(response.url()).pathname === "/api/new") {
      sessionPath = (await response.json()).sessionPath;
    }
  });
  page.on("pageerror", (e) => pageErrors.push(String(e).slice(0, 140)));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const requests = [];
  await page.setRequestInterception(true);
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== "POST" || !["/api/prompt", "/api/command", "/api/bash"].includes(path)) return request.continue();
    const body = JSON.parse(request.postData());
    requests.push({ path, body });
    return request.respond({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true,
      receipt: { commandId: body.commandId, sessionPath: body.sessionPath, state: "accepted", createdAt: Date.now(), updatedAt: Date.now() },
      receiptBinding: { version: 1, requestedSessionPath: body.sessionPath, canonicalSessionPath: body.sessionPath },
    }) });
  });

  await openPairedPage(page, webApp.url, TOKEN, { waitUntil: "networkidle0" });
  await page.reload({ waitUntil: "networkidle0" });
  await showSessionsList(page);
  // 1. Use the actual drawer and wait for its exit before tapping Home.
  await page.tap("[data-testid='switcher-new-chat']");
  await page.waitForSelector("[data-testid='session-switcher']", { hidden: true });
  await page.waitForSelector("[data-testid='new-session-input']", { visible: true });
  await page.waitForSelector("[data-testid='new-session-start-empty']:enabled");
  await page.tap("[data-testid='new-session-start-empty']");
  const field = "[data-testid='composer-input']";
  await page.waitForSelector(field, { visible: true });
  check("starting a new session lands in the chat", !!sessionPath);

  // 2. Prove the old text actually reached storage and make the next edit
  // and send without sleeping through that second autosave window.
  const PROMPT = "hello!";
  await page.focus(field);
  await page.keyboard.type("hello");
  await page.waitForFunction(() => Object.keys(localStorage).some(key =>
    key.startsWith("omp-draft:") && localStorage.getItem(key) === "hello"));
  await page.keyboard.type("!");
  const sent = page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname === "/api/prompt");
  await page.click("[data-testid='composer-send-btn']:enabled");
  await sent;
  await page.waitForFunction(sel => document.querySelector(sel)?.value === "", {}, field);
  await wait(400); // a delayed autosave must not bring back the old text
  check("the complete prompt reached the right session once", requests.length === 1 && requests[0].body.text === PROMPT
    && requests[0].body.sessionPath === sessionPath && requests[0].path === "/api/prompt");

  // 3. The user's own turn must appear immediately — an optimistic echo is what
  //    makes the app feel responsive instead of laggy.
  const echoed = await page.evaluate(
    (p) => (document.body.textContent || "").includes(p),
    PROMPT,
  );
  check("the sent message appears in the transcript straight away", echoed);

  const cleared = await page.evaluate(() => {
    const el = document.querySelector("[data-testid='composer-input']");
    return el instanceof HTMLTextAreaElement ? el.value.trim() === "" : false;
  });
  check("the composer clears after sending", cleared);

  const empty = await page.evaluate(() => Object.keys(localStorage).every(key =>
    !key.startsWith("omp-draft:") || !localStorage.getItem(key)));
  check("no stale draft left in storage", empty);
  const val = await page.evaluate(() => document.querySelector("[data-testid='composer-input']").value);
  check("composer is empty (no resurrected older draft)", val === "", JSON.stringify(val));
  check("no page errors during the journey", pageErrors.length === 0, pageErrors[0] || "");

  console.log(failures === 0 ? "\nall checks passed" : `\n${failures} failed`);
} finally {
  await browser?.close();
  webApp.stop();
}

process.exit(failures === 0 ? 0 : 1);
