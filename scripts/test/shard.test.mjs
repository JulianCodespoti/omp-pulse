import assert from "node:assert/strict";
import { test } from "node:test";
import { shardOf } from "./shard.mjs";

test("the parts together are every test, once", () => {
  const tests = Array.from({ length: 11 }, (_, i) => `test-${i}`);
  for (const n of [1, 4, 8, 12]) {
    const parts = Array.from({ length: n }, (_, i) => tests.filter(shardOf(`${i + 1}/${n}`)));
    assert.deepEqual(parts.flat().sort(), tests.toSorted(), `${n} parts`);
  }
});

test("a part that does not exist is refused, or its tests would never run", () => {
  for (const text of ["0/4", "5/4", "1/0", "1", "", undefined, "1/4x", "-1/4"]) assert.equal(shardOf(text), null, String(text));
});
