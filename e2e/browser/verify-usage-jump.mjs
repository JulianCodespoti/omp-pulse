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
function painted(page, selector = '[data-testid="usage-summary"], [data-testid="usage-details"] [data-slot="row"]') {
  return page.evaluate((selector) => new Promise((resolve) => {
    const observer = new IntersectionObserver((entries) => {
      observer.disconnect();
      resolve(Object.fromEntries(entries.map(({ target, boundingClientRect, intersectionRect }) => [
        target.textContent, { top: boundingClientRect.top, visible: intersectionRect.height },
      ])));
    });
    const rows = document.querySelectorAll(selector);
    if (!rows.length) resolve({});
    for (const el of rows) observer.observe(el);
  }), selector);
}

await run(async () => {
  const chat = await (await liveChat("Usage")).ready();
  const { page } = await phone("Usage", chat.path);
  await page.setRequestInterception(true);
  const requests = [], counts = [];
  let holdCounts = false;
  page.on("request", (req) => {
    if (new URL(req.url()).pathname === "/api/omp/usage") requests.push(req);
    else if (holdCounts && new URL(req.url()).pathname === "/api/rpc" && JSON.parse(req.postData() ?? "{}").command === "get_session_stats") counts.push(req);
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

  // Both lookups can time out together. A much shorter report pulled the
  // title, Close and the summary down the screen, then up again on Retry.
  await page.setViewport({ ...page.viewport(), width: 411, height: 840 });
  holdCounts = true;
  const timeout = { status: 504, contentType: "application/json", body: JSON.stringify({ error: "timeout" }) };
  const sheet = '[data-testid="command-result-sheet"]';
  const heading = async () => {
    await atRest(page);
    return (await painted(page, `${sheet} [data-testid="sheet-title-text"]`)).Usage.top;
  };
  for (const order of [["limits", "details"], ["details", "limits"]]) {
    await atRest(page);
    await page.tap(ring);
    const waiting = {
      limits: await until("provider limits", () => requests.shift()),
      details: await until("counts", () => counts.shift()),
    };
    await page.waitForSelector('[data-testid="usage-details-loading"]');
    const tops = [await heading()];
    for (const part of order) {
      await waiting[part].respond(timeout);
      await page.waitForSelector(`[data-testid="usage-${part}-error"]`);
      tops.push(await heading());
    }
    const retry = '[data-testid="usage-limits-error"] [data-slot="notice"] button';
    const visible = await painted(page, `${retry}, [data-testid="usage-details-error"]`);
    check("both failures fit, with Retry in reach", Object.keys(visible).length === 2 && visible.Retry?.visible > 0 && Object.values(visible).every((box) => box.visible > 0),
      `visible heights ${Object.values(visible).map((box) => Math.round(box.visible)).join(", ")} px`);
    await page.tap(retry);
    const again = await until("another plan request", () => requests.shift());
    await page.waitForSelector('[data-testid="usage-limits-loading"]');
    tops.push(await heading());
    await again.respond({ status: 200, contentType: "application/json", body: JSON.stringify({ plans: [] }) });
    await page.waitForSelector('[data-testid="usage-limits"]');
    tops.push(await heading());
    check(`${order[0]} failed first: Usage stays put through Retry`, Math.max(...tops) - Math.min(...tops) <= 1,
      `title at ${tops.map(Math.round).join(" > ")} px`);
    check("Retry changed the limits only", !!(await page.$('[data-testid="usage-details-error"]')) && counts.length === 0);
    await page.tap(`${sheet} [data-testid="sheet-close"]`);
    await page.waitForSelector(sheet, { hidden: true });
  }
});
