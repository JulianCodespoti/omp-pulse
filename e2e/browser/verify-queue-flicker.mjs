#!/usr/bin/env node
// The transcript can show the prompt before Android's next outbox change
// notification. The other copy's status must not shove the conversation up.
import assert from "node:assert/strict";
import { check, liveChat, phone, run } from "../lib/quiet-phone.mjs";
import { atRest } from "../lib/wait.mjs";

await run(async () => {
  const chat = await liveChat("Reply before the next outbox change");
  const { page } = await phone("sender", chat.path);
  const errors = [];
  page.on("pageerror", error => errors.push(error.name));
  // NativeOutbox.ChangeSignal delivers the first hint immediately, then
  // coalesces changes. Release the next one after a paint, not by a timer.
  await page.evaluateOnNewDocument(() => {
    window.OmpNative = { senderRequired: () => true, fontScale: () => 0.85 };
    window.Capacitor = { Plugins: { OmpNotify: { setToken: async () => ({ ok: true }) } } };
    window.OmpOutbox = { postMessage(raw) {
      const { id, op, command } = JSON.parse(raw);
      if (op === "enqueue") {
        const { commandId, sessionPath, text } = command;
        window.saved = { id: commandId, commandId, sessionPath, text, imageCount: 0, imageBytes: 0,
          droppedImages: false, state: "saved", createdAt: Date.now(), updatedAt: Date.now() };
      }
      const value = op === "list" ? (window.saved ? [window.saved] : []) : op === "wake" ? null : window.saved;
      queueMicrotask(() => window.OmpOutbox.onmessage({ data: JSON.stringify({ id, ok: true, value, changeEvents: true }) }));
    } };
  });
  const viewport = { width: 411, height: 840, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true };
  await page.setViewport(viewport);
  await page.reload({ waitUntil: "domcontentloaded" });
  const editor = '[data-testid="composer-input"]';
  await page.waitForSelector(editor, { visible: true });
  await atRest(page);
  await page.tap(editor);
  await page.setViewport({ ...viewport, height: 444 });
  const prompt = "Count from 1 to 400 in order.";
  await page.keyboard.sendCharacter(prompt);
  await page.waitForSelector('[data-testid="composer-send-btn"]:not(:disabled)', { visible: true });
  await page.tap('[data-testid="composer-send-btn"]');
  await page.waitForFunction(() => window.saved);
  const { commandId, sessionPath, text } = await page.evaluate(() => window.saved);
  assert.equal(sessionPath, chat.path);
  assert.equal(text, prompt);
  const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token } = process.env;
  const response = await fetch(`${base}/api/prompt`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ sessionPath, commandId, text }),
  });
  const { receipt } = await response.json();
  assert.equal(receipt?.commandId, commandId);
  const queue = '[data-testid="queued-message"]';
  await page.waitForSelector('[data-testid="send-mode"]', { visible: true });
  await page.waitForSelector(`${queue} summary`, { visible: true });
  const top = () => page.$eval(".composer-dock", dock => new Promise(resolve => {
    const observer = new IntersectionObserver(([entry]) => {
      observer.disconnect();
      resolve(Math.round(entry.boundingClientRect.top));
    });
    observer.observe(dock);
  }));
  const pending = await top();
  check("the phone still shows its own status", await page.$eval(`${queue} [role=status]`, node =>
    node.innerText.includes("Saved") && node.getBoundingClientRect().height > 0));
  await page.tap(`${queue} summary`);
  await atRest(page);
  const opened = await page.$eval(`${queue} details`, details => details.open);
  check("the saved message and its actions are reachable", opened && await page.$eval(queue, (row, words) =>
    row.innerText.includes(words) && row.innerText.includes("Try again") && ["Edit", "Discard message"].every(label => {
      const button = row.querySelector(`button[aria-label="${label}"]`);
      const r = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }), prompt));
  if (opened) await page.tap(`${queue} summary`);
  if (!await page.$eval(editor, node => node === document.activeElement)) await page.tap(editor);
  await page.waitForSelector('[data-testid="send-mode"]', { visible: true });
  await atRest(page);
  const closed = await top();
  await page.evaluate(receipt => {
    Object.assign(window.saved, { receipt, state: receipt.state, updatedAt: Date.now() });
    window.OmpOutbox.onmessage({ data: JSON.stringify({ event: "outbox-changed" }) });
  }, receipt);
  await page.waitForSelector(queue, { hidden: true });
  const delivered = await top();
  check("the same chat stays clear of the editor until the receipt",
    [pending, closed].every(y => Math.abs(y - delivered) <= 1), `top at ${pending}, ${closed}, ${delivered} px`);
  check("no page errors", errors.length === 0, errors.join(", "));
});
