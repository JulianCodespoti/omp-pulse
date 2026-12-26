#!/usr/bin/env node
// A rewrite that looks exactly like an append to the watcher. Two replies end
// alike, and shortening tool output puts a different reply at the old offset.
// Keep the verification read back while we check what the socket alone showed.
import assert from "node:assert/strict";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openPairedPage } from "../lib/browser-pairing.mjs";
import { launchBrowser } from "../lib/env.mjs";
import { currentFormat } from "../lib/session-file.mjs";
import { atRest, until } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_SESSIONS: sessions, OMP_PULSE_TEST_TMP: tmp } = process.env;
if (!base || !token || !tmp || sessions !== join(tmp, "data", "omp", "sessions") || !/^http:\/\/127\.0\.0\.1:\d+$/.test(base) || new URL(base).port === "7682") {
  throw new Error("Run through e2e/run.sh against a throwaway daemon");
}
const cwd = join(sessions, "-pruned"), id = "019ff400-0000-7000-0000-000000000ac3";
mkdirSync(cwd, { recursive: true });
const file = join(cwd, `2026-09-01T00-00-00-000Z_${id}.jsonl`);
const start = Date.now() - 120_000;
const text = text => [{ type: "text", text }];
function history(count, size) {
  // The id of the parent precedes the message body, as in omp's file.
  return currentFormat([
    { type: "session", id, cwd, title: "Pruned output" },
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "long", name: "bash", arguments: { command: "ls" } }] } },
    { type: "message", message: { role: "toolResult", toolCallId: "long", toolName: "bash", content: text("x".repeat(size)) } },
    ...Array.from({ length: count }, (_, i) => ({ type: "message", message: {
      role: i % 2 ? "assistant" : "user", content: text(`Step ${i}. ` + (i % 2 ? "Nothing to report. ".repeat(6) : "")),
    } })),
  ].map((entry, i) => ({ id: i.toString(16).padStart(8, "0"), parentId: undefined, timestamp: new Date(start + i * 1000).toISOString(), ...entry })))
    .map(line => JSON.stringify(line) + "\n").join("");
}
const old = history(2, history(4, 0).length - history(2, 0).length);
const next = history(6, 0);
assert.equal(old.length, history(4, 0).length);
assert.equal(old.slice(-64), next.slice(old.length - 64, old.length));
writeFileSync(file, old);
const steps = page => page.$$eval('.chat-scroll [data-testid="chat-message"]', rows => rows.flatMap(row => {
  const n = row.textContent.match(/Step (\d+)\./);
  return n ? [Number(n[1])] : [];
}));
const browser = await launchBrowser();
async function open(last) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await openPairedPage(page, `${base}/app/#s=${encodeURIComponent(file)}`, token, { waitUntil: "domcontentloaded" });
  await until(`step ${last}`, async () => (await steps(page)).at(-1) === last);
  await atRest(page);
  return page;
}
try {
  const warm = await open(1);
  const reads = [];
  let hold = true;
  await warm.setRequestInterception(true);
  warm.on("request", req => {
    if (hold && new URL(req.url()).pathname === "/api/history") reads.push(req);
    else return req.continue();
  });
  writeFileSync(file + ".new", next);
  renameSync(file + ".new", file);
  await until("the phone to read after a gap or branch change", () => reads.length);
  await atRest(warm);
  const during = await steps(warm);
  const after = new URL(reads[0].url()).searchParams.get("id");
  hold = false;
  await Promise.all(reads.map(req => req.continue()));
  await until("the last reply on the first phone", async () => (await steps(warm)).at(-1) === 5);
  const recovered = await steps(warm);
  const cold = await steps(await open(5));
  console.log({ during, after, recovered, cold });
  assert.deepEqual(during, [0, 1], "the later reply cannot erase its predecessors while the phone fills the gap");
  assert.equal(after, "00000004", "read from the last known id, not just the byte offset");
  assert.deepEqual(cold, [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(recovered, cold, "both phones see all six messages once, in order");
} finally {
  await browser.close();
}
