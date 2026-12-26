#!/usr/bin/env node
// An explicit Update with a turn on the computer must not stop the page in
// beforeunload. The phone recorded 1121 ms in ServiceWorker.onstatechange:
// the activation promise resumes the reload in that same task. A call, unlike
// the turn, would be lost on reload. Never grant a real microphone or call out.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { atRest, until } from "../lib/wait.mjs";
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
  // A counted reply could finish before the browser's update check. Hold
  // the turn in a real tool until this viewer has returned from the reload.
  const gate = join(process.env.OMP_PULSE_TEST_TMP, "update-finished");
  await chat.prompt(`Use the bash tool to run \`touch "${gate}.started"; until [ -e "${gate}" ]; do sleep 0.1; done\``);
  try {
    await until("the turn is in the tool", () => chat.turning && existsSync(`${gate}.started`), { timeout: 60_000 });
    await atRest(page);
    const dialogs = [], dismissed = Promise.withResolvers();
    let onCall = true;
    page.on("dialog", async (dialog) => {
      dialogs.push(dialog.type());
      if (onCall) {
        await dialog.dismiss();
        dismissed.resolve(false);
      } else await dialog.accept();
    });
    await update();
    const explained = await Promise.race([toast("End the call", 60_000), dismissed.promise]);
    check("Update answers in the page and keeps the call", explained && dialogs.length === 0 && await page.$('[data-testid="call-bar"]'),
      `dialogs: ${dialogs.join(", ") || "none"}`);

    await page.click('[data-testid="call-end"]');
    await page.waitForSelector(input);
    await page.type(input, "keep my draft");
    onCall = false;
    dialogs.length = 0;
    await Promise.all([page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 90_000 }), update()]);
    check("the turn is still running after reload", chat.turning);
    check("Update during a remote turn needs no blocking confirmation", dialogs.length === 0,
      `dialogs: ${dialogs.join(", ") || "none"}`);
    await page.waitForSelector(input);
    check("the update activated the waiting worker", await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL.endsWith("?next")));
    check("the draft survived the reload", await page.waitForFunction((selector) => document.querySelector(selector)?.value === "keep my draft", { timeout: 5000 }, input).catch(() => false));
  } finally {
    writeFileSync(gate, "");
  }
});
