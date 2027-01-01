import assert from "node:assert/strict";
import test from "node:test";
import { pictureName, picturePairs, similarShape } from "../src/domain/picture-pairs.ts";

const pairs = (...pictures) => picturePairs(pictures.map((p) => typeof p === "string" ? pictureName(p) : pictureName(p.alt, p.path)));

test("names outrank adjacency and the order in which the agent showed the results", () => {
  assert.deepEqual(pairs(
    { alt: "Updated homepage", path: "shots/after_hero.png" },
    "Menu (before)", "The log after restarting", "MENU – After",
    { alt: "Initial render", path: "shots/Hero-before.png" },
  ), [{ before: 1, after: 3 }, { before: 4, after: 0 }]);
  assert.deepEqual(pairs({ alt: "Home (before)", path: "artifacts/149.jpg" }, { alt: "Home (after)", path: "artifacts/151.jpg" }), [{ before: 0, after: 1 }]);
  assert.deepEqual(pairs({ alt: "Home (before)", path: "new-dashboard/149.png" }, { alt: "Home (after)", path: "new-dashboard/151.png" }), [{ before: 0, after: 1 }]);
});

test("screenshots from desktop, designer and test runner", () => {
  for (const [left, right] of [
    ["Before", "after"], ["old toolbar", "Toolbar: NEW"],
    ["C:\\runs\\baseline\\nav-dark.png", "C:\\runs\\current\\nav-dark.png"],
    ["https://example.org/ui/form.expected.png?build=16", "https://example.org/ui/form.actual.png?build=18"],
    ["Pricing, v1.webp", "pricing-v2.png"], ["注文 before", "注文 after"],
  ]) {
    assert.deepEqual(pairs(left, right), [{ before: 0, after: 1 }], left);
    assert.deepEqual(pairs(right, left), [{ before: 1, after: 0 }], right);
  }
});

test("whole words, same family, same subject and same folder only", () => {
  for (const [left, right] of [
    ["before.png", "new.png"], ["baseline.png", "actual.png"], ["v1.png", "v20.png"],
    ["beforeprint", "afterprint"], ["folder.png", "fnewer.png"], ["old news", "newspaper"],
    ["account-before.png", "checkout-after.png"], ["home (before, dark)", "home (after, light)"],
    ["Before: issue #312", "After: issue #420"], ["Before? Navigation", "After? Search"],
    ["catalogue/before.png", "checkout/after.png"], ["status 200", "status 201"],
    ["before", "before"], ["Agent screenshot", "Agent screenshot"], ["", ""],
    [{ path: "home-old.png", alt: "Before" }, { path: "orders-new.png", alt: "After" }],
  ]) assert.deepEqual(pairs(left, right), [], JSON.stringify([left, right]));
});

test("one comparison per picture, even for repeated rounds", () => {
  assert.deepEqual(pairs("Before", "After", "Before", "After", "After"), [{ before: 0, after: 1 }, { before: 2, after: 3 }]);
});

test("only a decoded neighbour of nearly the same shape is worth suggesting", () => {
  assert.ok(similarShape(390 / 844, 1170 / 2460));
  assert.ok(!similarShape(390 / 844, 390 / 720));
  assert.ok(!similarShape(16 / 9, 9 / 16));
  assert.ok(!similarShape(undefined, undefined));
  assert.ok(!similarShape(1, undefined));
});
