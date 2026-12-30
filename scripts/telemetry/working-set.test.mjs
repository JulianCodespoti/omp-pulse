import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { model, readRecording, replay, report } from "./working-set.mjs";

function recording(t, events) {
  const dir = mkdtempSync(join(tmpdir(), "pulse-replay-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lines = [[0, "app.start", null, { android: "Android" }], ...events].map(([t, k, chat, rest], n) =>
    JSON.stringify({ src: "phone", run: "private-run", n, t, k, chat, ...rest }));
  const first = lines.shift() + "\n";
  writeFileSync(join(dir, "events-9.jsonl"), first);
  const data = first + lines.reverse().join("\n") + "\n{\n";
  writeFileSync(join(dir, "events-10.jsonl"), data + first);
  return readRecording(dir, Buffer.byteLength(first + data));
}
const view = (t, chat) => [t, "view", chat, { screen: "chats" }];
const tap = (t, chat) => [t, "tap", chat, { el: "session-title button" }];

test("sequence order, snapshot, resend, distinct history, same offset and adjacent return", t => {
  const data = recording(t, [[1, "open", "a"], [2, "chat", "a", {end: 7}], [3, "open", "b"], [4, "open", "b"],
    view(10, "b"), tap(1010, "b"), [1020, "open", "a"], [1030, "chat", "a", {end: 7}],
    view(2020, "a"), tap(2320, "a"), [2330, "open", "b"]]);
  const { samples } = replay(data);
  assert.equal(data.coverage.duplicates, 1);
  assert.equal(data.coverage.malformed, 1);
  assert.deepEqual(samples.map(s => s.rank), [1, 1]);
  assert.equal(samples[0].check.unchanged, true);
  assert.deepEqual(model(samples, 3, false, 1, 500), { eligible: 2, overlap: 1, actions: 3, taps: 1, fasterActions: 2, saved: 2000 });
  assert.equal(model(samples, 3, false, 0.5, 500).saved, 1250);
  assert.doesNotMatch(report(data), /private-run/);
  assert.match(report(data), /75% requires .* and 3 actions.*not limited by shortcuts/);
});

test("no credit for remote, hidden, interrupted, stale or ambiguous selections", t => {
  const data = recording(t, [[1, "open", "a"], view(2, "a"), tap(3, "a"), [4, "open.elsewhere", "a"],
    [5, "shown", "a", {shown: false}], view(6, "a"), tap(7, "a"), [8, "shown", "a", {shown: true}],
    view(9, "a"), tap(10, "a"), tap(11, "a"), [12, "open", "b"], view(13, "b"), tap(10014, "b"),
    view(10015, "b"), tap(10016, "b"), [12016, "open", "a"]]);
  const { samples, counts } = replay(data);
  assert.equal(counts.remote, 1);
  assert.equal(counts.unmatched, 2);
  assert.equal(samples.length, 0);
});

test("machine-qualified history, no lookahead, no check after finger input or resume", t => {
  const data = recording(t, [[1, "open", "a", {machine:"other"}], [2, "open", "b"],
    view(3, "b"), tap(900, "b"), [910, "open", "a"], [920, "scroll", "a", {finger:true}], view(1000, "a"),
    tap(2000, "a"), [2100, "open", "c"], [2200, "shown", "c", {shown:true}], view(2400, "c")]);
  data.edges.set(JSON.stringify([null, "a"]), [{t:4, event:"agent_start"}]);
  data.edges.set(JSON.stringify([null, "c"]), [{t:5, event:"tool_execution_start", toolCallId:"question"}]);
  const { samples } = replay(data);
  assert.deepEqual(samples.map(s => [s.rank, s.active, s.check]), [[-1, null, null], [-1, "asking", null]]);
  assert.equal(model(samples, 12, true, 1, 500).saved, 500);
});
