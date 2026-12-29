#!/usr/bin/env node
// Queued messages: while the agent is busy a second message waits in omp's
// follow-up queue. The phone must show it in the conversation (omp's own
// queue_update, not a guess), and Remove must take it out again.
//
// Runs under e2e/with-test-daemon.sh. Spawns a real omp child, answered by the
// scripted model. Exit code = number of failures.

import { openPairedPage } from "../lib/browser-pairing.mjs";
import { launchBrowser, startWebApp, testModel } from "../lib/env.mjs";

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

const webApp = await startWebApp({ base: BASE });
let browser;

try {
  browser = await launchBrowser();
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e).slice(0, 140)));

  await openPairedPage(page, webApp.url, TOKEN, { waitUntil: "domcontentloaded" });
  // New chat is the home screen. Reach it by the drawer's New chat action,
  // whether launch restored a recent conversation or was already on home.
  const switcherTrigger = "[data-testid='new-session-menu'], [data-testid='session-back']";
  await page.waitForSelector(switcherTrigger, { visible: true, timeout: 30000 });
  await page.locator(switcherTrigger).click();
  const switcher = "[data-testid='session-switcher'][data-open]";
  const newChat = `${switcher} [data-testid='switcher-new-chat']`;
  const reachable = await page.waitForSelector(newChat, { visible: true, timeout: 5000 }).then(() => true, () => false);
  check("new-session control is reachable", reachable);
  if (!reachable) throw new Error("New chat is missing from the open session drawer");
  await page.locator(newChat).click();
  const newScreen = "[data-screen='home']:not([inert]) [data-testid='new-session-screen']";
  const draftOpen = await page.waitForFunction(
    (screen, drawer) => Boolean(document.querySelector(screen)?.getClientRects().length) && !document.querySelector(drawer),
    { timeout: 10000 },
    newScreen, switcher,
  ).then(() => true, () => false);
  check("the new-session screen opens", draftOpen);
  if (!draftOpen) throw new Error("New chat did not return to the draft");

  const [response] = await Promise.all([
    page.waitForResponse((res) => new URL(res.url()).pathname === "/api/new", { timeout: 30000 }),
    page.locator(`${newScreen} [data-testid='new-session-start-empty']`).setTimeout(15000).click(),
  ]);
  const { ok: started, sessionPath } = await response.json();
  check("a session can be started", started === true && typeof sessionPath === "string");
  if (!started || !sessionPath) throw new Error("New chat did not return a session path");

  const chat = "[data-screen='chat']:not([inert])";
  const composer = `${chat} [data-testid='composer-input']`;
  const inChat = await page.waitForSelector(composer, { visible: true, timeout: 20000 }).then(() => true, () => false);
  check("starting a session lands in the chat view", inChat);
  if (!inChat) throw new Error("The new session's chat did not open");
  const coveredByTransition = await page.$eval(composer, (input) => {
    const r = input.getBoundingClientRect();
    return Boolean(document.documentElement.dataset.nav) &&
      document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) !== input;
  });
  if (coveredByTransition) console.log("      the navigation snapshot covered the visible composer");
  const want = await testModel({ base: BASE, token: TOKEN, sessionPath });
  const selected = await fetch(`${BASE}/api/rpc`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ sessionPath, command: "set_model", params: { provider: want.provider, modelId: want.id } }),
  }).then((r) => r.json());
  if (!selected.ok) throw new Error(`Cannot select ${want.provider}/${want.id} for isolated test`);
  const { data: state } = await fetch(`${BASE}/api/rpc`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ sessionPath, command: "get_state" }),
  }).then((r) => r.json());
  const model = state?.model;
  if (model?.provider !== want.provider || model?.id !== want.id)
    throw new Error(`Refusing a model-backed test without ${want.provider}/${want.id}`);
  console.log("      selected model:", JSON.stringify({
    provider: model.provider, id: model.id, name: model.name, api: model.api,
  }));

  // 2. Start a long turn so the agent stays busy.
  // Mounted is not clickable: the new conversation's animated snapshot can
  // take the click, leaving Enter with no focused composer and no turn.
  await page.waitForFunction(
    (path) => location.hash === `#s=${encodeURIComponent(path)}` && !document.documentElement.dataset.nav,
    { timeout: 10000 },
    sessionPath,
  );
  await page.locator(composer).click();
  const firstPrompt = "Write the numbers from 1 to 400, one per line, with no other text.";
  await page.keyboard.type(firstPrompt);
  await page.waitForFunction((selector, text) => {
    const input = document.querySelector(selector);
    return document.activeElement === input && input?.value === text &&
      !!input.form?.querySelector("button[type='submit']:not(:disabled)");
  }, { timeout: 5000 }, composer, firstPrompt);
  const stop = `${chat} [data-testid='composer-stop-btn']`;
  const [posted] = await Promise.all([
    page.waitForResponse((res) => new URL(res.url()).pathname === "/api/prompt", { timeout: 10000 }),
    page.waitForSelector(stop, { visible: true, timeout: 30000 }),
    page.keyboard.press("Enter"),
  ]);
  const receipt = await posted.json();
  const submission = JSON.parse(posted.request().postData());
  check("the first prompt reaches the new session", receipt.ok && submission.sessionPath === sessionPath, receipt.error);
  check("the agent is busy (Stop is showing)", true);

  // 3. A second message while busy is held by omp and appears as a chip.
  // Mid-turn sends steer by default (TUI parity);
  // a steered message can be consumed at the next step before Remove lands,
  // so this journey picks Queue to keep proving the held follow-up.
  const queuedText = "second message held in the queue";
  await page.locator(composer).click();
  await page.keyboard.type(queuedText);
  const queueOption = `${chat} [data-testid='send-mode'] [data-value='queue']`;
  await page.locator(queueOption).setTimeout(10000).click();
  await page.waitForSelector(`${queueOption}[aria-checked='true']`, { timeout: 5000 });
  check("Queue can be selected while the agent works", true);
  await page.locator(composer).click();
  await page.keyboard.press("Enter");
  const heldFollowUp = `${chat} [data-testid='queued-message'][data-kind='followUp']`;
  const chip = await page
    .waitForFunction(
      (selector, text) => Array.from(document.querySelectorAll(selector)).some((el) => (el.textContent || "").includes(text)),
      { timeout: 20_000 },
      heldFollowUp, queuedText,
    )
    .then(() => true, () => false);
  check("the held message appears in the conversation", chip && await page.$eval(heldFollowUp, el => !!el.closest(".chat-scroll")));

  // 4. Dismiss is local. Reopen the same held message before actually
  // removing it: only the latter should be able to change omp's queue.
  if (chip) {
    await page.locator(`${heldFollowUp} summary`).click();
    await page.waitForSelector(`${heldFollowUp} [aria-label='Edit']`, { visible: true, timeout: 5000 });
    await page.locator(`${heldFollowUp} button[aria-label='Dismiss notification']`).click();
    await page.waitForSelector(heldFollowUp, { hidden: true, timeout: 5000 });
    await page.locator(`${chat} [data-testid='composer-plus-btn']`).click();
    await page.locator("[data-testid='composer-outbox']").click();
    const outboxItem = '[data-testid="outbox-sheet"] [data-testid="outbox-entry"]';
    const restored = await page.waitForSelector(outboxItem, { visible: true, timeout: 5000 });
    check("Outbox restores the same held message", await restored.evaluate((row, text) => row.textContent.includes(text), queuedText));

    check("reviewing the Outbox does not resurface the dismissed message", !(await page.$(heldFollowUp)));
    const remove = await page.waitForSelector(`${outboxItem} button[aria-label='Remove queued message']`, { visible: true, timeout: 5000 });

    // The sheet mounts below the viewport. Wait for the actual hit target,
    // not the whole page: the agent is still streaming behind the sheet.
    await page.waitForFunction(button => {
      const { x, y, width, height } = button.getBoundingClientRect();
      return !button.closest('[data-testid="outbox-sheet"]').getAnimations().some(a => a.playState === "running")
        && button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    }, { timeout: 5000 }, remove);
    const [removed] = await Promise.all([
      page.waitForResponse((res) => new URL(res.url()).pathname === "/api/rpc" &&
        JSON.parse(res.request().postData() ?? "null")?.command === "remove_queued_message", { timeout: 10000 }),
      remove.tap(),
    ]);
    const { data } = await removed.json();
    check("omp removed the held follow-up", data?.removed === true);
    const gone = await page
      .waitForSelector(outboxItem, { hidden: true, timeout: 15000 })
      .then(() => true, () => false);
    check("Remove clears the Outbox", gone);
  }
  await page.click(stop).catch(() => { });

  check("no page errors during the journey", pageErrors.length === 0, pageErrors[0] || "");

  console.log(failures === 0 ? "\nall checks passed" : `\n${failures} failed`);
} finally {
  await browser?.close();
  webApp.stop();
}

process.exit(failures === 0 ? 0 : 1);
