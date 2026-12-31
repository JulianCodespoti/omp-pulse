#!/usr/bin/env node
// Further back than a search can page from the newest reply. A return to
// words already read shouldn't depend on how many calls the agent made.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { showSessionsList } from "../lib/chat-nav.mjs";
import { launchBrowser, startWebApp } from "../lib/env.mjs";
import { currentFormat } from "../lib/session-file.mjs";
import { atRest, until } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: tmp, OMP_PULSE_TEST_SESSIONS: sessions } = process.env;
if (!base || !token || !tmp || sessions !== join(tmp, "data", "omp", "sessions") || new URL(base).port === "7682") {
  throw new Error("Run through e2e/run.sh against a throwaway daemon");
}
const cwd = join(sessions, "rail");
mkdirSync(cwd, { recursive: true });
const start = Date.now() - 8 * 60 * 60_000;
const text = text => ({ type: "text", text });
function chat(id, title, turns, calls) {
  const path = join(cwd, `2026-09-01T00-00-00-000Z_${id}.jsonl`);
  const rows = [{ type: "session", id, cwd, timestamp: new Date(start).toISOString(), title }];
  function add(id, message) {
    const timestamp = new Date(start + rows.length * 5000).toISOString();
    rows.push({ type: "message", id, timestamp, message });
  }
  for (let i = 1; i <= turns; i++) {
    add(`q${i}`, { role: "user", content: [text(`${title} station ${i}`)] });
    for (let j = 0; j < calls; j++) {
      const id = `stop-${i}-${j}`;
      add(id, { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command: `echo ${id}` } }] });
      add(`out-${id}`, { role: "toolResult", toolCallId: id, toolName: "bash", content: [text(`Checked ${id}`)] });
    }
    add(`a${i}`, { role: "assistant", stopReason: "stop", content: [text(`${title} report ${i}. The station is open in both directions. The last train leaves for the city at midnight.`)] });
  }
  writeFileSync(path, currentFormat(rows).map(row => JSON.stringify(row)).join("\n") + "\n");
  return path;
}
const night = chat("019ff500-0000-7000-0000-000000000081", "Night line", 48, 56);
chat("019ff500-0000-7000-0000-000000000082", "West loop", 5, 0);
const app = await startWebApp({ base });
const browser = await launchBrowser();
try {
  const page = await browser.newPage();
  const errors = [];
  let reads = 0;
  page.on("pageerror", e => errors.push(String(e)));
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname === "/api/history" && url.searchParams.has("before")) reads++;
  });
  await page.setViewport({ width: 411, height: 840, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  const shown = title => page.waitForFunction(name => {
    const el = document.querySelector(".chat-scroll");
    return el?.textContent.includes(name) && getComputedStyle(el).opacity === "1" && !document.querySelector("[data-testid=session-switcher][data-open]");
  }, {}, title);
  async function choose(title) {
    await showSessionsList(page);
    await atRest(page);
    const row = await page.waitForFunction(name => Array.from(document.querySelectorAll("[data-testid=session-row]"))
      .find(el => el.textContent.includes(name)), {}, title);
    await row.asElement().tap();
    await shown(title);
    await atRest(page);
  }
  await openPairedPage(page, `${app.url}#s=${encodeURIComponent(night)}`, token, { waitUntil: "domcontentloaded" });
  await shown("Night line");
  const target = '.chat-scroll [data-entry-id="a7"]';
  await page.mouse.move(185, 410);
  // A wheel event can still be in flight when station seven first appears.
  // Keep steering towards it even if that event takes it out of the window.
  // Other rows can still change height when the words here are steady.
  const before = await until("station seven centred, over 4,600 entries ago", async () => {
    const place = await page.evaluate(async selector => {
      const scroller = document.querySelector(".chat-scroll");
      let first;
      for (let i = 0; i < 6; i++) {
        await new Promise(requestAnimationFrame);
        const row = document.querySelector(selector);
        if (!row) {
          const latest = Array.from(scroller.querySelectorAll("[data-entry-id]"))
            .map(el => /^[aq](\d+)$/.exec(el.dataset.entryId)?.[1]).filter(Boolean).at(-1);
          const direction = latest && Number(latest) <= 7 ? 1 : -1;
          return { wheel: direction * scroller.clientHeight };
        }
        const { top, height } = row.getBoundingClientRect();
        const middle = scroller.getBoundingClientRect().top + scroller.clientHeight / 2;
        const delta = top + height / 2 - middle;
        if (Math.abs(delta) > 2) return { wheel: Math.round(delta) };
        first ??= top;
        if (Math.abs(first - top) > 1) return {};
      }
      return { top: first };
    }, target);
    if (place.wheel) await page.mouse.wheel({ deltaY: place.wheel });
    return place.top;
  }, { timeout: 35_000, every: 75 });
  await choose("West loop");
  appendFileSync(night, JSON.stringify({
    type: "message", id: "arrived", parentId: "a48", timestamp: new Date().toISOString(),
    message: { role: "assistant", content: [text("The last train has arrived.")] },
  }) + "\n");
  reads = 0;
  await choose("Night line");
  // As in verify-switch-landing, follow the row through layout, including
  // the page from the computer. A rounded scrollTop can cost a pixel on
  // either visit. A row that drops out even for one frame fails.
  const drift = await page.evaluate(async (selector, top) => {
    let worst = 0;
    for (let i = 0; i < 36; i++) {
      await new Promise(requestAnimationFrame);
      const row = document.querySelector(selector);
      if (!row) return null;
      worst = Math.max(worst, Math.abs(row.getBoundingClientRect().top - top));
    }
    return worst;
  }, target, before);
  console.log({ before, drift, backwardReads: reads });
  assert.ok(drift !== null && drift <= 2, "back to the same line at the same offset");
  assert.ok(reads <= 1, "no walk through the night on return");
  await page.tap("[data-testid=jump-next]");
  await page.waitForFunction(() => document.querySelector(".chat-scroll")?.textContent.includes("The last train has arrived.") &&
    document.querySelector("[data-testid=jump-next][aria-hidden=true]"));
  console.log("Jump to latest reached the arrival while away");
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  app.stop();
}
