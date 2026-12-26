#!/usr/bin/env node
// While an answer streamed in Side question, even the title and the first
// line climbed up the phone with every new line. Let a real reply wrap.
import { check, liveChat, phone, run } from "../lib/quiet-phone.mjs";
import { atRest } from "../lib/wait.mjs";

const sheet = '[data-testid="btw-sheet"]';
const thread = '[data-testid="btw-thread"]';
const copy = '[data-testid="btw-copy-answer"]';

async function painted(page) {
  return page.evaluate(({ sheet, thread }) => new Promise((resolve) => {
    const observer = new IntersectionObserver((entries) => {
      observer.disconnect();
      resolve(entries.map(({ boundingClientRect: rect, intersectionRect }) => ({
        y: Math.round(rect.top), visible: intersectionRect.height > 0,
      })));
    });
    observer.observe(document.querySelector(`${sheet} [data-testid="sheet-title-text"]`));
    for (const p of document.querySelectorAll(`${thread} p`)) observer.observe(p);
  }), { sheet, thread });
}

await run(async () => {
  const chat = await (await liveChat("Side question")).ready();
  const { page } = await phone("Side question", chat.path);
  await page.setViewport({ width: 411, height: 840, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true });
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text) => { window.copied = text; } } });
  });
  await atRest(page);
  await page.tap('[data-testid="composer-input"]');
  await page.keyboard.sendCharacter("/btw Count from 1 to 66, one number per line.");
  await atRest(page);
  await page.tap('[data-testid="composer-send-btn"]');
  // Wait for the panel, not atRest: every incoming word is fading in.
  await page.waitForFunction((sheet, thread) => document.querySelector(`${thread} p ~ div p`)?.textContent.includes("12")
    && !document.querySelector(sheet).getAnimations().some((a) => a.playState === "running"), {}, sheet, thread);
  const reading = await painted(page);
  check("the answer started and is still coming", reading.length === 3 && !(await page.$(copy)));
  await page.waitForSelector(copy, { visible: true });
  await atRest(page);
  const complete = await painted(page);
  await page.tap(copy);
  await page.waitForFunction(() => window.copied?.endsWith("66"));
  await atRest(page);
  const copied = await painted(page);
  for (const [i, part] of ["title", "question", "start of the answer"].entries()) {
    const points = [reading[i], complete[i], copied[i]];
    const positions = points.map((p) => p?.y);
    check(`the ${part} stays in place through the last line and Copy`, points.every((p) => p?.visible)
      && Math.max(...positions) - Math.min(...positions) <= 1, `${positions.join(", ")} px`);
  }
});
