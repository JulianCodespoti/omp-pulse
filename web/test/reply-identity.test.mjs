import test from "node:test";
import assert from "node:assert/strict";
import { otherReply, replyStart, sameReply } from "../src/domain/reply-identity.ts";

const raw = { role: "assistant", api: "anthropic-messages", provider: "anthropic", model: "sample", timestamp: 1700000000000 };
/** A copy of a reply as the transcript keeps it: `id` is the provider's own name for it, when it gave one. */
const copy = (message, id, sourceEntryId) => {
  const startKey = replyStart(message);
  return { startKey, responseKey: id ? `response:${id}` : startKey, sourceEntryId };
};

test("a reply that gets its provider id after it began is still the same reply", () => {
  assert.equal(sameReply(copy(raw), copy(raw, "r1", "e1")), true);
});

for (const field of ["api", "provider", "model", "timestamp"]) {
  test(`replies that differ in ${field} are two, and one that lacks it is matched with none`, () => {
    const other = { ...raw, [field]: field === "timestamp" ? raw.timestamp + 1 : "other" };
    assert.equal(sameReply(copy(raw), copy(other)), false);
    assert.equal(otherReply(copy(raw), copy(other)), true);
    const { [field]: _, ...unknown } = raw;
    assert.equal(sameReply(copy(unknown), copy(unknown)), false);
    assert.equal(sameReply(copy(raw), copy(unknown)), false);
    assert.equal(otherReply(copy(raw), copy(unknown)), false, "nor known to be another");
  });
}

test("a start time in common never makes one reply of two", () => {
  // Work started in the same moment carries the same time; it once merged two answers into one.
  assert.equal(sameReply(copy({ role: "assistant", timestamp: raw.timestamp }), copy({ role: "assistant", timestamp: raw.timestamp })), false);
});

test("two provider ids, or two saved lines, are two replies whatever else they share", () => {
  assert.equal(sameReply(copy(raw, "r1"), copy(raw, "r2")), false);
  assert.equal(sameReply(copy(raw, "r1", "e1"), copy(raw, "r1", "e2")), false);
  assert.equal(sameReply(copy(raw, "r1", "e1"), copy(raw, undefined, "e1")), true, "one line read twice is one reply");
});
