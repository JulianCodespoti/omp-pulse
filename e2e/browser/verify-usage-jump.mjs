#!/usr/bin/env node
// Session counts can beat the provider limits by a second. Don't paint them in
// a place the provider meters will take, or move them after a scroll to read them.
import { check, liveChat, phone, run } from "../lib/quiet-phone.mjs";
import { atRest, until } from "../lib/wait.mjs";

const plans = ["anthropic", "github-copilot", "kiro"].map((provider) => ({
  provider, notes: [], account: "test@example.org",
  limits: ["Hourly", "Weekly", "Monthly"].map((label) => ({ label, percent: 42, expires: false, notes: [] })),
}));

// Intersection geometry is the part of each row the phone actually showed.
function painted(page) {
  return page.evaluate(() => new Promise((resolve) => {
    const observer = new IntersectionObserver((entries) => {
      observer.disconnect();
      resolve(Object.fromEntries(entries.map(({ target, boundingClientRect, intersectionRect }) => [
        target.textContent, { top: boundingClientRect.top, visible: intersectionRect.height },
      ])));
    });
    for (const el of document.querySelectorAll('[data-testid="usage-summary"], [data-testid="usage-details"] [data-slot="row"]')) observer.observe(el);
  }));
}

await run(async () => {
  const chat = await (await liveChat("Usage")).ready();
  const { page } = await phone("Usage", chat.path);
  await page.setRequestInterception(true);
  const requests = [];
  page.on("request", (req) => {
    if (new URL(req.url()).pathname === "/api/omp/usage") requests.push(req);
    else void req.continue();
  });
  const ring = 'header button[data-testid="composer-context"]';
  await page.waitForSelector(ring, { visible: true });
  for (const [name, scroll, answer] of [["Opening Usage", false, plans], ["Reading counts", true, plans], ["No limits", true, []]]) {
    await atRest(page);
    await page.tap(ring);
    const request = await until("provider limits", () => requests.shift());
    await page.waitForSelector('[data-testid="usage-limits-loading"]');
    const row = '[data-testid="usage-details"] [data-slot="row"]';
    await page.waitForSelector(row);
    await atRest(page);
    if (scroll) {
      await page.$eval(row, (el) => el.scrollIntoView({ block: "start" }));
      await atRest(page);
    }
    const before = await painted(page);
    await request.respond({ status: 200, contentType: "application/json", body: JSON.stringify({ plans: answer }) });
    await page.waitForSelector('[data-testid="usage-limits"]');
    await atRest(page);
    const after = await painted(page);
    const visible = Object.keys(before).filter((text) => before[text].visible >= 1);
    const px = Math.max(...visible.map((text) => Math.abs((after[text]?.top ?? NaN) - before[text].top)));
    check(`${name}: what was visible stays put`, visible.length >= (scroll ? 2 : 1) && px <= 1,
      `${visible.length} visible, moved ${Math.round(px)} px`);
    check("every meter and count is there", (await page.$$('[data-testid="usage-limit"]')).length === answer.length * 3
      && Object.keys(after).length === Object.keys(before).length);
    await page.tap('[data-testid="command-result-sheet"] [data-testid="sheet-close"]');
    await page.waitForSelector('[data-testid="command-result-sheet"]', { hidden: true });
  }
});
