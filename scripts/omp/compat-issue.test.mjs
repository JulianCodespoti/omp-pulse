import assert from "node:assert/strict";
import { test } from "node:test";
import { compose, parseReport } from "./compat-issue.mjs";

const RUN = { versions: "v19.2.0 v19.3.0", runUrl: "https://example.test/run/1" };
const widget = { omp: "19.3.0", surface: "Another extension's widget", loses: "what extensions show", detail: "no widget arrived" };
const queue = { omp: "19.3.0", surface: "Queue edits", loses: "the queue controls", detail: "removed the wrong one" };

test("a first break names the version, the surface and what is lost", () => {
  const post = compose(parseReport(`${JSON.stringify(widget)}\n`), RUN);
  assert.equal(post.title, "omp 19.3.0 breaks Another extension's widget");
  assert.match(post.body, /\*\*Another extension's widget\*\* \(omp 19\.3\.0\)\n {2}Pulse loses: what extensions show\n {2}`no widget arrived`/);
  assert.match(post.body, /example\.test\/run\/1/);
});

test("while the issue is open, only what it does not say yet is added", () => {
  const existing = compose([widget], RUN).body;
  assert.equal(compose([widget], { ...RUN, existing }), undefined);
  const post = compose([widget, queue, { ...widget, omp: "19.10.0" }], { ...RUN, existing });
  assert.equal(post.title, undefined);
  assert.ok(post.body.includes("**Queue edits** (omp 19.3.0)"));
  assert.ok(post.body.includes("**Another extension's widget** (omp 19.10.0)"));
  assert.ok(!post.body.includes("**Another extension's widget** (omp 19.3.0)"));
});

test("the title takes the newest version by number, not by text", () => {
  assert.match(compose([{ ...widget, omp: "19.10.0" }, queue], RUN).title, /^omp 19\.10\.0 breaks 2 surfaces/);
});

test("a run that stopped early says so once, instead of looking like a pass", () => {
  const post = compose([], RUN);
  assert.match(post.body, /v19\.2\.0 v19\.3\.0 stopped before its suites finished/);
  assert.equal(compose([], { ...RUN, existing: post.body }), undefined);
});

test("omp's own output cannot mention people or break out of its code span", () => {
  const { body } = compose([{ ...widget, detail: "`@someone\n\n# hi" }], RUN);
  assert.ok(body.includes("` @someone # hi`") || body.includes("`@someone # hi`"));
});
