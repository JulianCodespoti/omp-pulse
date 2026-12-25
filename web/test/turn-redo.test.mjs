import test from "node:test";
import assert from "node:assert/strict";
import { editPlacementProblem, planRedo, redoKind } from "../src/domain/turn-redo.ts";

const user = (id, text, extra = {}) => ({ id, role: "user", text, parts: [], sourceEntryId: `e-${id}`, ...extra });
const reply = (id, text = "answer") => ({ id, role: "assistant", text, parts: [] });
const idle = { atHead: true, running: false, sendAllowed: true, offline: false, canWriteInPlace: true };

test("targets the newest user message and the reply under it", () => {
  const plan = planRedo([user("u1", "first"), reply("a1"), user("u2", "second"), reply("a2a"), reply("a2b", "")], idle);
  assert.equal(plan.prompt.id, "u2");
  assert.equal(plan.entryId, "e-u2");
  assert.equal(plan.replyId, "a2a");
  assert.equal(plan.disabled, false);
  const note = { ...reply("n1", "Needs you"), customType: "plain-english" };
  assert.equal(planRedo([user("u1", "go"), reply("a1"), note], idle).replyId, "a1", "not a note that came in after it");
});

test("rewinds in place when the session is writable from here, branches otherwise", () => {
  const messages = [user("u1", "go"), reply("a1")];
  assert.equal(planRedo(messages, idle).kind, "in-place");
  assert.equal(planRedo(messages, { ...idle, canWriteInPlace: false }).kind, "branch");
  assert.equal(redoKind(true), "in-place");
  assert.equal(redoKind(false), "branch");
});

test("a turn running, a read-only session or a lost daemon disables it", () => {
  const messages = [user("u1", "go"), reply("a1")];
  for (const blocked of [{ running: true }, { sendAllowed: false }, { offline: true }]) {
    assert.equal(planRedo(messages, { ...idle, ...blocked }).disabled, true);
  }
});

test("no target without a confirmed entry, or when the newest message is not the user's to edit", () => {
  assert.equal(planRedo([user("u1", "go", { sourceEntryId: undefined })], idle), null);
  assert.equal(planRedo([user("u1", "   ")], idle), null);
  assert.equal(planRedo([reply("a1")], idle), null);
  // A confirmed turn followed by an unconfirmed local echo: the newest is the echo.
  assert.equal(planRedo([user("u1", "go"), reply("a1"), user("local:x", "again", { sourceEntryId: undefined })], idle), null);
  // An image-only prompt is still a prompt.
  const photo = user("u1", "", { parts: [{ kind: "image" }] });
  assert.equal(planRedo([photo, reply("a1")], idle).entryId, "e-u1");
});

test("a placed prompt is not reported as a problem; only a missing composer or a refusal is", () => {
  const placed = [];
  const composer = { placeForEdit: (path, text) => { placed.push([path, text]); return null; } };
  assert.equal(editPlacementProblem(composer, "/s", "Question 5"), null);
  assert.deepEqual(placed, [["/s", "Question 5"]]);
  assert.match(editPlacementProblem(null, "/s", "x"), /composer/);
  assert.equal(editPlacementProblem({ placeForEdit: () => "The conversation changed." }, "/s", "x"), "The conversation changed.");
});

test("an incomplete history window never decides which turn to retry", () => {
  const turns = Array.from({ length: 12 }, (_, i) => [user(`u${i}`, "same"), reply(`r${i}`)]).flat();
  for (let end = 1; end < turns.length; end++) {
    assert.equal(planRedo(turns.slice(0, end), { ...idle, atHead: false }), null);
  }
  assert.equal(planRedo(turns, idle).entryId, "e-u11");
});

test('a branch reply arriving after leaving a chat cannot send or navigate', async () => {
  const { redoTurn } = await import('../src/runtime/turn-redo.ts');
  const pending = Promise.withResolvers();
  const calls = [];
  let here = true;
  const result = redoTurn({ branch: () => pending.promise }, {
    sendPrompt: () => calls.push('sent'), openSession: () => calls.push('navigated'),
  }, { current: () => here, kind: 'branch', text: 'draft', sessionPath: 'original', entryId: 'u2', images: [] });
  here = false;
  pending.resolve({sessionPath:'other',cancelled:false});
  assert.equal(await result, null);
  assert.deepEqual(calls, []);
});
