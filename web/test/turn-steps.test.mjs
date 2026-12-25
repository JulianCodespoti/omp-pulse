import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { bundleDomFixture, createDomFixture, root } from "./support/react-dom.mjs";

const code = await bundleDomFixture(`
  import { foldTurnWork, summarizeTurns } from ${JSON.stringify(resolve(root, "web/src/app/chat/TranscriptRows.tsx"))};
  import { entriesToTranscript } from ${JSON.stringify(resolve(root, "web/src/domain/messages.ts"))};
  import { buildTimeline } from ${JSON.stringify(resolve(root, "web/src/domain/timeline.ts"))};
  import { planWorkFold } from ${JSON.stringify(resolve(root, "web/src/app/parts/work-fold.ts"))};
  window.fixture = { planWorkFold, foldTurnWork, summarizeTurns, entriesToTranscript, buildTimeline };
`);
const dom = createDomFixture(code);
test.after(() => dom.close());
const fold = (timeline) => dom.window.fixture.foldTurnWork(timeline, new Map(), false);

const call = (id, state = "ok") => ({ kind: "tool", callId: id, name: "bash", args: { command: id }, state, output: "" });
const user = { kind: "message", message: { id: "u", role: "user", text: "go", parts: [] } };
const prose = (id, text, parts = []) => ({ kind: "message", message: { id, role: "assistant", text, parts: [{ kind: "text", text }, ...parts] } });
// The fold runs in the DOM realm: copy its arrays into this one, or deepEqual sees different prototypes.
const ids = (work) => [...work.items.flatMap((item) => item.messages.flatMap((m) => m.parts.map((p) => p.callId)))];
const run = (key, ...parts) => ({ kind: "run", key, continued: true, reply: "", messages: [{ id: key, role: "assistant", text: "", parts }] });

test("each stretch of a turn's work is one group where it happened, and carries its own failure", () => {
  // The turn ends on the failed call, so its stretch reads as failed (a failure carried past would not).
  const timeline = [user, prose("m0", "Let me look.", [call("a")]), prose("m1", "Now the build:", [call("b")]), { ...run("r2", call("c", "error")), continued: false }];
  const { steps, workHidden, folded, worked } = fold(timeline);
  assert.deepEqual([...steps.keys()], [1, 2], "stretches key at the prose message whose text precedes them");
  assert.deepEqual(ids(steps.get(1)), ["a"]);
  assert.deepEqual(ids(steps.get(2)), ["b", "c"], "a message's own calls join the runs after it, up to the next prose");
  assert.equal(steps.get(2).failed, true, "a stretch carries its own failure");
  assert.equal(steps.get(1).failed, false);
  assert.ok(workHidden.has(1) && workHidden.has(2));
  assert.ok(folded.has(3), "the run moved into the group");
  assert.deepEqual([...worked], [3], "the turn, keyed at its last item, has a group");
});

test("work before the reply is one group in the run's own place, not a chip above the turn", () => {
  const { steps } = fold([user, run("r1", call("a"), call("b")), prose("m1", "Here it is.")]);
  assert.deepEqual([...steps.keys()], [1]);
  assert.deepEqual(ids(steps.get(1)), ["a", "b"]);
});

test("a marker between runs ends a group: the work after it is the next group in sequence", () => {
  const marker = { kind: "marker", key: "k", icon: "job", label: "Background job finished" };
  const { steps, folded } = fold([user, run("r1", call("a")), marker, run("r3", call("b")), prose("m4", "Done.")]);
  assert.deepEqual([...steps.keys()], [1, 3], "one group before the marker, the next after it");
  assert.deepEqual(ids(steps.get(1)), ["a"]);
  assert.deepEqual(ids(steps.get(3)), ["b"]);
  assert.ok(folded.has(1) && folded.has(3) && !folded.has(2), "the marker itself stays in the flow between them");
});

test("a turn ends with the agent's own words, for its buttons and its time, whatever is noted after them", () => {
  const at = (item, seconds, more) => ({ kind: "message", message: { ...item.message, ...more, createdAt: new Date(seconds * 1000) } });
  const note = at(prose("n", "Needs you"), 40, { customType: "plain-english" });
  const [[index, summary]] = dom.window.fixture.summarizeTurns([at(user, 10), at(prose("m", "All done."), 95, { stopReason: "aborted" }), note]);
  assert.equal(index, 2, "the footer still follows the last row");
  assert.deepEqual([summary.reply.id, summary.endedAt, summary.stopped], ["m", 95_000, true]);
});

test("a stretch is timed from its first call to the next prose; the last one ends with the turn and carries its stop", () => {
  const at = (seconds) => new Date(1_000_000 + seconds * 1000);
  const timed = (id, startedAt, endedAt) => ({ ...call(id), startedAt: 1_000_000 + startedAt * 1000, endedAt: 1_000_000 + endedAt * 1000 });
  const withTime = (item, seconds) => ({ kind: "message", message: { ...item.message, createdAt: at(seconds) } });
  const timeline = [user, run("r1", timed("a", 1, 5)), withTime(prose("m1", "Now the build:", [timed("b", 20, 25)]), 10), run("r3", timed("c", 30, 40))];
  const summaries = new Map([[3, { startedAt: 1_000_000, endedAt: 1_045_000, stopped: true, error: false, reply: null }]]);
  const { steps } = dom.window.fixture.foldTurnWork(timeline, summaries, false);
  assert.deepEqual([steps.get(1).summary.startedAt, steps.get(1).summary.endedAt], [1_001_000, 1_010_000], "first call to the prose that followed");
  assert.equal(steps.get(1).summary.stopped, false);
  assert.deepEqual([steps.get(2).summary.startedAt, steps.get(2).summary.endedAt], [1_020_000, 1_045_000], "the final stretch ends with the turn");
  assert.equal(steps.get(2).summary.stopped, true, "the turn's stop belongs to the stretch it ended in");
});

test("the live turn stays unfolded while it streams", () => {
  const { steps, folded } = dom.window.fixture.foldTurnWork([user, run("r1", call("a"))], new Map(), true);
  assert.equal(steps.size, 0);
  assert.equal(folded.size, 0);
});

test("a live turn folds already-finished earlier stretches and leaves only the active tail unfolded", () => {
  const at = (s) => new Date(1_000_000 + s * 1000);
  const m0 = { kind: "message", message: { id: "m0", role: "assistant", text: "Step 1.", createdAt: at(5), parts: [{ kind: "text", text: "Step 1." }, { ...call("a"), startedAt: 1_005_010, endedAt: 1_005_030 }] } };
  const r1 = run("r1", { ...call("b"), startedAt: 1_006_000, endedAt: 1_035_000 });
  const m1 = { kind: "message", message: { id: "m1", role: "assistant", text: "Step 2.", createdAt: at(40), parts: [{ kind: "text", text: "Step 2." }, { ...call("c"), startedAt: 1_040_010, endedAt: 1_040_030 }] } };
  const r2 = run("r2", { ...call("d", "running"), startedAt: 1_041_000 });
  const { steps, folded, workHidden } = dom.window.fixture.foldTurnWork([user, m0, r1, m1, r2], new Map(), true);
  assert.deepEqual([...steps.keys()], [1], "earlier finished stretch folds immediately while live");
  assert.deepEqual(ids(steps.get(1)), ["a", "b"]);
  assert.equal(steps.get(1).summary.endedAt - steps.get(1).summary.startedAt, 34_990, "uses real stretch span, never 1s");
  assert.ok(folded.has(2) && workHidden.has(1), "earlier run and prose post-work folded");
  assert.ok(!folded.has(4) && !workHidden.has(3), "active trailing stretch stays live/unfolded");
});

test("an unsent local user echo at the end of a live turn does not prematurely close the live tail", () => {
  const echo = { kind: "message", message: { id: "local:cmd-1", role: "user", text: "continue", parts: [{ kind: "text", text: "continue" }] } };
  const { steps, folded } = dom.window.fixture.foldTurnWork([user, run("r1", call("a")), echo], new Map(), true);
  assert.equal(steps.size, 0);
  assert.equal(folded.size, 0);
});

test("edits items stay unfolded as their own EditSummary row instead of becoming a phantom post-reply Worked chip", () => {
  const reply = prose("m1", "Done.");
  const edits = { kind: "edits", key: "edits:m1", messages: [run("r1", call("a")).messages[0], reply.message] };
  const { steps, folded, worked } = fold([user, run("r1", call("a")), reply, edits]);
  assert.deepEqual([...steps.keys()], [1], "only the pre-reply work is a Worked chip");
  assert.ok(!folded.has(3), "edits stays unfolded so EditSummary renders directly");
  assert.ok(worked.has(3), "worked still marks the turn end so TurnFooter does not duplicate duration");
});

// A bare shell call after the sentence takes the thinking along as its title (step-chip-merge), so a
// file read stands in here for work that leaves pre-prose thinking where it is.
test("pre-prose thinking uses message.timestamp (startedAt) and tool_execution_start stamps are stitched from JSONL", () => {
  const tr = dom.window.fixture.entriesToTranscript([
    {
      type: "message",
      id: "e1",
      timestamp: "2026-11-30T04:00:15.000Z",
      message: {
        role: "assistant",
        timestamp: Date.parse("2026-11-30T04:00:00.000Z"),
        completedAt: Date.parse("2026-11-30T04:00:15.000Z"),
        duration: 15_000,
        content: [
          { type: "thinking", thinking: "Deep thought" },
          { type: "text", text: "Checking now." },
          { type: "toolCall", id: "tc1", name: "read", arguments: { path: "README.md" } },
        ],
      },
    },
    {
      type: "custom",
      customType: "tool_execution_start",
      timestamp: "2026-11-30T04:00:15.010Z",
      data: { toolCallId: "tc1", startedAt: "2026-11-30T04:00:15.005Z" },
    },
    {
      type: "message",
      id: "e2",
      timestamp: "2026-11-30T04:00:15.505Z",
      message: {
        role: "toolResult",
        toolCallId: "tc1",
        content: [{ type: "text", text: "ok" }],
      },
    },
  ]);
  const msg = tr.messages[0];
  assert.equal(msg.startedAt, Date.parse("2026-11-30T04:00:00.000Z"));
  const tool = msg.parts.find((p) => p.kind === "tool");
  assert.equal(tool.startedAt, Date.parse("2026-11-30T04:00:15.005Z"));
  assert.equal(tool.endedAt, Date.parse("2026-11-30T04:00:15.505Z"));

  const timeline = dom.window.fixture.buildTimeline(tr.messages);
  const { preSteps } = dom.window.fixture.foldTurnWork(timeline, new Map(), false);
  assert.equal(preSteps.size, 1);
  const preSummary = preSteps.get(1).summary;
  assert.equal(preSummary.endedAt - preSummary.startedAt, 15_000, "pre-prose thinking reports 15s, not 0ms/1s");
});

// Freehand mode appends its meter to every result for the model; it is not the command's output.
test("a Freehand meter line is not shown as command output", () => {
  const tr = dom.window.fixture.entriesToTranscript([
    { type: "message", id: "e1", timestamp: "2026-11-30T04:00:00.000Z", message: { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "ls" } }] } },
    { type: "message", id: "e2", timestamp: "2026-11-30T04:00:01.000Z", message: { role: "toolResult", toolCallId: "tc1", toolName: "bash", content: [
      { type: "text", text: "a.txt\n" },
      { type: "text", text: "\n[harness] turn 3 | context 4,919 / 1,000,000 tokens | total in 8,522 (cached 4,036) out 620 | $0.02 | 0.2 min elapsed" },
    ] } },
  ]);
  assert.equal(tr.messages[0].parts.find((p) => p.kind === "tool").output, "a.txt\n");
});

// Freehand attaches a picture the agent asked to see after a note for the model; the note is the
// picture's caption on the phone, not command output.
test("an image note becomes the picture's caption and leaves the output", () => {
  const tr = dom.window.fixture.entriesToTranscript([
    { type: "message", id: "e1", timestamp: "2026-11-30T04:00:00.000Z", message: { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "grim /tmp/a.png" } }] } },
    { type: "message", id: "e2", timestamp: "2026-11-30T04:00:01.000Z", message: { role: "toolResult", toolCallId: "tc1", toolName: "bash", content: [
      { type: "text", text: "ok\n" },
      { type: "text", text: "[image /tmp/a.png: attached for this turn only; write down now what you will need from it later]" },
      { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
      { type: "text", text: "[looked at: lab screenshot]" },
      { type: "image", data: "iVBORw0KGgp=", mimeType: "image/png" },
    ] } },
  ]);
  const tool = tr.messages[0].parts.find((p) => p.kind === "tool");
  assert.equal(tool.output, "ok\n");
  assert.deepEqual(tool.images.map((i) => i.caption), ["a.png", "lab screenshot"]);
});

test("a streamed thought leaves the settled calls' steps as they were, so their rows do not redraw", () => {
  const { planWorkFold } = dom.window.fixture;
  const call = { kind: "tool", callId: "c1", name: "bash", args: { command: "ls" }, state: "done", output: "a" };
  const settled = { id: "a1", role: "assistant", text: "", parts: [call] };
  const plan = (text) => planWorkFold([settled, { id: "a2", role: "assistant", text: "", parts: [{ kind: "thinking", text }] }], { live: true }).steps;
  const [before, after] = [plan("Look"), plan("Looking at it")];
  assert.equal(after[0], before[0]);
  assert.equal(after[1].thought.text, "Looking at it");
});
