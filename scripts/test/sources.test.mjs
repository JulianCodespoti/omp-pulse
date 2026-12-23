// What counts as a change of a piece of the web client, and what does not. Every
// "does not" here is a test that is left out of a run.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { Sources } from "./sources.mjs";

const TREE = {
  "limits.ts": `export const LIMIT = 5;\nexport const OTHER = 1;\n`,
  "index.ts": `export { LIMIT as MOST } from "./limits";\n`,
  "list.tsx": `
import { MOST } from "@/index";
import { OTHER } from "./limits";
const label = (n: number) => \`\${n} rows\`;
register("list");
/** Shows the rows. */
export function List({ rows }: { rows: string[] }) {
  const tap = () => { open(rows[0]); };
  return <ul onClick={tap}>{rows.slice(0, MOST).map((row) => <li key={row}>{row}</li>)}</ul>;
}
export function Count({ rows }: { rows: string[] }) {
  return <p>{label(rows.length)}</p>;
}
`,
};

/** The pieces of list.tsx by name, after `edits` of the tree. */
function pieces(t, edits = {}) {
  const root = mkdtempSync(join(tmpdir(), "sources-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries({ ...TREE, ...edits })) {
    mkdirSync(dirname(join(root, "web/src", name)), { recursive: true });
    writeFileSync(join(root, "web/src", name), text);
  }
  const sources = new Sources(root), file = sources.file("web/src/list.tsx");
  const at = (text) => sources.functionHash(file, file.functionAt(file.text.indexOf(text)));
  return { List: at("const tap"), tap: at("open("), row: at("<li"), Count: at("<p>"), label: at("${n}"), load: sources.effectsHash(file) };
}
const changed = (t, edits) => {
  const before = pieces(t), after = pieces(t, edits);
  return Object.keys(before).filter((name) => before[name] !== after[name]);
};
const inList = (from, to) => {
  assert.ok(TREE["list.tsx"].includes(from), from);
  return { "list.tsx": TREE["list.tsx"].replace(from, to) };
};

test("an edited function is that piece, not those around or beside it", (t) => {
  assert.deepEqual(changed(t, inList("open(rows[0])", "open(rows[1])")), ["tap"]);
  assert.deepEqual(changed(t, inList("rows.slice(0, MOST)", "rows.slice(1, MOST)")), ["List"]);
});
test("a comment, or a function that is only moved, changes nothing", (t) => {
  assert.deepEqual(changed(t, inList("/** Shows the rows. */", "/** Shows some rows. */\n// and more\n")), []);
});
test("a constant changes whoever reads it, through any chain of imports", (t) => {
  assert.deepEqual(changed(t, { "limits.ts": TREE["limits.ts"].replace("5", "6") }), ["List"]);
});
test("an import that now comes from elsewhere changes whoever uses it", (t) => {
  assert.deepEqual(changed(t, { "index.ts": `export { OTHER as MOST } from "./limits";\n` }), ["List"]);
});
test("what a file does when it is loaded is a piece of its own", (t) => {
  assert.deepEqual(changed(t, inList(`register("list")`, `register("rows")`)), ["load"]);
});
test("a new function touches nobody who does not call it", (t) => {
  assert.deepEqual(changed(t, { "list.tsx": `${TREE["list.tsx"]}export function Extra() { return null; }\n` }), []);
});
