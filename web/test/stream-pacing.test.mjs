import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";

import {
  advanceTo, hasStreamed, noteReceived, noteShown, noteStreamed, resetStreamed, resetStreamSmoothness, revealBudget, streamSmoothness,
  REVEAL_COMMIT_MS, REVEAL_MIN_STEP,
} from "../src/domain/stream-pacing.ts";
import { bundleDomFixture, createDomFixture, root } from "./support/react-dom.mjs";

/** Runs the pacer until nothing is waiting; returns what each step revealed and how long it took. */
function drain(backlog, dt = REVEAL_COMMIT_MS) {
  const steps = []; let elapsed = 0;
  for (let i = 0; backlog > 0 && i < 400; i++) {
    const chars = revealBudget(backlog, dt);
    backlog -= chars; elapsed += dt; steps.push(chars);
  }
  assert.equal(backlog, 0, "everything is eventually revealed");
  return { steps, elapsed };
}

test("each step reveals an eighth of what waits, and never fewer than three characters (Tern's pace)", () => {
  assert.equal(revealBudget(800, REVEAL_COMMIT_MS), 100);
  assert.equal(revealBudget(40, REVEAL_COMMIT_MS), 5);
  assert.equal(revealBudget(10, REVEAL_COMMIT_MS), REVEAL_MIN_STEP);
  assert.equal(revealBudget(2, REVEAL_COMMIT_MS), 2, "never more than waits");
  assert.equal(revealBudget(0, 1000), 0, "nothing waiting costs nothing");
});

test("a burst catches up within about a second, spread over many paints", () => {
  const { steps, elapsed } = drain(2000);
  assert.ok(elapsed <= 1500, `2000 characters took ${elapsed} ms`);
  assert.ok(steps.length >= 15, `over ${steps.length} paints`);
  assert.ok(steps[0] < 2000 / 4, "not dropped in at once");
});

test("a steady fast model is shown a few hundred milliseconds behind, with no speed cap", () => {
  // 400 characters a second arriving in 12-character slices every 30 ms.
  let backlog = 0, worst = 0;
  for (let t = 0; t < 10_000; t += REVEAL_COMMIT_MS) {
    backlog += 400 * REVEAL_COMMIT_MS / 1000;
    backlog -= revealBudget(Math.floor(backlog), REVEAL_COMMIT_MS);
    worst = Math.max(worst, backlog);
  }
  assert.ok(worst / 400 * 1000 < 400, `at most ${Math.round(worst / 400 * 1000)} ms behind`);
});

test("a late step reveals what the missed steps would have, so a dropped frame does not slow the reveal", () => {
  const late = revealBudget(800, REVEAL_COMMIT_MS * 3);
  let backlog = 800;
  for (let i = 0; i < 3; i++) backlog -= revealBudget(backlog, REVEAL_COMMIT_MS);
  assert.ok(Math.abs(late - (800 - backlog)) <= 3, `${late} vs ${800 - backlog}`);
  assert.equal(revealBudget(500, 60_000), 500, "a long pause reveals the backlog at once instead of replaying it");
});

test("a link's destination, a formula and a table row are revealed whole", () => {
  const link = "See [the docs](https://example.com/a/long/path) for more.";
  const inDest = link.indexOf("example");
  assert.equal(advanceTo(link, 0, inDest), link.indexOf(")") + 1, "the destination is never half drawn");
  const open = "See [the docs](https://exam";
  assert.equal(advanceTo(open, 0, open.length), open.indexOf("]"), "an unfinished destination waits, its text at the `]`");
  assert.equal(advanceTo(open, open.indexOf("]"), 5), open.indexOf("]"), "no progress until it arrives");

  const maths = "Energy: $$E = mc^2$$ holds.";
  assert.equal(advanceTo(maths, 0, maths.indexOf("mc")), maths.lastIndexOf("$$") + 2);
  const openMaths = "Energy: $$E = mc";
  assert.equal(advanceTo(openMaths, 0, openMaths.length), openMaths.indexOf("$$"));

  const table = "Intro\n\n| a | b |\n|---|---|\n| 1 | 2 |\n";
  const row = table.indexOf("| 1");
  assert.equal(advanceTo(table, row, 3), table.length, "a row appears in one step");
  const halfRow = "| a | b |\n|---|---|\n| 1 |";
  assert.equal(advanceTo(halfRow, halfRow.lastIndexOf("\n") + 1, 2), halfRow.lastIndexOf("\n") + 1, "a half row waits");

  const prose = "Plain prose with (parentheses] and a price of $5.";
  for (let i = 1; i <= prose.length; i++) assert.equal(advanceTo(prose, 0, i), i, "ordinary text is not held");
});

test("a reveal never ends inside an emoji, a flag or an accented letter", () => {
  const text = "ab👨‍👩‍👧‍👦cd🇦🇺e\u0065\u0301f";
  const boundaries = new Set([0]);
  for (const part of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)) boundaries.add(part.index + part.segment.length);
  for (let from = 0, steps = 0; from < text.length && steps < 40; steps++) {
    const next = advanceTo(text, from, 1);
    assert.ok(next > from, "always makes progress");
    assert.ok(boundaries.has(next), `index ${next} is a cluster boundary`);
    from = next;
  }
  assert.equal(advanceTo(text, 0, 10_000), text.length);
});

test("smoothness reports the gap between paints and the lag behind arrival, ignoring provider stalls", () => {
  resetStreamSmoothness();
  assert.equal(streamSmoothness(), null);
  noteReceived(40, 0);
  for (let i = 1; i <= 8; i++) noteShown(i * 5, 5, i * 33);
  noteShown(41, 1, 5_000);
  const smooth = streamSmoothness();
  assert.equal(smooth.commits, 9);
  assert.equal(smooth.p95GapMs, 33, "a 4.7 s stall is the provider, not the pacer");
  assert.equal(smooth.maxChars, 5);
  assert.ok(smooth.medianLagMs > 0);
  resetStreamSmoothness();
});

const require = createRequire(resolve(root, "web/package.json"));
const code = await bundleDomFixture(`
import { createElement as h, act } from ${JSON.stringify(require.resolve("react"))};
import { createRoot } from ${JSON.stringify(require.resolve("react-dom/client"))};
import { useRevealedText } from ${JSON.stringify(resolve(root, "web/src/app/parts/use-revealed-text.ts"))};
import { hasStreamed } from ${JSON.stringify(resolve(root, "web/src/domain/stream-pacing.ts"))};
function Probe({ text, live, paced }) { const r = useRevealedText(text, live, paced); return h("p", { id: "out", "data-active": String(r.active) }, r.text); }
window.fixture = { act, Probe, h, createRoot, hasStreamed };
`);

async function probe(t) {
  const dom = createDomFixture(code), w = dom.window;
  const frames = new Map(); let next = 0, cancels = 0;
  w.requestAnimationFrame = callback => { frames.set(++next, callback); return next; };
  w.cancelAnimationFrame = id => { if (frames.delete(id)) cancels += 1; };
  const { act, Probe, h, createRoot } = w.fixture;
  let reactRoot = createRoot(w.document.getElementById("root")), mounted = true;
  t.after(async () => { if (mounted) await act(async () => reactRoot.unmount()); dom.close(); });
  let clock = 1_000;
  return {
    show: (text, live = true, paced = true) => act(async () => reactRoot.render(h(Probe, { text, live, paced }))),
    unmount: async () => { await act(async () => reactRoot.unmount()); mounted = false; },
    hide: () => act(async () => {
      Object.defineProperty(w.document, "visibilityState", { configurable: true, get: () => "hidden" });
      w.document.dispatchEvent(new w.Event("visibilitychange"));
    }),
    /** The page's own copy of the pacing module: the fixture is bundled separately. */
    hasStreamed: text => w.fixture.hasStreamed(text),
    out: () => w.document.getElementById("out").textContent,
    active: () => w.document.getElementById("out").getAttribute("data-active") === "true",
    /** Run every pending frame with the clock advanced by `ms`. */
    async tick(ms) {
      clock += ms;
      const pending = [...frames.values()]; frames.clear();
      await act(async () => { for (const callback of pending) callback(clock); });
    },
    pending: () => frames.size,
    cancels: () => cancels,
    async untilFull(full, limit = 80) {
      for (let i = 0; i < limit && this.out().length < full.length; i++) await this.tick(REVEAL_COMMIT_MS);
    },
  };
}

test("live text arrives whole but is drawn a little at a time, then completes", async t => {
  const p = await probe(t);
  const full = "Hello, world — this arrived in one burst of text.";
  await p.show("Hello", true);
  assert.equal(p.out(), "Hello", "text already on screen when streaming starts is not replayed");
  await p.show(full, true);
  assert.equal(p.out(), "Hello", "the burst is not painted on arrival");
  let previous = p.out().length, paints = 0;
  for (let i = 0; i < 80 && p.out().length < full.length; i++) {
    await p.tick(REVEAL_COMMIT_MS);
    const now = p.out().length;
    assert.ok(now >= previous, "never goes backwards");
    assert.ok(now - previous <= Math.max(REVEAL_MIN_STEP, Math.ceil((full.length - previous) / 8)) + 4, "a burst is not painted in one frame");
    if (now > previous) paints++;
    previous = now;
  }
  assert.equal(p.out(), full);
  assert.ok(paints >= 6, `spread over ${paints} paints`);
  await p.tick(REVEAL_COMMIT_MS);
  assert.equal(p.pending(), 0, "the frame loop stops once caught up");
});

test("a reply that stops streaming shows whole at once, as Tern's does", async t => {
  const p = await probe(t);
  const full = "Hello, world — this arrived in one burst of text, then the turn ended.";
  await p.show("Hello", true);
  await p.show(full, true);
  await p.tick(REVEAL_COMMIT_MS);
  assert.ok(p.out().length < full.length);
  await p.show(full, false);
  assert.equal(p.out(), full, "nothing is left to type after the end");
  assert.equal(p.active(), false);
  assert.equal(p.pending(), 0, "and the frame loop is gone");
});

test("a reply that is not live is drawn in full, and going live paces only what comes after", async t => {
  const p = await probe(t);
  await p.show("settled text", false);
  assert.equal(p.out(), "settled text");
  await p.show("settled text, then more", true);
  assert.equal(p.out(), "settled text", "only what arrives after going live is paced");
  await p.untilFull("settled text, then more");
  assert.equal(p.out(), "settled text, then more");
});

test("unpaced (Instant and the other modes) draws what arrives, and still records the stream for the saved row", async t => {
  const p = await probe(t);
  const full = "The first test imports json inside its own function.";
  await p.show("The first", true, false);
  await p.show(full, true, false);
  assert.equal(p.out(), full);
  assert.equal(p.active(), false);
  assert.equal(p.pending(), 0);
  assert.equal(p.hasStreamed(full), true, "the saved row will not play an entrance");
});

test("what streamed here is remembered briefly, by how it begins", () => {
  resetStreamed();
  noteStreamed("Now checking the date.", 1_000);
  assert.equal(hasStreamed("Now checking the date. And then some more.", 2_000), true, "the saved copy continues it");
  assert.equal(hasStreamed("Now checking the time.", 2_000), false, "another reply is not it");
  assert.equal(hasStreamed("Now checking the date.", 20_000), false, "and it is forgotten");
  noteStreamed("short", 1_000);
  assert.equal(hasStreamed("short", 1_100), false, "too short to matter");
  resetStreamed();
});

test("a hidden page shows everything at once: its frames do not run", async t => {
  const p = await probe(t);
  const full = "Hello, world — this arrived in one burst while the page was hidden.";
  await p.show("Hello", true);
  await p.show(full, true);
  assert.ok(p.out().length < full.length);
  await p.hide();
  assert.equal(p.out(), full);
});

test("incoming text chunks do not cancel and re-register an active reveal rAF loop", async t => {
  const p = await probe(t);
  await p.show("Start", true);
  await p.show("Start of a longer streamed reply", true);
  assert.equal(p.pending(), 1);
  const before = p.cancels();
  await p.show("Start of a longer streamed reply that keeps growing", true);
  await p.show("Start of a longer streamed reply that keeps growing steadily", true);
  assert.equal(p.cancels(), before, "new chunks must not tear down the in-flight rAF");
  assert.equal(p.pending(), 1);
});

test("a finishing older reveal does not clobber the active live run's smoothness stats", () => {
  resetStreamSmoothness();
  noteReceived(40, 0, 1);
  for (let i = 1; i <= 5; i++) noteShown(i * 5, 5, i * 33, 1);
  // A second reveal instance starts; samples from run 1 finishing must not corrupt run 2.
  noteReceived(30, 200, 2);
  noteShown(30, 5, 210, 1);
  for (let i = 1; i <= 5; i++) noteShown(i * 6, 6, 200 + i * 33, 2);
  const smooth = streamSmoothness();
  assert.equal(smooth.commits, 5);
  assert.equal(smooth.maxChars, 6);
  resetStreamSmoothness();
});
