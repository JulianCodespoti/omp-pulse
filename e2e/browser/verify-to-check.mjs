#!/usr/bin/env node
// Finished work, checked from one list: a chat whose agent has finished waits
// under "To check" with its reply and the files it made. Approve takes it off
// (with a moment to take that back); Send back hands the agent what is wrong
// and the chat returns to the list once it has answered.
//
// Against a real daemon and a real omp child: approving is kept by the daemon,
// and the second finish comes from the agent's own turn. Runs under
// e2e/with-test-daemon.sh, scripted model. Exit code = number of failures.
// OMP_PULSE_SHOTS=<dir> also saves a picture of each step.

import { mkdirSync, mkdtempSync, writeFileSync } from "fs";
import { join } from "path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { chromium, loadPuppeteer, startWebApp } from "../lib/env.mjs";

const puppeteer = await loadPuppeteer();
const { OMP_PULSE_TEST_BASE: BASE, OMP_PULSE_TEST_TOKEN: TOKEN, OMP_PULSE_TEST_SESSIONS: SESSIONS, OMP_PULSE_TEST_TMP: SCRATCH, OMP_PULSE_SHOTS: SHOTS } = process.env;
if (!BASE || !TOKEN || !SESSIONS || !SCRATCH || BASE.includes("7682")) {
  console.error("run through e2e/with-test-daemon.sh");
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(ok ? `ok    ${name}` : `FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const api = async (path, body) => {
  const response = await fetch(`${BASE}/api/${path}`, {
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response.json();
};
const until = async (what, probe, ms = 20_000) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = await probe();
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`${what}: not within ${ms} ms`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

const CWD = join(mkdtempSync(`${SCRATCH}/to-check-`), "project");
mkdirSync(join(CWD, "out"), { recursive: true });
writeFileSync(join(CWD, "out", "berths.csv"), "berth,boats\nNorth,12\nSouth,9\n");
const STARTED = Date.now() - 60_000;
const DIR = `${SESSIONS}/-tmp-verify-to-check`;
mkdirSync(DIR, { recursive: true });
const chat = (n, title, text) => {
  const id = `019ff400-0000-7000-0000-0000000007c${n}`;
  const at = (offset) => new Date(STARTED + offset).toISOString();
  const path = `${DIR}/2026-08-21T02-00-00-000Z_${id}.jsonl`;
  writeFileSync(path, `${[
    { type: "session", id, cwd: CWD, title },
    { id: `u-${n}`, type: "message", timestamp: at(0), message: { role: "user", content: [{ type: "text", text: "Count the berths." }] } },
    { id: `a-${n}`, parentId: `u-${n}`, type: "message", timestamp: at(1000), message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] } },
  ].map((line) => JSON.stringify(line)).join("\n")}\n`);
  return path;
};
const LONG = Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1} of what was done about the berths.`).join("\n\n");
const berths = chat(1, "Berth count", "Counted **21 boats**. The figures are in `out/berths.csv`.");
const long = chat(2, "Long report", LONG);
const finished = async (session, title, body) => {
  await api("debug/notify", { session, title, body });
  await until(`${title} recorded`, async () => (await api("notifications")).notifications.some((n) => n.sessionPath === session && n.body === body));
};
await finished(long, "Long report", "Long report done");
await finished(berths, "Berth count", "Counted 21 boats.");
const waiting = async (session) => (await api("notifications")).notifications.filter((n) => n.sessionPath === session && n.toCheck).length;

const web = await startWebApp({ base: BASE, port: 5417 });
const browser = await puppeteer.launch({ executablePath: chromium(), headless: "new", args: ["--no-sandbox"] });
const page = await browser.newPage();
await page.setViewport({ width: 393, height: 852, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
const errors = [];
page.on("pageerror", (error) => errors.push(String(error)));
const card = (session) => `[data-testid="check-card"][data-session="${session}"]`;
const shoot = async (name) => { if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: join(SHOTS, `${name}.png`) }); } };
const text = (selector) => page.$eval(selector, (element) => element.textContent);
const gone = (selector) => page.waitForFunction((s) => !document.querySelector(s), { timeout: 10_000 }, selector);
/** Tap once it is under the finger: a notice stands over the top card for the seconds it lasts. */
const tap = async (selector) => {
  await page.waitForFunction((s) => {
    const element = document.querySelector(s), box = element?.getBoundingClientRect();
    return !!box && element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
  }, { timeout: 15_000 }, selector);
  await page.tap(selector);
};
/** The layer slides in: a tap before it rests lands on what was there. */
const settled = () => page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running" || a.effect?.getTiming().iterations === Infinity), { timeout: 5_000 });

try {
  await openPairedPage(page, web.url, TOKEN);
  await page.waitForSelector('[data-testid="to-check-count"]', { timeout: 30_000 });
  check("the tab counts the chats with finished work", (await text('[data-testid="to-check-count"]')) === "2", await text('[data-testid="to-check-count"]'));
  await tap('[data-testid="tab-to-check"]');
  await page.waitForSelector(`${card(berths)} [data-testid="made-file"]`, { timeout: 15_000 });
  await settled();
  const order = await page.$$eval('[data-testid="check-card"]', (cards) => cards.map((element) => element.dataset.session));
  check("the newest finish is first", order[0] === berths && order[1] === long, order.join(" "));
  check("a card shows the whole reply, formatted", (await text(`${card(berths)} [data-testid="check-reply"]`)).startsWith("Counted 21 boats. The figures"));
  check("a card says what was asked", (await text(`${card(berths)} [data-testid="check-asked"]`)) === "Count the berths.");
  check("a card lists the file the turn made", (await text(`${card(berths)} [data-testid="made-file"]`)).includes("berths.csv"));
  await shoot("1-list");

  await tap(`${card(berths)} [data-testid="made-file"]`);
  await page.waitForFunction(() => /North/.test(document.querySelector('[data-testid="sheet-grid"]')?.textContent ?? ""), { timeout: 15_000 });
  check("a tap opens the file here", true);
  await settled();
  await page.keyboard.press("Escape");
  await gone('[data-testid="sheet-grid"]');
  await settled();
  check("closing it returns to the list", await page.$(card(berths)) !== null);

  await page.$eval(card(long), (element) => element.scrollIntoView({ block: "start" }));
  await page.waitForSelector(`${card(long)} [data-testid="check-reply-all"]`, { timeout: 10_000 });
  const height = () => page.$eval(`${card(long)} [data-testid="check-reply"]`, (element) => element.clientHeight);
  const short = await height();
  await tap(`${card(long)} [data-testid="check-reply-all"]`);
  check("a long reply is cut short until it is asked for", short < 300 && (await height()) > short * 2, `${short}`);

  await page.$eval(card(berths), (element) => element.scrollIntoView({ block: "center" }));
  await tap(`${card(berths)} [data-testid="check-approve"]`);
  await gone(card(berths));
  await shoot("2-approved");
  check("approving can be taken back: the computer has not been told", (await waiting(berths)) === 1);
  const undo = await page.waitForSelector("xpath///button[normalize-space()='Undo']", { timeout: 5_000 });
  await undo.tap();
  await page.waitForSelector(card(berths), { timeout: 5_000 });
  check("Undo puts the card back", true);
  await tap(`${card(berths)} [data-testid="check-approve"]`);
  await gone(card(berths));
  await until("the approval on the computer", async () => (await waiting(berths)) === 0, 15_000);
  check("the computer keeps the approval", true);

  await page.$eval(card(long), (element) => element.scrollIntoView({ block: "end" }));
  await tap(`${card(long)} [data-testid="check-send-back"]`);
  await page.waitForSelector('[data-testid="check-reply-input"]');
  await page.type('[data-testid="check-reply-input"]', "Too long. Reply with exactly: rowan");
  check("the form opens in view, below a long reply", await page.$eval('[data-testid="check-reply-send"]', (button) => button.getBoundingClientRect().bottom <= innerHeight));
  await shoot("3-send-back");
  await tap('[data-testid="check-reply-send"]');
  await gone(card(long));
  await page.waitForSelector('[data-testid="to-check-empty"]', { timeout: 5_000 });
  check("sent back, it is the agent's turn and the list is empty", true);
  await shoot("4-empty");
  await page.waitForFunction((s) => document.querySelector(`${s} [data-testid="check-reply"]`)?.textContent.trim() === "rowan", { timeout: 60_000 }, card(long));
  check("the agent's new answer brings the chat back", true);

  await tap(`${card(long)} [data-testid="check-open"]`);
  await gone('[data-testid="to-check"]');
  check("a card opens its chat", await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="reply-text"]')].some((element) => element.textContent.includes("rowan")), { timeout: 15_000 }).then(() => true, () => false));
  await settled();
  await until("read and only answered", async () => (await waiting(long)) === 0, 20_000);
  check("an answer that made nothing is checked by reading it", true);
  check("nothing threw", errors.length === 0, errors.join(" | "));
} catch (error) {
  check("finished", false, `${error.stack ?? error} ${errors.join(" | ")}`);
  await shoot("failed");
} finally {
  await browser.close();
  web.stop();
}
process.exit(failures);
