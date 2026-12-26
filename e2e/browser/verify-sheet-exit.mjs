#!/usr/bin/env node
// At the start of sheet-out the phone used to draw just the handle and
// 'Result', hundreds of pixels below the heading that was under the finger.
import { check, liveChat, phone, run } from "../lib/quiet-phone.mjs";
import { atRest } from "../lib/wait.mjs";

// Sample the part that made it to the viewport, including the swipe offset.
function painted(panel) {
  return panel.evaluate((el) => new Promise((resolve) => {
    const observer = new IntersectionObserver(([{ intersectionRect }]) => {
      observer.disconnect();
      const title = el.querySelector('[data-testid="sheet-title-text"]');
      resolve({ title: title.textContent, top: title.getBoundingClientRect().top, visible: intersectionRect.height,
        rows: el.querySelectorAll('[data-testid="command-row"], [data-testid="model-item"], [data-testid="usage-details"] [data-slot="row"]').length });
    });
    observer.observe(el);
  }));
}

await run(async () => {
  const chat = await (await liveChat("Closing sheets")).ready();
  const { page } = await phone("Sheets", chat.path);
  await page.setViewport({ width: 411, height: 840, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    if (new URL(req.url()).pathname !== "/api/omp/usage") return void req.continue();
    void req.respond({ status: 200, contentType: "application/json", body: JSON.stringify({ plans: [] }) });
  });
  for (const how of ["Close", "Android Back", "Commands", "Escape"]) {
    await atRest(page);
    if (how === "Commands") {
      await page.tap('[data-testid="composer-plus-btn"]');
      await page.waitForSelector('[data-testid="composer-commands"]');
      await atRest(page);
      await page.tap('[data-testid="composer-commands"]');
      const search = await page.waitForSelector('[data-testid="command-palette"] input');
      await page.waitForFunction((el) => el.value === "/", {}, search);
      await atRest(page);
      await search.tap();
      await page.keyboard.type("usage");
      await page.waitForFunction(() => {
        const rows = [...document.querySelectorAll('[data-testid="command-palette"] [data-testid="command-row"]')];
        return rows.some((row) => row.textContent.trim().startsWith("/usage")) && rows.length < 10;
      });
    } else if (how === "Escape") {
      await page.tap('[data-testid="composer-input"]');
      const chip = '[data-testid="composer-card"] [data-testid="composer-model"]';
      await page.waitForSelector(chip, { visible: true });
      await atRest(page);
      await page.tap(chip);
      await page.waitForSelector('[data-testid="model-picker"] [data-testid="model-item"]');
    } else {
      await page.tap('header button[data-testid="composer-context"]');
      await page.waitForSelector('[data-testid="usage-limits"]');
      await page.waitForSelector('[data-testid="usage-details"] [data-slot="row"]');
    }
    await atRest(page);
    const panel = await page.waitForSelector("[data-sheet-panel][data-open]");
    // Hold the first exit frame so a slow test runner cannot miss the jump.
    await panel.evaluate((el) => { el.style.animationPlayState = "paused"; });
    if (how === "Android Back") await page.evaluate(() => {
      window.__ompNativeBack("start");
      window.__ompNativeBack("progress", 0.75);
    });
    const before = await painted(panel);
    if (how === "Android Back") await page.evaluate(() => window.__ompNativeBack("commit"));
    else if (how === "Escape") await page.keyboard.press("Escape");
    else await page.tap('[data-sheet-panel][data-open] [data-testid="sheet-close"]');
    await page.waitForSelector("[data-sheet-panel][data-closed]");
    // Filtering runs on a deferred copy. On close the input used to clear
    // one paint before the rows changed, even with sheet-out paused.
    if (how === "Commands") await atRest(page);
    const after = await painted(panel);
    const moved = Math.round(after.top - before.top);
    check(`${how}: ${before.title} slides away intact`, before.visible > 0 && Math.abs(after.visible - before.visible) < 1
      && Math.abs(moved) <= 1 && after.title === before.title && before.rows > 0 && after.rows === before.rows,
      `title moved ${moved} px, ${before.rows} rows to ${after.rows}`);
    await panel.evaluate((el) => { el.style.animationPlayState = "running"; });
    await page.waitForFunction((el) => !el.isConnected, {}, panel);
  }
});
