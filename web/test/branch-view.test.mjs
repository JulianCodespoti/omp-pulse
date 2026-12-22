import test from "node:test";
import assert from "node:assert/strict";
import { filterAbandoned, GOTO_CUSTOM_TYPE } from "../src/runtime/branch-view.ts";

const entry = (id, parentId) => ({ type: "message", id, parentId });
const goto = (id, parentId) => ({ type: "custom", customType: GOTO_CUSTOM_TYPE, id, parentId, data: { targetId: "t" } });
const usage = (id, parentId, activeLeafId) => ({ type: "model_usage", id, parentId, ...(activeLeafId === undefined ? {} : { activeLeafId }) });
const ids = (result) => result.kept.map((e) => e.id);

// a ─ b ─ c ─ d, then "Go here" back to b: e and f continue from b.
const moved = [entry("a", null), entry("b", "a"), entry("c", "b"), entry("d", "c"), goto("g1", "b"), entry("e", "g1"), entry("f", "e")];
// The same move made with TUI `/tree`: omp writes nothing, e just hangs off b.
const tuiMoved = [entry("a", null), entry("b", "a"), entry("c", "b"), entry("d", "c"), entry("e", "b"), entry("f", "e")];

test("a linear file is left untouched", () => {
  const linear = [entry("a", null), entry("b", "a"), entry("c", "b")];
  const result = filterAbandoned(linear);
  assert.deepEqual(ids(result), ["a", "b", "c"]);
  assert.equal(result.leaf, "c");
  assert.deepEqual(result.dropped, []);
});

test("a move drops the turns it abandoned, keeps their ancestors and everything after it", () => {
  const result = filterAbandoned(moved);
  assert.deepEqual(ids(result), ["a", "b", "e", "f"]);
  assert.deepEqual(result.dropped, ["d", "c"]);
});

test("a TUI tree move without any marker drops the abandoned turns too", () => {
  const result = filterAbandoned(tuiMoved);
  assert.deepEqual(ids(result), ["a", "b", "e", "f"]);
  assert.deepEqual(result.dropped, ["d", "c"]);
});

test("a move to before the first message drops everything before it", () => {
  const result = filterAbandoned([entry("a", null), entry("b", "a"), goto("g1", null), entry("c", "g1")]);
  assert.deepEqual(ids(result), ["c"]);
});

test("a run that starts inside the file drops what it can prove abandoned", () => {
  assert.deepEqual(ids(filterAbandoned(tuiMoved.slice(4))), ["e", "f"]);
  // The link to b is older than the run, and still d cannot be on the branch: e does not hang off it.
  const result = filterAbandoned(tuiMoved.slice(3));
  assert.deepEqual(ids(result), ["e", "f"]);
  assert.deepEqual(result.dropped, ["d"]);
  assert.equal(filterAbandoned([{ type: "title", title: "t" }]).leaf, null, "nothing of the tree is held yet");
});

test("several moves: only the chain through the newest one survives", () => {
  const twice = [...moved, goto("g2", "a"), entry("h", "g2")];
  assert.deepEqual(ids(filterAbandoned(twice)), ["a", "h"]);
  // Moving onto an abandoned turn revives its chain, and the older marker
  // off that chain does not restart it elsewhere.
  const back = [...moved, goto("g2", "d"), entry("i", "g2")];
  assert.deepEqual(ids(filterAbandoned(back)), ["a", "b", "c", "d", "i"]);
});

test("the header, titles and id-less lines belong to no branch and stay", () => {
  const result = filterAbandoned([{ type: "session", id: "s" }, entry("a", null), entry("x", "a"), entry("b", "a"), { type: "note" }]);
  assert.deepEqual(result.kept.map((e) => e.id ?? e.type), ["s", "a", "b", "note"]);
});

test("off-leaf usage is never the leaf; a captured activeLeafId in the page is", () => {
  // Late usage recorded on its initiating branch (parent a) after b was appended.
  const late = [entry("a", null), entry("b", "a"), usage("u", "a")];
  assert.deepEqual(ids(filterAbandoned(late)), ["a", "b", "u"]);
  assert.equal(filterAbandoned(late).leaf, "b");
  // Newer omp records the leaf it kept: a TUI move to a with no turn after it.
  const captured = [entry("a", null), entry("b", "a"), usage("u", "b", "a")];
  const result = filterAbandoned(captured);
  assert.equal(result.leaf, "a");
  assert.deepEqual(result.dropped, ["b"]);
  // A captured id outside the page proves nothing: fall back to the newest turn.
  assert.equal(filterAbandoned([entry("b", "a"), usage("u", "b", "zz")]).leaf, "b");
});

test("a repeated id of a chain entry is the same node, not an abandoned one", () => {
  const result = filterAbandoned([entry("a", null), entry("b", "a"), entry("b", "a")]);
  assert.deepEqual(ids(result), ["a", "b", "b"]);
  assert.deepEqual(result.dropped, []);
});

test("an entry without a parentId field ends what can be proven", () => {
  const result = filterAbandoned([entry("a", null), entry("x", "a"), { type: "message", id: "b" }, { type: "message", id: "c" }]);
  assert.deepEqual(ids(result), ["a", "x", "b", "c"]);
});

test("omp 18.8.6 usage hung off the leaf is the leaf", () => {
  // Usage at the leaf, then a child of it, in one page.
  const page = filterAbandoned([entry("a", null), usage("u", "a"), entry("t", "u")]);
  assert.deepEqual(ids(page), ["a", "u", "t"]);
  assert.deepEqual(page.dropped, []);
  assert.equal(filterAbandoned([entry("a", null), usage("u", "a")]).leaf, "u");
});

test("a routed message preserves the active branch without leaking its result", () => {
  const routed = { ...entry("r", "x"), activeLeafId: "b", message: { role: "bashExecution" } };
  const rows = [entry("a", null), entry("x", "a"), entry("b", "a"), routed];
  const active = filterAbandoned(rows);
  assert.equal(active.leaf, "b");
  assert.deepEqual(ids(active), ["a", "b"]);
  assert.deepEqual(active.dropped, ["r", "x"]);
  assert.equal(filterAbandoned([...rows, usage("u", "b")]).leaf, "u");
  assert.deepEqual(ids(filterAbandoned([...rows, entry("t", "r")])), ["a", "x", "r", "t"]);
});

test("usage with activeLeafId follows the captured leaf, not its parent", () => {
  const result = filterAbandoned([entry("a", null), entry("b", "a"), usage("u", "b", "b"), entry("t", "b")]);
  assert.equal(result.leaf, "t");
  assert.deepEqual(result.dropped, ["u"]);
  // Self-selected usage is the leaf.
  assert.equal(filterAbandoned([entry("a", null), usage("u", "a", "u")]).leaf, "u");
  // Alone in a batch with an unloaded captured leaf: no move, leaf unresolved.
  const alone = filterAbandoned([usage("u", "x", "a")], null, "a");
  assert.equal(alone.leaf, null);
});

test("usage hung off a non-leaf leaves the leaf unchanged", () => {
  const result = filterAbandoned([entry("a", null), entry("b", "a"), usage("u", "a")], null);
  assert.equal(result.leaf, "b");
  assert.deepEqual(result.dropped, []);
  // A second usage still hangs off the real leaf b past the off-leaf one.
  assert.equal(filterAbandoned([entry("a", null), entry("b", "a"), usage("u", "a"), usage("v", "b")], null).leaf, "v");
  // Alone in a batch: its parent is not the current leaf, so nothing moves.
  const alone = filterAbandoned([usage("u", "a")]);
  assert.equal(alone.leaf, null);
});

test("re-answer displays the new native result without destroying the original comparison branch", () => {
  const original = { ...entry("answer-original", "question-call"), message: { role: "toolResult", toolName: "ask", content: [{ type: "text", text: "PostgreSQL" }] } };
  const alternate = { ...entry("answer-alternate", "question-call"), message: { role: "toolResult", toolName: "ask", content: [{ type: "text", text: "SQLite" }] } };
  const journal = [entry("request", null), entry("question-call", "request"), original, entry("old-reply", original.id), alternate, goto("moved", alternate.id), entry("new-reply", "moved")];
  const active = filterAbandoned(journal, null);
  assert.equal(active.kept.find(row => row.id === alternate.id).message.content[0].text, "SQLite");
  assert.equal(active.kept.some(row => row.id === original.id), false);
  const comparison = filterAbandoned([...journal, goto("compare", "old-reply")], null);
  assert.equal(comparison.kept.find(row => row.id === original.id).message.content[0].text, "PostgreSQL");
  assert.equal(comparison.kept.some(row => row.id === alternate.id), false);
  assert.equal(journal.find(row => row.id === original.id).message.content[0].text, "PostgreSQL");
});
