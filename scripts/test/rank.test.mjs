// `--quick` starts only the first of the tests that a change can reach, so the
// order decides whether a mistake is seen now or an hour later in hosted CI.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { nextWithin, ranked } from "./rank.mjs";
import { Sources } from "./sources.mjs";

function sources(t, text) {
  const root = mkdtempSync(join(tmpdir(), "rank-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "web/src"), { recursive: true });
  writeFileSync(join(root, "web/src/Queue.tsx"), text);
  return new Sources(root);
}
const QUEUE = `export function QueueRow() { return <li data-testid="queue-row" />; }\n`;
const gone = ["web/src/Queue.tsx old-row"];

test("of suites that all ran the changed piece, the one that is about it goes first", (t) => {
  const tests = ["a", "b", "queue", "c"].map((name) => ({ name, seconds: 5, gone, text: name === "queue" ? "find('queue-row')" : "find('composer')" }));
  assert.equal(ranked(sources(t, QUEUE), tests, new Set())[0], "queue");
});

test("a piece that only one suite runs says more than one that all of them run", (t) => {
  const tests = ["a", "b", "c"].map((name) => ({ name, seconds: 5, text: "", gone: name === "b" ? [...gone, "web/src/Queue.tsx old-edit"] : gone }));
  assert.equal(ranked(sources(t, QUEUE), tests, new Set())[0], "b");
});

test("words of a piece that somebody has passed with, as it is now, are not about the change", (t) => {
  const tree = sources(t, `${QUEUE}export function OtherRow() { return <li data-testid="other-row" />; }\n`);
  const file = tree.file("web/src/Queue.tsx");
  const unchanged = tree.functionHash(file, file.functionAt(file.text.indexOf("other-row")));
  const tests = [{ name: "other", seconds: 1, gone, text: "find('other-row')" }, { name: "queue", seconds: 5, gone, text: "find('queue-row')" }];
  assert.equal(ranked(tree, tests, new Set([unchanged]))[0], "queue");
});

test("a test that would end too late gives way to one that does not, but never the first two", () => {
  const seconds = (name) => ({ long: 60, short: 3 })[name.split("-")[0]];
  const waiting = ["long-1", "long-2", "long-3", "short-1"], next = (started, began = Date.now()) => nextWithin(waiting, { within: 15, began, started, seconds });
  assert.deepEqual([next(0), next(1), next(2), next(3)], ["long-1", "long-2", "short-1", undefined]);
  assert.deepEqual(waiting, ["long-3"], "what is left is counted, and said");
  assert.equal(next(0, Date.now() - 16_000), undefined, "nothing starts after the time");
});
