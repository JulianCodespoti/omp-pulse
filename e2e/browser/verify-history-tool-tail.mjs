#!/usr/bin/env node
// Ten parallel tools leave ten starts and ten results at the end of a chat.
// None draws a row without the call above them. Lose the second round trip:
// the opening page itself must show the conversation, on either transport.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { showSessionsList } from "../lib/chat-nav.mjs";
import { launchBrowser, startWebApp } from "../lib/env.mjs";
import { currentFormat } from "../lib/session-file.mjs";

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_SESSIONS: sessions, OMP_PULSE_TEST_TMP: tmp } = process.env;
if (!base || !token || !tmp || sessions !== join(tmp, "data", "omp", "sessions") || !/^http:\/\/127\.0\.0\.1:\d+$/.test(base) || new URL(base).port === "7682") {
  throw new Error("Run through e2e/run.sh against a throwaway daemon");
}

const title = "Parallel checks", prompt = "Check the ten folders";
const cwd = join(sessions, "-parallel"), id = "019ff400-0000-7000-0000-000000000ac1";
mkdirSync(cwd, { recursive: true });
const calls = Array.from({ length: 10 }, (_, i) => ({ type: "toolCall", id: `call_${i}`, name: "bash", arguments: { command: `echo ${i}` } }));
const text = (text) => [{ type: "text", text }];
const entries = currentFormat([
  { type: "session", id, cwd, title },
  ...Array.from({ length: 60 }, (_, i) => ({ type: "message", message: { role: i % 2 ? "assistant" : "user", content: text(`Earlier ${i}`) } })),
  { type: "message", message: { role: "user", content: text(prompt) } },
  { type: "message", message: { role: "assistant", content: calls, stopReason: "toolUse" } },
  ...calls.map(({ id }) => ({ type: "custom", customType: "tool_execution_start", data: { toolCallId: id } })),
  ...calls.map(({ id }) => ({ type: "message", message: { role: "toolResult", toolCallId: id, toolName: "bash", content: text(`Done ${id}`) } })),
].map((entry, i) => ({ id: i.toString(16).padStart(8, "0"), timestamp: new Date(Date.now() - 120_000 + i * 1000).toISOString(), ...entry })));
writeFileSync(join(cwd, `2026-09-01T00-00-00-000Z_${id}.jsonl`), entries.map((e) => JSON.stringify(e)).join("\n") + "\n");

const app = await startWebApp({ base });
const browser = await launchBrowser();
async function open(via) {
  const context = await browser.createBrowserContext();
  try {
    const page = await context.newPage();
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    if (via === "http") await page.evaluateOnNewDocument(() => {
      window.WebSocket = class extends WebSocket {
        constructor(url, protocols) {
          if (new URL(url, location.href).pathname === "/ws") throw new Error("socket unavailable");
          super(url, protocols);
        }
      };
    });
    let tails = 0, dropped = 0;
    await page.setRequestInterception(true);
    page.on("request", (req) => {
      const { pathname, searchParams } = new URL(req.url());
      if (pathname === "/api/history" && !searchParams.has("after")) {
        if (searchParams.has("before")) {
          dropped++;
          return req.abort("connectionreset");
        }
        tails++;
      }
      return req.continue();
    });
    await openPairedPage(page, app.url, token, { waitUntil: "domcontentloaded" });
    await showSessionsList(page);
    const row = await page.waitForFunction((title) => [...document.querySelectorAll('[data-testid="session-row"]')].find((el) => el.textContent.includes(title)), {}, title);
    await row.evaluate((el) => el.click());
    await page.waitForFunction(() => document.querySelector(".chat-scroll [data-entry-id]") || /tap to retry/i.test(document.querySelector(".chat-scroll")?.textContent ?? ""));
    const held = await page.evaluate((prompt) => {
      const rows = [...document.querySelectorAll(".chat-scroll [data-entry-id]")];
      return { rows: rows.length, prompts: rows.filter((row) => row.textContent.includes(prompt)).length };
    }, prompt);
    console.log(via, { ...held, tails, dropped });
    assert.equal(tails, via === "http" ? 1 : 0, "the intended transport delivered the opening page");
    return held.prompts;
  } finally {
    await context.close();
  }
}
try {
  assert.deepEqual([await open("socket"), await open("http")], [1, 1], "the latest prompt once on both devices, without a second read");
} finally {
  await browser.close();
  app.stop();
}
