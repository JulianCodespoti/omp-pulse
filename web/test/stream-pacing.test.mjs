import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";

import {
  advanceTo, hasStreamed, noteDrawing, noteReceived, noteShown, noteStreamed, resetHandoffs, resetStreamSmoothness, revealBudget, streamSmoothness, takeHandoff,
  REVEAL_COMMIT_MS, REVEAL_FINISH_CPS, REVEAL_LAG_CEIL_MS, REVEAL_MAX_CPS, REVEAL_MIN_CPS,
} from "../src/domain/stream-pacing.ts";
import { bundleDomFixture, createDomFixture, root } from "./support/react-dom.mjs";

/** Runs the pacer until nothing is waiting; returns what each step revealed and how long it took. */
function drain(backlog, finishing = false) {
  const steps = []; let carry = 0, elapsed = 0;
  for (let i = 0; backlog > 0 && i < 400; i++) {
    const step = revealBudget(backlog, REVEAL_COMMIT_MS, carry, finishing);
    carry = step.carry; backlog -= step.chars; elapsed += REVEAL_COMMIT_MS; steps.push(step.chars);
  }
  assert.equal(backlog, 0, "everything is eventually revealed");
  return { steps, elapsed };
}

test("a burst is typed at a speed the eye can follow, not dropped in at once", () => {
  const { steps, elapsed } = drain(213);
  const fastest = Math.ceil((REVEAL_MAX_CPS * REVEAL_COMMIT_MS) / 1000) + 1;
  assert.ok(Math.max(...steps) <= fastest, `at most ${fastest} characters per step, saw ${Math.max(...steps)}`);
  assert.ok(elapsed >= 800 && elapsed <= 1600, `213 characters took ${elapsed} ms`);
});

test("a trickle still advances at the minimum rate, and nothing waiting costs nothing", () => {
  const { steps, elapsed } = drain(3);
  assert.ok(steps.filter(Boolean).length >= 2, "a few characters are not shown in one step");
  assert.ok(elapsed <= (3 / REVEAL_MIN_CPS) * 1000 + 2 * REVEAL_COMMIT_MS, `took ${elapsed} ms`);
  assert.deepEqual(revealBudget(0, 1000, 0.9), { chars: 0, carry: 0 });
});

test("a long pause reveals the backlog at once instead of replaying it", () => {
  assert.equal(revealBudget(500, 60_000, 0).chars, 500);
});

test("a fast model is never shown further behind than the lag ceiling", () => {
  // 900 characters waiting is 3.75 s at the top ordinary speed: the pace must rise.
  const cps = (revealBudget(900, 1000, 0).chars);
  assert.ok(cps >= (900 * 1000) / REVEAL_LAG_CEIL_MS - 1, `${cps} characters in a second`);
  assert.ok(cps > REVEAL_MAX_CPS);
});

test("a finished reply is drained at the finish speed or better, and faster than a live one", () => {
  const live = drain(240), done = drain(240, true);
  assert.ok(done.elapsed <= (240 / REVEAL_FINISH_CPS) * 1000 + 2 * REVEAL_COMMIT_MS, `finished in ${done.elapsed} ms`);
  assert.ok(done.elapsed < live.elapsed);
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

test("a saved row continues what the live row had drawn, wherever the live row is in its own life, and only if it is the same text", () => {
  resetHandoffs();
  // Drawn as it went, not left behind at unmount: the saved row renders before the live row's cleanup runs.
  noteDrawing("Hello, world! And more", 10, 1_000);
  assert.equal(takeHandoff("Something else entirely", 1_100), 0, "a different reply does not take it");
  assert.equal(takeHandoff("Hello, world!", 1_200), 10);
  assert.equal(takeHandoff("Hello, world!", 1_300), 10, "a row remounted mid-reveal finds the same place again");
  noteDrawing("Hello, world! And more", 14, 1_400);
  assert.equal(takeHandoff("Hello, world! And more", 1_500), 14, "follows the reveal as it advances");
  assert.equal(takeHandoff("Hello, world! And more", 3_000), 0, "a live row that drew long ago is not continued");
  noteDrawing("Hello, world!", 13, 4_000);
  assert.equal(takeHandoff("Hello, world!", 4_100), 0, "nothing left to reveal");
  resetHandoffs();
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
function Probe({ text, live, arrival }) { const r = useRevealedText(text, live, arrival); return h("p", { id: "out", "data-active": String(r.active) }, r.text); }
window.fixture = { act, Probe, h, createRoot };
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
    show: (text, live = true, arrival = false) => act(async () => reactRoot.render(h(Probe, { text, live, arrival }))),
    unmount: async () => { await act(async () => reactRoot.unmount()); mounted = false; },
    remount: async (text, live, arrival = false) => {
      reactRoot = createRoot(w.document.getElementById("root")); mounted = true;
      await act(async () => reactRoot.render(h(Probe, { text, live, arrival })));
    },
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
    assert.ok(now - previous <= 9, "a burst is not painted in one frame");
    if (now > previous) paints++;
    previous = now;
  }
  assert.equal(p.out(), full);
  assert.ok(paints >= 8, `spread over ${paints} paints`);
  await p.tick(REVEAL_COMMIT_MS);
  assert.equal(p.pending(), 0, "the frame loop stops once caught up");
});

test("a reply that settles with text waiting keeps typing it out instead of snapping", async t => {
  const p = await probe(t);
  const full = "Hello, world — this arrived in one burst of text, then the turn ended.";
  await p.show("Hello", true);
  await p.show(full, true);
  await p.tick(REVEAL_COMMIT_MS); await p.tick(REVEAL_COMMIT_MS);
  const before = p.out().length;
  assert.ok(before < full.length);
  await p.show(full, false);
  assert.ok(p.out().length < full.length, "settling does not dump what is left");
  assert.equal(p.active(), true, "still revealing, so the markdown treats it as live");
  await p.untilFull(full);
  assert.equal(p.out(), full);
  await p.tick(REVEAL_COMMIT_MS);
  assert.equal(p.active(), false);
  assert.equal(p.pending(), 0);
});

test("the saved row that replaces the live one carries on from where the live one stopped", async t => {
  resetHandoffs();
  const p = await probe(t);
  const full = "Hello, world — this arrived in one burst of text, then the row was replaced.";
  await p.show("Hello", true);
  await p.show(full, true);
  await p.tick(REVEAL_COMMIT_MS); await p.tick(REVEAL_COMMIT_MS);
  const drawn = p.out();
  assert.ok(drawn.length < full.length);
  await p.unmount();
  await p.remount(full, false);
  assert.equal(p.out(), drawn, "the new row starts where the old one stopped");
  assert.equal(p.active(), true);
  await p.untilFull(full);
  assert.equal(p.out(), full);
  resetHandoffs();
});

test("a reply that is not live is drawn in full, and going live starts from its end", async t => {
  resetHandoffs();
  const p = await probe(t);
  await p.show("settled text", false);
  assert.equal(p.out(), "settled text");
  await p.show("settled text, then more", true);
  assert.equal(p.out(), "settled text", "only what arrives after going live is paced");
  await p.show("settled text, then more", false);
  assert.ok(p.out().length < "settled text, then more".length || p.out() === "settled text, then more");
  await p.untilFull("settled text, then more");
  assert.equal(p.out(), "settled text, then more");
});

test("what streamed here is remembered briefly, by how it begins", () => {
  resetHandoffs();
  noteStreamed("Now checking the date.", 1_000);
  assert.equal(hasStreamed("Now checking the date. And then some more.", 2_000), true, "the saved copy continues it");
  assert.equal(hasStreamed("Now checking the time.", 2_000), false, "another reply is not it");
  assert.equal(hasStreamed("Now checking the date.", 20_000), false, "and it is forgotten");
  noteStreamed("short", 1_000);
  assert.equal(hasStreamed("short", 1_100), false, "too short to matter");
  resetHandoffs();
});

test("a reply that arrives whole is typed out quickly instead of dropped in", async t => {
  resetHandoffs();
  const p = await probe(t);
  const full = "The library tests pass, but the binary tests failed. Checking why.";
  await p.show(full, false, true);
  assert.ok(p.out().length < full.length, "not painted on arrival");
  assert.equal(p.active(), true);
  let previous = p.out().length, paints = 0, frames = 0;
  while (p.out().length < full.length && frames < 60) {
    await p.tick(REVEAL_COMMIT_MS);
    frames++;
    assert.ok(p.out().length >= previous, "never goes backwards");
    if (p.out().length > previous) paints++;
    previous = p.out().length;
  }
  assert.equal(p.out(), full);
  assert.ok(paints >= 3, `typed over ${paints} paints, not one`);
  assert.ok(frames * REVEAL_COMMIT_MS <= 700, `done within 700 ms, took ${frames * REVEAL_COMMIT_MS}`);
  await p.tick(REVEAL_COMMIT_MS);
  assert.equal(p.active(), false);
  resetHandoffs();
});

test("a row told it is arriving only after it mounted (the transcript works that out in a layout effect) is still typed, never seen whole", async t => {
  resetHandoffs();
  const p = await probe(t);
  const full = "The library tests pass, but the binary tests failed. Checking why.";
  await p.show(full, false, false);
  assert.equal(p.out(), full, "mounted as an ordinary row");
  await p.show(full, false, true);
  assert.ok(p.out().length < full.length, "the arrival turns it into a reveal before it can paint whole");
  await p.untilFull(full);
  await p.tick(REVEAL_COMMIT_MS);
  assert.equal(p.active(), false);
  // Going away and coming back as an arrival again is not a second reveal.
  await p.show(full, false, false);
  await p.show(full, false, true);
  assert.equal(p.out(), full, "one reveal per row");
  resetHandoffs();
});

test("a reply that already streamed here is not typed a second time when its saved row arrives", async t => {
  resetHandoffs();
  const p = await probe(t);
  const full = "The first test imports json inside its own function; mine needs the same.";
  await p.show("The first test imports json", true);
  await p.show(full, true);
  await p.untilFull(full);
  await p.tick(REVEAL_COMMIT_MS);
  await p.unmount();
  await p.remount(full, false, true);
  assert.equal(p.out(), full, "the saved row shows what the live row already showed");
  assert.equal(p.active(), false);
  resetHandoffs();
});

test("a short reply, or a row that is not an arrival, is shown at once", async t => {
  resetHandoffs();
  const short = await probe(t);
  await short.show("Done.", false, true);
  assert.equal(short.out(), "Done.");
  const history = await probe(t);
  await history.show("A reply that was already in the history when the chat opened.", false, false);
  assert.equal(history.out(), "A reply that was already in the history when the chat opened.");
  assert.equal(history.active(), false);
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
