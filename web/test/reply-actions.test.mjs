import test from "node:test";
import assert from "node:assert/strict";
import { hasReplyActions, isAnswer, repliesToRead } from "../src/domain/reply-actions.ts";

test("older and newer assistant prose replies each get actions", () => {
  for (const text of ["Earlier reply", "Latest reply", "```js\nconst answer = 42;\n```", "你好 👋"]) {
    assert.equal(hasReplyActions({ role: "assistant", text }), true);
  }
});

test("user messages do not get assistant reply actions", () => {
  assert.equal(hasReplyActions({ role: "user", text: "My message" }), false);
});

test("empty, whitespace, thinking-only and tool-only messages do not get actions", () => {
  for (const text of ["", " ", "\n\t"]) {
    assert.equal(hasReplyActions({ role: "assistant", text }), false);
  }
});

test("the visibility check does not trim or modify the copied payload", () => {
  const message = Object.freeze({ role: "assistant", text: "  exact reply\n" });
  assert.equal(hasReplyActions(message), true);
  assert.equal(message.text, "  exact reply\n");
});

test("a note of an extension is no reply: it is not what copy and read aloud are for", () => {
  assert.equal(hasReplyActions({ role: "assistant", text: "Needs you", customType: "plain-english" }), false);
});

test("an answer is what the agent stopped to say", () => {
  const said = (stopReason) => isAnswer({ role: "assistant", text: "Done.", stopReason });
  assert.deepEqual(["stop", "length", "aborted", "toolUse", undefined].map(said), [true, true, true, false, false]);
});

test("the newest words and every answer of their turn are to be read whole", () => {
  const say = (id, stopReason, customType) => ({ id, role: "assistant", text: "Words", stopReason, customType });
  const ask = (id) => ({ id, role: "user", text: "Go" });
  const ids = (...messages) => [...repliesToRead(messages)];
  assert.deepEqual(ids(ask("u1"), say("old", "stop"), ask("u2"), say("a", "stop"), say("step", "toolUse"), say("b", "stop"), say("n", undefined, "note")), ["b", "a"]);
  assert.deepEqual(ids(ask("u1"), say("a", "stop"), ask("u2"), say("n", undefined, "note")), ["a"], "until there are newer ones");
  assert.deepEqual(ids(ask("u1"), say("a", "stop"), say("step", "toolUse")), ["step", "a"]);
});
