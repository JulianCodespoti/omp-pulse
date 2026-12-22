import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { analyse, parseSince, readRows } from "./report.mjs";

const T = Date.parse("2026-12-22T09:00:00Z");
let n = 0;
const phone = (s, k, fields = {}, run = "r1") => ({ t: T + s * 1000, src: "phone", run, n: n++, k, chat: "c1", ...fields });
const daemon = (s, k, fields = {}) => ({ t: T + s * 1000, src: "daemon", k, chat: "c1", ...fields });
const titles = (rows) => analyse(rows).problems.map((problem) => problem.title);

test("a resent row counts once, a half-written line is skipped and segments merge in time order", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pulse-report-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [first, second] = [phone(2, "tap"), phone(1, "open")];
  writeFileSync(join(dir, "events-1000.jsonl"), `${JSON.stringify(first)}\n`);
  writeFileSync(join(dir, "events-999.jsonl"), `${JSON.stringify(first)}\n${JSON.stringify(second)}\n{"t":17`);
  assert.deepEqual(readRows(dir).map((row) => row.k), ["open", "tap"]);
});

test("problems are ranked by how often they came up times how much each disrupts", () => {
  const rows = [
    ...Array.from({ length: 4 }, (_, i) => phone(i, "tap.disabled", { el: "send" })),
    daemon(9, "bug.behind", { messages: 3, stillMs: 40_000 }), daemon(19, "bug.behind", { messages: 5, stillMs: 50_000 }),
  ];
  const { problems } = analyse(rows);
  assert.deepEqual(problems.map((p) => [p.score, p.times]), [[20, 2], [12, 4]]);
  assert.match(problems[0].examples[0].detail, /5 message/, "the latest example comes first");
});

test("a phone that kept saying working after the turn ended is found, one that was told in time is not", () => {
  const turn = [daemon(0, "omp", { event: "agent_start" }), daemon(30, "omp", { event: "agent_end" })];
  const stuck = [phone(0, "open"), phone(1, "chat", { working: true }), ...turn, phone(90, "chat", { working: false })];
  assert.ok(titles(stuck).includes("Still looked busy after the turn ended"));
  const prompt = [phone(0, "open"), phone(1, "chat", { working: true }), ...turn, phone(31, "chat", { working: false })];
  assert.ok(!titles(prompt).includes("Still looked busy after the turn ended"));
  const pocketed = [phone(0, "open"), phone(1, "chat", { working: true }), phone(20, "shown", { shown: false }), ...turn, phone(90, "shown", { shown: true })];
  assert.ok(!titles(pocketed).includes("Still looked busy after the turn ended"), "nobody was looking");
});

test("moving to another branch removes messages on purpose", () => {
  const gone = phone(10, "bug.vanished", { role: "assistant" });
  assert.ok(titles([phone(1, "open"), gone]).includes("Newest message disappeared"));
  assert.ok(!titles([phone(1, "open"), phone(9, "history", { read: "branch" }), gone]).includes("Newest message disappeared"));
});

test("a chat that opens empty is a fault only when its file has messages", () => {
  const opened = (messages, held) => titles([phone(1, "open.ready", { messages, held, ms: 90, via: "socket" })]);
  assert.deepEqual(opened(20, 0), ["Chat opened empty although its file has messages"]);
  assert.deepEqual(opened(0, 0), [], "a new chat");
  assert.deepEqual(opened(20, 18), []);
});

test("friction: a model searched for and not chosen, a chat opened again at once", () => {
  const rows = [
    phone(0, "open"), phone(5, "picker", { query: "opus 5.6", rows: 0, chosen: "" }),
    phone(8, "picker", { query: "opus", rows: 3, chosen: "anthropic/opus" }), phone(12, "open"), phone(80, "open"),
  ];
  const found = analyse(rows).problems;
  assert.deepEqual(found.find((p) => /model/.test(p.title)).variant, '"opus 5.6" (0 shown)');
  assert.equal(found.find((p) => /again within/.test(p.title)).times, 1);
});

test("a time can be a span or a date", () => {
  assert.equal(parseSince("90m", T), T - 90 * 60_000);
  assert.equal(parseSince("2026-12-22T09:00:00Z", 0), T);
  assert.throws(() => parseSince("soon", T), /neither/);
});
