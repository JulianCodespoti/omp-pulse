#!/usr/bin/env node
// The chat already knows two recent projects when Chats slides in. Its
// shorter first page can hold only one of them. It isn't a project deletion.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { launchBrowser, startWebApp } from "../lib/env.mjs";
import { currentFormat } from "../lib/session-file.mjs";
import { atRest, until } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: tmp, OMP_PULSE_TEST_SESSIONS: sessions } = process.env;
if (!base || !token || !tmp || sessions !== join(tmp, "data", "omp", "sessions") || new URL(base).port === "7682") {
  throw new Error("Run through e2e/run.sh against a throwaway daemon");
}
const files = Array.from({ length: 26 }, (_, i) => {
  const cwd = join(sessions, i < 24 ? "shop" : "manuals");
  mkdirSync(cwd, { recursive: true });
  const id = `019ff500-0000-7000-0000-${String(i + 1).padStart(12, "0")}`;
  const timestamp = new Date(Date.now() - (i + 1) * 60_000).toISOString();
  const file = join(cwd, `2026-09-01T00-00-00-000Z_${id}.jsonl`);
  const entries = currentFormat([
    { type: "session", id, cwd, timestamp, title: `Receipt ${i}` },
    { type: "message", id: "a0000001", timestamp, message: { role: "user", content: "Check the total" } },
    { type: "message", id: "a0000002", timestamp, message: { role: "assistant", content: [{ type: "text", text: "- Total checked.\n- Discount applied." }], stopReason: "stop" } },
  ]);
  writeFileSync(file, entries.map(row => JSON.stringify(row)).join("\n") + "\n");
  return file;
});
const app = await startWebApp({ base });
const browser = await launchBrowser();
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 411, height: 840, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  await openPairedPage(page, `${app.url}#s=${encodeURIComponent(files[0])}`, token, { waitUntil: "domcontentloaded" });
  const list = '[data-testid="session-switcher"]';
  await page.waitForSelector('.chat-scroll li', { visible: true });
  await page.waitForFunction(selector => document.querySelectorAll(`${selector} [data-testid="switcher-project"]`).length === 2, {}, list);
  await atRest(page);
  // The first swipe reveals the mounted drawer before React knows it
  // is open. It needs a screen of chats, not the whole cached list.
  const countRows = () => page.$$eval(`${list} [data-testid="session-row"]`, rows => rows.length);
  const closed = await countRows();
  // Hold each page separately: the second can arrive just a frame after
  // the first and put the missing shortcut straight back.
  let first, older;
  await page.setRequestInterception(true);
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname === "/api/sessions") {
      if (!older && url.searchParams.has("cursor")) { older = request; return; }
      if (!first && url.searchParams.get("limit") === "12") { first = request; return; }
    }
    void request.continue();
  });
  const y = await page.$eval('.chat-scroll li', li => Math.round(li.getBoundingClientRect().top + li.clientHeight / 2));
  const swipe = await page.touchscreen.touchStart(72, y);
  for (const x of [104, 180, 256, 320]) await swipe.move(x, y);
  const held = await countRows();
  const visible = await page.$eval(`${list} [data-testid="session-row"]`, row => new Promise(resolve => {
    const observer = new IntersectionObserver(([frame]) => {
      observer.disconnect();
      resolve(frame.isIntersecting);
    });
    observer.observe(row);
  }));
  await swipe.end();
  await page.waitForSelector(`${list}[data-open]`);
  await atRest(page);
  const place = () => page.$eval(`${list} [data-testid="switcher-projects"]`, button => new Promise(resolve => {
    const observer = new IntersectionObserver(([frame]) => {
      observer.disconnect();
      resolve(frame.isIntersecting ? Math.round(frame.boundingClientRect.top) : null);
    });
    observer.observe(button);
  }));
  const rows = count => page.waitForFunction((selector, n) => document.querySelectorAll(`${selector} [data-testid="session-row"]`).length === n, {}, list, count);
  // A slow or offline open still offers the whole cache.
  await rows(files.length);
  console.log("Chat buttons while closed, under the finger, open:", closed, held, await countRows());
  assert.ok(visible, "the first chat is already there during the drag");
  assert.deepEqual([closed, held], [12, 12], "no second page to build before the first swipe");
  const before = await place();
  await (await until("the first drawer page", () => first)).continue();
  await rows(12);
  const during = await place();
  // In a short viewport the end of the list is not in sight yet.
  await page.$eval(`${list} [data-testid="session-load-more"]`, button => button.click());
  await (await until("the next drawer page", () => older)).continue();
  await rows(files.length);
  const after = await place();

  await checkProjectTitle(page, list, rows);
  console.log("All projects during the first swipe, first page, next page (px):", before, during, after);
  assert.ok(before !== null && before === during && during === after, "the two recent projects keep their places");

  // Chats and the project share a scroller. The project can be a long
  // way down when Back puts the project shortcuts back on screen.
  const scroll = top => page.$eval(`${list} [data-testid="switcher-sessions"]`, (group, y) => {
    group.parentElement.scrollTop = y;
    return group.parentElement.scrollTop;
  }, top);
  const project = `${list} [data-testid="switcher-project"]`;
  const back = `${list} [data-testid="switcher-clear-project"]`;
  const returned = [];
  for (const [how, start] of [["arrow", 73], ["Back", 0]]) {
    assert.equal(await scroll(start), start);
    const left = await place();
    await page.tap(project);
    await page.waitForSelector(back);
    await rows(24);
    await atRest(page);
    assert.ok(await scroll(488) > 300, "scrolled into the project's chats");
    await atRest(page);
    if (how === "arrow") await page.tap(back);
    else await page.goBack();
    await page.waitForSelector(project, { visible: true });
    const firstPaint = await place();
    await atRest(page);
    const settled = await place();
    console.log(`${how}: All projects before, on return, after refresh (px):`, left, firstPaint, settled);
    returned.push(left !== null && left === firstPaint && left === settled);
  }
  assert.ok(returned.every(Boolean), "back from a project returns to the same place in Chats");
} finally {
  await browser.close();
  app.stop();
}

async function checkProjectTitle(page, list, rows) {
  await page.tap(`${list} [data-testid="switcher-project"]`);
  await rows(24);
  await atRest(page);
  // Line the tenth receipt up with the letters of the project name.
  // It should be clipped, not showing through and taking the tap.
  const target = await page.$eval(list, panel => {
    const name = panel.querySelector("header h2").getBoundingClientRect();
    const row = panel.querySelectorAll('[data-testid="session-row"]')[9];
    const rect = row.getBoundingClientRect();
    const scroller = row.closest('[data-testid="switcher-sessions"]').parentElement;
    const y = name.top + name.height / 2;
    scroller.scrollBy(0, rect.top + rect.height / 2 - y);
    return { x: name.left + 15, y };
  });
  await atRest(page);
  const { hit, drawn } = await page.$eval(list, (panel, point) => new Promise(resolve => {
    const row = panel.querySelectorAll('[data-testid="session-row"]')[9];
    const observer = new IntersectionObserver(([frame]) => {
      observer.disconnect();
      const chat = document.elementFromPoint(point.x, point.y).closest('[data-testid="session-row"]');
      resolve({
        hit: chat?.querySelector('[data-testid="session-title"]')?.textContent ?? null,
        drawn: Math.round(frame.intersectionRect.height),
      });
    });
    observer.observe(row);
  }), target);
  await page.touchscreen.tap(target.x, target.y);
  await atRest(page);
  const stayed = !!(await page.$(`${list}[data-open] header h2`));
  console.log("Tap on project name:", { hit, drawn, stayed });
  assert.ok(stayed && hit === null && drawn === 0, "the project name is clear of chats and does not open one");
  await page.tap(`${list} [data-testid="switcher-clear-project"]`);
  await page.waitForSelector(`${list} [data-testid="switcher-project"]`);
}
