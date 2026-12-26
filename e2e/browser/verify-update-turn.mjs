#!/usr/bin/env node
// An explicit Update with a turn on the computer must not stop the page in
// beforeunload. The phone recorded 1121 ms in ServiceWorker.onstatechange:
// the activation promise resumes the reload in that same task. A call, unlike
// the turn, would be lost on reload. Never grant a real microphone or call out.
import { check, liveChat, phone, run } from "../lib/quiet-phone.mjs";

await run(async () => {
  const chat = await liveChat("Update during a turn");
  const { page, toast } = await phone("reader", chat.path);
  const input = '[data-testid="composer-input"]';
  const update = () => page.evaluate(() => { window.dispatchEvent(new Event("app:update-now")); });
  await page.evaluate(() => { navigator.mediaDevices.getUserMedia = () => new Promise(() => {}); });
  await page.type(input, "/live");
  await page.click('[data-testid="composer-send-btn"]');
  await page.waitForSelector('[data-testid="call-bar"]');
  // Install this same release at a second worker URL so the real activation
  // path runs, without publishing another client or waiting for a heartbeat.
  await page.waitForFunction(() => navigator.serviceWorker.controller);
  await page.evaluate(async () => { await navigator.serviceWorker.register("./sw.js?next", { scope: "./" }); });
  await page.waitForFunction(async () => (await navigator.serviceWorker.ready).waiting);
  await chat.prompt("Count from 1 to 500, one number per line.");
  await page.waitForFunction(() => document.querySelector('.is-assistant [data-testid="reply-text"]')?.textContent.length > 10);

  const dialogs = [];
  let onCall = true;
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.type());
    void (onCall ? dialog.dismiss() : dialog.accept());
  });
  await update();
  const explained = await toast("End the call", 3000);
  check("Update answers in the page and keeps the call", explained && dialogs.length === 0 && await page.$('[data-testid="call-bar"]'),
    `dialogs: ${dialogs.join(", ") || "none"}`);

  await page.click('[data-testid="call-end"]');
  await page.waitForSelector(input);
  await page.type(input, "keep my draft");
  onCall = false;
  dialogs.length = 0;
  await Promise.all([page.waitForNavigation({ waitUntil: "domcontentloaded" }), update()]);
  check("Update during a remote turn needs no blocking confirmation", chat.turning && dialogs.length === 0,
    `dialogs: ${dialogs.join(", ") || "none"}`);
  await page.waitForSelector(input);
  check("the update activated the waiting worker", await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL.endsWith("?next")));
  check("the draft survived the reload", await page.waitForFunction((selector) => document.querySelector(selector)?.value === "keep my draft", { timeout: 5000 }, input).catch(() => false));
});
