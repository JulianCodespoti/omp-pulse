#!/usr/bin/env node
// e2e/with-test-daemon.sh --scripted-model node scripts/ui/control-sends.mjs
// Compare recorder coverage, not model latency. Last two replies arrive with
// the page hidden and with a different chat on screen, respectively.
import { readRows } from "../telemetry/report.mjs";
import assert from "node:assert/strict";
import { join } from "node:path";
import { openPairedPage } from "../../e2e/lib/browser-pairing.mjs";
import { showSessionsList } from "../../e2e/lib/chat-nav.mjs";
import { launchBrowser } from "../../e2e/lib/env.mjs";
import { chatOn } from "../../e2e/lib/second-daemon.mjs";
import { readSessionEntries } from "../../e2e/lib/session-file.mjs";
import { atRest, until } from "../../e2e/lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: scratch,
  OMP_PULSE_TEST_SESSIONS: sessions, PI_CODING_AGENT_DIR: agent } = process.env;
assert(token && scratch && /^http:\/\/127\.0\.0\.1:\d+$/.test(base) && new URL(base).port !== "7682"
  && agent === join(scratch, "agent") && sessions === join(scratch, "data", "omp", "sessions"), "run through e2e/run.sh with the scripted model");
const titles = ["Across the bay", "At the station"], replies = ["We got there.", "We are waiting."];
const chats = titles.map((name, i) => chatOn({ sessions, scratch }, name, 2 + i, replies[i]));
const posts = [], errors = [], ids = new Set();
const input = '[data-testid="composer-input"]';
function saved(file) {
  return (readSessionEntries(file) ?? [])
    .filter(row => row.type === "message" && ["user", "assistant"].includes(row.message.role));
}
const browser = await launchBrowser();
async function phone() {
  const page = await (await browser.createBrowserContext()).newPage();
  await page.setViewport({ width: 393, height: 880, isMobile: true, hasTouch: true });
  page.on("request", r => {
    if (new URL(r.url()).pathname !== "/api/prompt" || r.method() !== "POST") return;
    const { commandId, sessionPath } = JSON.parse(r.postData());
    posts.push(chats.indexOf(sessionPath));
    ids.add(commandId);
  });
  page.on("pageerror", error => errors.push(error.name));
  await page.evaluateOnNewDocument(() => localStorage.setItem('omp-telemetry','1'));
  await openPairedPage(page, `${base}/app/#s=${encodeURIComponent(chats[0])}`, token, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('.chat-scroll [data-entry-id="a0000002"]');
  await atRest(page);
  return page;
}
async function switchTo(page, i) {
  await showSessionsList(page);
  const row = await page.waitForFunction(title => [...document.querySelectorAll('[data-testid="session-switcher"][data-open] [data-testid="session-row"]')]
    .find(item => item.textContent.includes(title)), {}, titles[i]);
  await row.evaluate(el => el.click());
  await page.waitForFunction(text => document.querySelector('.chat-scroll')?.textContent.includes(text), {}, replies[i]);
  await atRest(page);
}
async function send(page, word) {
  await page.click(input);
  await page.keyboard.sendCharacter(`Reply with exactly: ${word}`);
  const button = await page.waitForSelector('[data-testid="composer-send-btn"]:enabled');
  await button.evaluate(el => el.click());
  await page.waitForFunction(sel => document.querySelector(sel)?.value === "", {}, input);
}
try {
  for (const sessionPath of chats) {
    const rpc = async (command, params = {}) => {
      const response = await fetch(`${base}/api/rpc`, {
        method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ sessionPath, command, params }),
      });
      assert(response.ok, `${command}: ${response.status}`);
      const result = await response.json();
      assert(result.ok, command);
      return result.data;
    };
    await rpc("set_model", { provider: "pulsefixture", modelId: "scripted" });
    const { model } = await rpc("get_state");
    assert.equal(`${model.provider}/${model.id}`, "pulsefixture/scripted");
  }
  const dir = join(process.env.OMP_PULSE_TEST_STATE_DIR, "telemetry");
  assert.equal(dir, join(scratch, "state", "telemetry"));
  assert((await fetch(base + "/api/telemetry", {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: true }),
  })).ok);
  const sender = await phone();
  const other = await sender.browserContext().newPage();
  await sender.bringToFront();
  for (let i = 0; i < 10; i++) {
    const word = "GLASS" + (49 + i);
    if (i >= 8) {
      await sender.evaluate(() => {
        const orig = window.fetch;
        window.fetch = async (input, init) => {
          if (init?.method === "POST" && new URL(input.url ?? input, location.href).pathname === "/api/prompt") {
            await new Promise(resolve => { window.release = resolve; });
            window.fetch = orig;
          }
          return orig(input, init);
        };
      });
    }
    await send(sender, word);
    if (i >= 8) {
      await sender.waitForFunction(() => !!window.release);
      if (i === 8) {
        await other.bringToFront();
        await sender.waitForFunction(() => document.hidden, { polling: 100, timeout: 3000 });
      } else await switchTo(sender, 1);
      await sender.evaluate(() => { window.release(); window.release = null; });
    }
    await until("saved assistant", () => {
      const messages = saved(chats[0]);
      return messages.length >= (i + 2) * 2 && messages.at(-1)?.message.role === "assistant";
    }, { timeout: 18000 });
    if (i === 8) await sender.bringToFront();
    if (i === 9) await switchTo(sender, 0);
    await sender.waitForFunction(word => Array.from(document.querySelectorAll('.chat-scroll [data-testid=reply-text]'))
      .some(el => el.innerText.includes(word)), { timeout: 5000 }, word);
    await atRest(sender);
    console.error("reply rendered", i + 1);
  }
  await other.bringToFront();
  await until("recorder flushed after last send", () => readRows(dir).filter(r => r.k === "shown" && !r.shown).length >= 2
    && readRows(dir).filter(r => r.k === "send").length >= 10, { timeout: 12000 });
  const rows = readRows(dir).filter(r => r.src === "phone");
  assert.equal(ids.size, 10);
  assert.deepEqual(posts, Array(10).fill(0));
  assert.deepEqual(errors, []);
  const commands = Array.from(ids, id => rows.filter(r => r.k === "send.timing" && r.cmd === id)
    .map(({ stage, ms, eligible, foreground, returned, via }) => ({ stage, ms, eligible, foreground, returned, via })));
  const identified = rows.filter(r => r.release && r.daemonId && r.automated && r.surface).length;
  console.log(JSON.stringify({ rendered: ids.size, errors, identified, rows: rows.length, commands }, null, 2));
} finally { await browser.close(); }
