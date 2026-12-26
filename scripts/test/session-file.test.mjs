import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readSessionEntries } from "../../e2e/lib/session-file.mjs";
import { until } from "../../e2e/lib/wait.mjs";

function session(t, text) {
  const folder = mkdtempSync(join(tmpdir(), "chat-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, "test.jsonl");
  writeFileSync(file, text);
  return file;
}

const user = { message: { role: "user" } };
const reply = { message: { role: "assistant", content: "a".repeat(16000) } };
const line = JSON.stringify(reply);

test("the next read sees the whole answer after a short read in the middle of a string", (t) => {
  // Where the new-chat suite caught omp writing on a hosted runner.
  const cut = 15297;
  const file = session(t, `${JSON.stringify(user)}\n${line.slice(0, cut)}`);
  assert.equal(readSessionEntries(file), undefined);
  appendFileSync(file, line.slice(cut));
  assert.deepEqual(readSessionEntries(file), [user, reply]);
  appendFileSync(file, "\r\n");
  assert.deepEqual(readSessionEntries(file), [user, reply]);
});

test("a file being rewritten can be empty before it has its first line", (t) => {
  const file = session(t, "");
  assert.equal(readSessionEntries(file + ".missing"), undefined);
  assert.deepEqual(readSessionEntries(file), []);
  appendFileSync(file, JSON.stringify(user) + "\n");
  assert.deepEqual(readSessionEntries(file), [user]);
});

test("a permanently torn tail cannot pass on a reply from an earlier line", async (t) => {
  const file = session(t, `${line}\n{`);
  await assert.rejects(until("a complete session", () => readSessionEntries(file), { timeout: 0 }), /gave up waiting for a complete session/);
});

test("a malformed line ending in a newline is an error, even before an unfinished line", (t) => {
  const file = session(t, "{\n");
  assert.throws(() => readSessionEntries(file), SyntaxError);
  appendFileSync(file, "{");
  assert.throws(() => readSessionEntries(file), SyntaxError);
});
