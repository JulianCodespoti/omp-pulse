#!/usr/bin/env node
// Changing the view of a reply must not take the switch out from under the reader.
import { mkdirSync, writeFileSync } from "node:fs";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { launchBrowser, startWebApp } from "../lib/env.mjs";
import { currentFormat } from "../lib/session-file.mjs";
import { atRest } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_SESSIONS: sessions, OMP_PULSE_TEST_TMP: tmp } = process.env;
if (!base || !token || !sessions || !tmp || base.includes("7682")) throw new Error("run through e2e/with-test-daemon.sh");

const cwd = `${tmp}/views`, dir = `${sessions}/-tmp-views`;
mkdirSync(cwd, { recursive: true });
mkdirSync(dir, { recursive: true });
const id = "019ff400-0000-7000-0000-00000000c472", timestamp = new Date(Date.now() - 60_000).toISOString();
const file = `${dir}/${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`;
// A note the bars cannot show makes Table open first. The writing on both sides
// lets the reader put any part of the table at the reading line.
const prose = "We timed each step separately and ran the full batch again.\n\n".repeat(16);
const reply = [prose, "| Step | Time | Note |", "| --- | ---: | --- |",
  ...Array.from({ length: 10 }, (_, i) => `| Task ${i} | ${i + 1} ms | second pass |`), "", prose,
  ":::tab Brief", "Ten tasks.", ":::", "", ":::tab Full", prose, ":::",
].join("\n");
writeFileSync(file, currentFormat([
  { type: "session", id, timestamp, cwd, title: "Table and chart" },
  { type: "message", id: "u", timestamp, message: { role: "user", content: [{ type: "text", text: "Show timings" }] } },
  { type: "message", id: "a", timestamp, message: { role: "assistant", content: [{ type: "text", text: reply }] } },
]).map((row) => JSON.stringify(row)).join("\n") + "\n");

const web = await startWebApp({ base });
const browser = await launchBrowser();
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 411, height: 840, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  await openPairedPage(page, `${web.url}#s=${encodeURIComponent(file)}`, token, { waitUntil: "domcontentloaded" });
  const table = '[data-testid="table-view"]', tabs = '[data-rich="tabs"] [role="tablist"]';
  await page.waitForSelector(`${table} [data-value="table"][aria-checked="true"]`);
  await page.waitForSelector(tabs, { visible: true });
  await atRest(page);

  async function change(name, group, choice, centre, key) {
    if (centre) {
      await page.$eval(group, (bar, centre) => {
        const chat = bar.closest(".chat-scroll"), box = bar.getBoundingClientRect();
        const deltaY = box.top + box.height / 2 - centre;
        chat.dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true }));
        chat.scrollTop += deltaY;
      }, centre);
      await atRest(page);
    }
    if (key) await page.focus(`${group} [aria-checked="true"]`);
    // As in lib/painted.mjs, measure after the browser and viewport have had
    // their chance to put it right, not halfway through a layout.
    await page.$eval(group, (bar) => {
      const top = bar.getBoundingClientRect().top, moves = [];
      let frame;
      function watch() {
        const observer = new IntersectionObserver(([seen]) => {
          observer.disconnect();
          moves.push(Math.abs(seen.boundingClientRect.top - top));
        });
        observer.observe(bar);
        frame = requestAnimationFrame(watch);
      }
      watch();
      window.finishWatch = () => { cancelAnimationFrame(frame); return Math.max(...moves); };
    });
    const button = `${group} ${choice}`;
    if (key) await page.keyboard.press(key);
    else await page.tap(button);
    await page.waitForSelector(`${button}:is([aria-checked=true],[aria-selected=true])`);
    await atRest(page);
    const px = await page.evaluate(() => window.finishWatch());
    const ok = Number.isFinite(px) && px <= 1;
    console.log(`${ok ? "ok  " : "FAIL"}  ${name} stays put — moved ${Math.round(px)} px`);
    if (!ok) process.exitCode = 1;
  }
  await change("Tabs at the live edge", tabs, '[role="tab"]:last-child');
  await change("Chart", table, '[data-value="chart"]', 260);
  await change("Table after scrolling", table, '[data-value="table"]', 428);
  await change("Chart by keyboard", table, '[data-value="chart"]', 160, "ArrowLeft");
} finally {
  await browser.close();
  web.stop();
}
