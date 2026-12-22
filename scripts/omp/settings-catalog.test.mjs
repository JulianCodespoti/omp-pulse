import assert from "node:assert/strict";
import test from "node:test";
import { applyChanges, catalogChanges } from "./settings-catalog.mjs";

const catalog = [
  { key: "a.mode", type: "enum", enum: ["on", "off"], label: "Our label", description: "Ours", tab: "tasks", group: "G" },
  { key: "a.old", type: "boolean", label: "Gone from omp", description: "", tab: "tasks", group: "G" },
  { key: "a.free", type: "string[]", label: "Free text", description: "", tab: "tasks", group: "G" },
];
const ui = { tab: "tasks", group: "G", label: "New", description: "D" };

test("adds labelled settings and new choices, and never drops or rewrites an entry", () => {
  const changes = catalogChanges(catalog, [
    { id: "a.mode", type: "enum", values: ["off", "on", "auto"], ui: { ...ui, label: "omp label" } },
    { id: "a.free", type: "array", values: ["x"], ui },
    { id: "b.new", type: "array", values: ["x", "y"], ui },
    { id: "b.config-only", type: "record" },
    { id: "b.key", type: "string", ui, secret: true },
    { id: "magicKeywords.any", type: "boolean", ui },
  ]);
  const next = applyChanges(catalog, changes);
  assert.deepEqual(next.map((entry) => entry.key), ["a.mode", "a.old", "a.free", "b.new"]);
  assert.deepEqual(next[0].enum, ["on", "off", "auto"]);
  assert.equal(next[0].label, "Our label");
  assert.equal(next[2].enum, undefined, "choices would start refusing text the list accepts today");
  assert.deepEqual(next[3], { key: "b.new", type: "string[]", enum: ["x", "y"], label: "New", description: "D", tab: "tasks", group: "G" });
  assert.deepEqual(catalogChanges(next, []), { added: [], choices: [] });
});
