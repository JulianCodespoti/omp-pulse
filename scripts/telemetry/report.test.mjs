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

test("a message is accepted once an agent has it, whatever the phone last heard", () => {
  const send = (cmd) => [phone(1, "send", { cmd, stage: "saved", ms: 30 }), phone(1.1, "send", { cmd, stage: "waiting", ms: 90 })];
  assert.deepEqual(titles(send("a")), ["Message not accepted"]);
  const taken = (after) => [...send("a"), daemon(1.05, "prompt", { cmd: "a", state: "dispatching" }), daemon(after, "prompt", { cmd: "a", state: "received" })];
  assert.deepEqual(titles(taken(1.2)), []);
  assert.deepEqual(titles(taken(6)), ["Message took over 3 s to reach the agent"]);
  assert.deepEqual(analyse(taken(6)).latency.Sending[0], { what: "reached the agent", times: 1, p50: 5030, p95: 5030, worst: 5030 });
});

test("a move while a chat opens is not a jump, corrections count in bursts, and a shorter page than the saved copy is found", () => {
  const jump = (s) => phone(s, "scroll.jump", { px: -900, shrank: 0, following: true });
  assert.deepEqual(titles([phone(1, "open"), jump(1.2)]), ["Position moved while a chat was opening"]);
  assert.deepEqual(titles([phone(1, "open"), jump(4)]), ["Screen jumped by itself"]);
  const fixes = (...times) => times.map((s) => phone(s, "scroll.fix", { px: -500 }));
  assert.deepEqual(titles(fixes(1, 1.1, 3, 5)), []);
  assert.match(analyse(fixes(1, 1.1, 1.2, 1.3, 9)).problems[0].examples[0].detail, /4 times in 300 ms, by up to 500 px/);
  const { problems } = analyse([phone(1, "scroll.seen", { px: 649 }), ...fixes(2, 2.1, 2.2, 2.3), phone(3, "shift", { score: 0.9, moved: [] })]);
  assert.equal(problems[0].title, "Text jumped while reading", "what was drawn outranks what was put right in time");
  const opened = (held) => [phone(1, "open"), phone(1.01, "open.copy", { held: 18, ms: 2 }), phone(1.1, "open.ready", { held, messages: 12, hadCopy: true, ms: 90, via: "socket" })];
  assert.deepEqual(titles(opened(5)), ["Opening a chat dropped messages it already showed"]);
  assert.deepEqual(titles(opened(18)), []);
});

test("one question asked all minute long is found, a chat full of pictures is not", () => {
  const minute = (route, times) => Array.from({ length: times }, (_, i) => daemon(i, "http", { route, status: 200, ms: 1 }));
  assert.deepEqual(titles(minute("/api/receipts/{command_id}", 50)), ["Asked the computer the same thing over and over"]);
  assert.deepEqual(titles([...minute("/api/blob/{hash}", 50), ...minute("/api/sessions", 20)]), []);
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

test("only a hand on the screen asks for a reload by hand", () => {
  assert.deepEqual(titles([phone(1, "sync", { why: "manual", skipped: "hidden" }), phone(2, "sync", { why: "changed", result: "done" })]), []);
  assert.deepEqual(titles([phone(1, "sync", { why: "manual", result: "done" })]), ["Asked for a reload by hand"]);
});

test("a quick check on a chat at work is told from reading one and from a wrong tap", () => {
  const turn = [daemon(0, "omp", { event: "agent_start" }), daemon(100, "omp", { event: "agent_end" })];
  const look = (from, to) => [phone(from, "open"), phone(to, "close")];
  const hidden = [phone(60, "open"), phone(64, "shown", { shown: false }), phone(80, "shown", { shown: true }), phone(99, "close")];
  const rows = [...turn, ...look(1, 5), ...look(10, 40), ...look(50, 51), ...hidden, ...look(120, 124)].sort((a, b) => a.t - b.t);
  assert.deepEqual(analyse(rows).looks, { all: 5, atWork: 4, quick: 2 });
});

test("a time can be a span or a date", () => {
  assert.equal(parseSince("90m", T), T - 90 * 60_000);
  assert.equal(parseSince("2026-12-22T09:00:00Z", 0), T);
  assert.throws(() => parseSince("soon", T), /neither/);
});

test("control room matches only the requested trips, exposures and commands across device clocks", () => {
  const event = (k, fields) => phone(1, k, { surface: "android-app", ...fields });
  const send = (cmd, stage, extra) => event("send.timing", { cmd, stage, eligible: true, ...extra });
  const rows = [event("open.elsewhere", { trip: "one" }), event("open.elsewhere", { trip: "two" }),
    event("transition.ready", { trip: "two", ms: -1 }), event("transition.ready", { trip: "other", ms: 11 }),
    send("a", "press"), send("a", "waiting"), send("a", "visible", { returned: true }), send("b", "press"), send("b", "refused"),
    send("c", "press"), send("d", "visible"), send("e", "press", { automated: true }),
    event("draft.action", { stage: "shown", draft: "d1" }), event("draft.action", { stage: "shown", draft: "d1" }),
    event("draft.action", { stage: "accepted", draft: "d1", edited: true }), event("draft.action", { stage: "accepted", draft: "d0" }),
    event("drawer", { side: "left", open: false, action: "open", method: "swipe" })];
  const remote = phone(-900, "transition.ready", { trip: "one", ms: 512 });
  const r = analyse(rows, [remote, remote]).controlRoom;
  assert.equal(r.timings[0].p50, 512);
  assert.deepEqual(r.destinations, { attempts: 2, ready: 1, failed: 0, repeats: 0 });
  assert.deepEqual(r.foreground, { eligible: 3, outcomes: { visible: 1, refused: 1, incomplete: 1 }, visibleOnReturn: 1 });
  assert.deepEqual(r.drafts, { exposed: 1, accepted: 1, edited: 1, refused: 0 });
  assert.equal(r.cancelledOpens, 1);
});

test("historical --around rows never print a script's encoded chat location", t => {
  const dir = mkdtempSync(join(tmpdir(), "pulse-legacy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = "https://pulse.test/app/#s=%2Fprivate%2Fsecret.jsonl:1";
  writeFileSync(join(dir, "events-123.jsonl"), [phone(1, "freeze", { by: [{at}, {at:"client-v3.js:20"}] }), phone(2, "error", {at})].map(r => JSON.stringify(r)).join("\n"));
  const read = JSON.stringify(readRows(dir));
  assert.doesNotMatch(read, /secret/);
  assert.match(read, /client-v3.js:20/);
});

test("selection excludes the bar, interrupted choices and automated cameras", () => {
  const event = (s, k, fields) => phone(s, k, { surface: "android-app", ...fields });
  const drawer = s => event(s, "view", { screen: "chats" });
  const choose = (s, via, automated) => event(s, "nav.select", { via, remote:false, automated });
  const { choice, selections } = analyse([drawer(0), choose(1, "drawer"), drawer(3), event(4, "shown", {}),
    choose(6, "drawer"), drawer(7), choose(8, "bar"), drawer(9), choose(11, "drawer", true)]).controlRoom;
  assert.equal(choice.times,1);
  assert.equal(choice.p50,1000);
  assert.deepEqual(selections, {drawer:2,bar:1});
});

test('local loop charges choice and short check once, without treating bar taps as zero-time choices', () => {
  const event = (s, k, fields = {}) => phone(s, k, { surface: 'android-app', ...fields });
  const enter = s => event(s, 'view', { screen: 'chats' });
  const pick = (s, via) => event(s, 'nav.select', { via, target: 'c1', remote: false, chat: 'c2' });
  const {loop} = analyse([enter(0), pick(1,'drawer'), event(1.2,'open'), event(2,'tap',{el:'tab-chats button'}),
    enter(3), event(3.2,'view',{screen:'chat'}), event(4,'nav.scroll'), pick(5,'bar'), event(5.1,'open'),
    event(6,'scroll',{finger:true}), enter(7), pick(8,'drawer'), event(8.2,'open',{chat:'wrong'}),
    pick(10,'bar'), event(14,'open')]).controlRoom;
  assert.deepEqual(loop, {matched:2, viaBar:1, quickChecks:1, checkMs:1800, drawerChoiceMs:1000, barScrolls:1});
});
