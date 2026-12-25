// What the verify-reading-position suites share: the cases, playing them, and finding the shortest schedule that still fails.
// Which phone each of them plays, and how to run one seed or a longer search, is said in e2e/browser/verify-reading-position.mjs.

import { headlessShell, loadPuppeteer } from "./env.mjs";
import { serveReplayPage } from "./scroll-replay/build.mjs";
import { openPhone, play } from "./scroll-replay/drive.mjs";
import { judge } from "./scroll-replay/invariants.mjs";
import { describe, PHONES, scheduleFor, smaller } from "./scroll-replay/schedule.mjs";

/** How many new schedules to search, in place of the fixed cases. */
export const SEEDS = Number(process.env.OMP_PULSE_SCROLL_SEEDS || 0);
const FROM = Number(process.env.OMP_PULSE_SCROLL_FROM || 1);
/** As many browsers at a time, each for this many schedules: one that has been through hundreds gets slower. */
const AT_ONCE = 3;
const BATCH = 25;
const SHRINK_MS = SEEDS ? 120_000 : 30_000;
/** Four times as long as any schedule takes. */
const HUNG_MS = 20_000;

const plain = { rows: 160, held: 40, page: 24, cap: 90, latency: 60, composer: 112, arrive: 0, place: 0, streaming: null };
const up = (at, dy, ms = 300) => ({ at, do: "drag", y: 260, dy, ms, rest: 160 });
const has = (text) => (frames) => frames.some((f) => f.notes.some((note) => note.includes(text)));
/** `count` taps on one and the same fold, the first by someone who was (or was not) at the end. */
const foldsTapped = (count, following) => (frames) => {
  const taps = frames.flatMap((f, i) => (f.notes.some((note) => /lands (on|beside) fold/.test(note)) ? [frames[Math.max(0, i - 1)].follow] : []));
  const toggles = frames.flatMap((f) => f.notes.filter((note) => note.endsWith(" toggles")));
  return taps.length === count && taps[0] === following && toggles.length === count && new Set(toggles).size === 1;
};

/** Two pages within half a second, and the text pushed by more than a line at least as often as in the recording's shortest burst. */
const twoPagesUnderAFinger = (frames) => {
  const landed = frames.filter((f) => f.finger && f.notes.some((note) => note.startsWith("older page"))).map((f) => f.t);
  const pushed = frames.filter((f) => !f.follow && (Math.abs(f.held) >= 24 || f.writes.some(([from, to]) => Math.abs(to - from) >= 24))).length;
  return landed.some((t, i) => i > 0 && t - landed[i - 1] <= 500) && pushed >= 6;
};

/** Older pages went behind a line in place of a long turn's steps, `times` over. */
const linesDrawn = (times) => (frames) => frames.filter((f) => f.shown && f.notes.some((note) => note.startsWith("older page"))).length >= times
  && frames.some((f) => f.blocks.some(([id]) => id.startsWith("steps-")));

/** One and the same line in place of older steps opened and closed. */
const lineTapped = (frames) => {
  const toggles = frames.flatMap((f) => f.notes.filter((note) => /^fold steps-.* toggles$/.test(note)));
  return toggles.length === 2 && toggles[0] === toggles[1];
};

/** The page above came by itself, and not at the first touch. */
const filledByItself = (frames) => {
  const first = (start) => frames.findIndex((f) => f.notes.some((note) => note.startsWith(start)));
  return first("older page") >= 0 && first("older page") < first("finger:");
};

/** What readers reported, each by itself. `happened` keeps a case from passing because nothing took place. */
const REPORTED = [
  { name: "a fold tapped further up opens and closes under the thumb, while a picture above it loads", happened: foldsTapped(2, false),
    schedule: { open: { ...plain, seed: 1 }, finger: [up(100, 380), { at: 700, do: "tapFold", which: 0.4 }, { at: 1500, do: "tapFold", which: 0.4 }], app: [{ at: 760, do: "resize", where: "above", by: 140 }, { at: 1560, do: "resize", where: "above", by: -90 }] } },
  { name: "a fold tapped at the end opens under the thumb instead of being flung up", happened: foldsTapped(1, true),
    schedule: { open: { ...plain, seed: 3 }, finger: [{ at: 100, do: "tapFold", which: 0.9 }], app: [{ at: 160, do: "resize", where: "above", by: 120 }] } },
  { name: "a fold tapped a little above the end opens under the thumb", happened: foldsTapped(1, false),
    schedule: { open: { ...plain, seed: 1 }, finger: [up(100, 60), { at: 700, do: "tapFold", which: 0.9 }], app: [] } },
  { name: "a tap that lands just beside a fold opens it", happened: foldsTapped(2, false),
    schedule: { open: { ...plain, seed: 1 }, finger: [up(100, 380), { at: 700, do: "tapFold", which: 0.4, beside: 5 }, { at: 1500, do: "tapFold", which: 0.4, beside: -5 }], app: [] } },
  { name: "a tap that lands just beside Down goes to the newest message", happened: has("Down is pressed"),
    schedule: { open: { ...plain, seed: 21 }, finger: [up(100, 400), up(700, 400), { at: 1500, do: "latest", beside: -5 }], app: [{ at: 2800, do: "resize", where: "far", by: 60 }] } },
  { name: "a finger that touches the chat while a thumb lies on the composer does not stop it following the reply", happened: (frames) => frames.some((f) => f.streaming && !f.finger && f.t > 1000),
    schedule: { open: { ...plain, seed: 21, streaming: { ms: 2600, every: 30, chunk: 30 } }, finger: [{ at: 200, do: "rest", y: 400, ms: 200, thumb: true }], app: [] } },
  // With reduced motion everything has a transition of 0.01 ms, so what is moved is where it was until the next frame. The end of
  // the scroll area was too: a step that got 4 px shorter as it ended had the browser move the view, and the chat stopped following.
  { name: "with reduced motion, the end of the scroll area is where a growing reply puts it", happened: (frames) => frames.filter((f) => f.notes.includes("the end is measured")).length > 8,
    schedule: { open: { ...plain, seed: 21, calm: true, streaming: { ms: 2600, every: 30, chunk: 30 } }, finger: [], app: Array.from({ length: 24 }, (_, i) => ({ at: 400 + i * 80, do: "measureEnd", chunk: 40 })) } },
  { name: "rows that arrive over a slow link are first seen at the newest message", happened: (frames) => frames.findIndex((f) => f.shown) > 10,
    schedule: { open: { ...plain, seed: 21, arrive: 1200 }, finger: [], app: [] } },
  { name: "pictures that load, and older pages that arrive, leave the newest message in view", happened: has("older rows above"),
    schedule: { open: { ...plain, seed: 21 }, finger: [], app: [{ at: 200, do: "resize", where: "upper", by: 340 }, { at: 500, do: "older", rows: 24, trim: 0 }, { at: 700, do: "resize", where: "far", by: 900 }] } },
  { name: "a reader further up is not moved by a reply being written, older pages, or rows dropped from the window", happened: has("older rows above"),
    schedule: { open: { ...plain, seed: 21, streaming: { ms: 1800, every: 30, chunk: 12 } }, finger: [up(100, 420)], app: [{ at: 700, do: "older", rows: 30, trim: 0 }, { at: 1100, do: "trim", end: "top", rows: 12 }, { at: 1300, do: "resize", where: "above", by: 400 }] } },
  { name: "a finger resting on a chat that is being written holds it still", happened: has("finger: rest"),
    schedule: { open: { ...plain, seed: 21, streaming: { ms: 1500, every: 30, chunk: 30 } }, finger: [{ at: 200, do: "rest", y: 400, ms: 900 }], app: [{ at: 500, do: "keyboard", open: true }] } },
  // As recorded on the owner's phone: the text jumped by 300 to 900 px in 14 frames of a third of a second. The computer's answer is
  // shorter than the saved copy, so the reader is among rows that were never drawn, with a page landing every other moment.
  { name: "older pages landing under a finger, and replies drawn for the first time, move nothing", happened: twoPagesUnderAFinger,
    schedule: { phone: 2, open: { ...plain, seed: 10, held: 18, page: 5, latency: 50 }, finger: [300, 660, 1020, 1380, 1740, 2100, 2460].map((at) => ({ at, do: "fling", y: 230, dy: 500, ms: 320 })), app: [{ at: 70, do: "shorten", rows: 5 }] } },
  { name: "a long turn read upwards keeps the steps being read, whatever the older pages do to it", happened: linesDrawn(2),
    schedule: { phone: 2, open: { ...plain, seed: 1, steps: true, held: 12, page: 12, latency: 120 }, finger: [300, 660, 1020, 1380, 1740].map((at) => ({ at, do: "fling", y: 230, dy: 300, ms: 250 })), app: [] } },
  { name: "the line in place of older steps opens and closes under the thumb", happened: lineTapped,
    schedule: { open: { ...plain, seed: 8, steps: true, rows: 60, held: 60 }, finger: [up(100, 60), { at: 900, do: "tapFold", which: "steps" }, { at: 2600, do: "tapFold", which: "steps" }], app: [] } },
  { name: "leaving a chat part-way up and coming back lands on the same line", happened: has("the chat is read again"),
    schedule: { open: { ...plain, seed: 21 }, finger: [up(100, 400), up(700, 300)], app: [{ at: 1500, do: "leave", rows: 2, away: 120, kept: false }] } },
  { name: "a notification for the open chat shows its newest message, not where the reader had once come back to", happened: has("opened on top of itself"),
    schedule: { open: { ...plain, seed: 21 }, finger: [up(100, 400), { at: 1700, do: "latest" }], app: [{ at: 800, do: "leave", rows: 0, away: 120, kept: true }, { at: 2900, do: "reopen" }] } },
  { name: "a fling that has gone on behind another app shows the text it comes down at in the first frame", happened: (frames) => frames.some((f) => Math.abs(f.reader) > 2000),
    schedule: { phone: 2, open: { ...plain, seed: 40187, rows: 132, held: 35, page: 40, cap: 40 }, finger: [{ at: 142, do: "fling", y: 290, dy: 326, ms: 55 }, { at: 504, do: "fling", y: 490, dy: 375, ms: 100 }], app: [{ at: 720, do: "background", ms: 620 }] } },
  // Folded, the steps of the first page just fill the screen. Most of the time that was all there was, until the first touch: how
  // tall they were was asked before the browser had laid them out.
  ...PHONES.map((_, phone) => ({ name: `a chat of long turns opens with the page above it, before anybody touches it (phone ${phone + 1})`, happened: (frames) => filledByItself(frames) && lineTapped(frames),
    schedule: { phone, open: { ...plain, seed: 1, steps: true, rows: 60, page: 60 }, finger: [up(100, 60), { at: 900, do: "tapFold", which: "steps" }, { at: 2600, do: "tapFold", which: "steps" }], app: [] } })),
];

/** One schedule for each cause found so far: seeds of `scheduleFor` that broke before it was understood. */
const FOUND = [2, 14, 22, 30, 118, 2109, 2165, 2281, 2358, 2536, 2597, 3002, 3039, 3125, 3150, 3204, 3744, 3752, 7079, 7184, 7469, 8327, 11068, 11883, 11948, 12268, 12590, 13087, 13358, 14603, 14661, 15248, 15292, 16242, 40033, 40118, 40187, 40230];

const named = (seed) => ({ name: `seed ${seed}`, seed, schedule: scheduleFor(seed) });
const all = SEEDS
  ? Array.from({ length: SEEDS }, (_, i) => named(FROM + i))
  : [...REPORTED.map((c, i) => ({ ...c, schedule: { phone: i % PHONES.length, ...c.schedule } })), ...FOUND.map(named)];

let site;
const failed = [];
let frames = 0;
/** What a phone's recording of the same would hold: layouts the browser reports, and text put back by a line or more. */
let shifts = 0, putBack = 0;

/** Once in 700 schedules the browser that is drawn on demand stops answering, wherever it is. The same one again, in a new browser. */
async function run(phone, schedule, again = true) {
  let timer;
  const hung = new Promise((resolve) => { timer = setTimeout(resolve, HUNG_MS); });
  const frames = await Promise.race([play(phone.tab, schedule), hung]);
  clearTimeout(timer);
  if (!frames) {
    await phone.tab.close();
    phone.tab = await openPhone(site.url, phone.kind);
    return again ? run(phone, schedule, false) : { frames: [], broken: [{ rule: "browser", t: 0, text: "stopped answering, twice", notes: [] }] };
  }
  const [error] = phone.tab.errors.splice(0);
  return { frames, broken: error ? [{ rule: "page error", t: 0, text: error, notes: [] }] : judge(frames) };
}

/** The shortest schedule that still breaks a rule. Timing is part of it, so each gets three chances to. */
async function shortest(phone, schedule, broken) {
  const until = performance.now() + SHRINK_MS;
  let best = { schedule, broken };
  for (let found = true; found;) {
    found = false;
    for (const candidate of smaller(best.schedule)) {
      for (let i = 0; i < 3 && !found && performance.now() < until; i++) {
        const { broken: still } = await run(phone, candidate);
        if (still.length) { best = { schedule: candidate, broken: still }; found = true; }
      }
      if (found || performance.now() >= until) break;
    }
  }
  return best;
}

async function check(phone, { name, seed, schedule, happened }) {
  const played = await run(phone, schedule);
  frames += played.frames.length;
  for (const frame of played.frames) { shifts += frame.shifts.length; putBack += frame.putBack.length; }
  const idle = happened && !happened(played.frames);
  const ok = !idle && played.broken.length === 0;
  if (ok && SEEDS) return;
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${idle ? " (it did not take place: the generated rows changed)" : ""}`);
  if (ok) return;
  failed.push(name);
  if (idle) return;
  const short = failed.length === 1 ? await shortest(phone, schedule, played.broken) : { schedule, broken: played.broken };
  for (const { rule, t, text, notes } of short.broken.slice(0, 3)) console.log(`      ${rule} at ${Math.round(t)} ms: ${text}${notes.length ? ` (${notes.join("; ")})` : ""}`);
  console.log(describe({ seed: name, ...short.schedule }).replace(/^/gm, "      "));
  if (seed !== undefined) console.log(`      again: OMP_PULSE_SCROLL_SEEDS=1 OMP_PULSE_SCROLL_FROM=${seed} node e2e/browser/verify-reading-position.mjs`);
}

/**
 * Plays the cases of these PHONES, by their index, and says what moved the reader.
 *
 * @returns {Promise<number>} the exit code
 */
export async function replay(phones) {
  await loadPuppeteer();
  if (phones.some((phone) => PHONES[phone].hz > 60) && !headlessShell()) console.log("no chrome-headless-shell (OMP_PULSE_HEADLESS_SHELL): the 120 Hz phone runs at 60 Hz");
  site = await serveReplayPage();
  const waiting = phones.map((phone) => ({ kind: PHONES[phone], cases: all.filter((c) => c.schedule.phone === phone) }));
  const count = waiting.reduce((sum, { cases }) => sum + cases.length, 0);
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let own; (own = waiting.find(({ cases }) => cases.length));) {
      const phone = { kind: own.kind, tab: await openPhone(site.url, own.kind) };
      for (let i = 0, one; i < BATCH && (one = own.cases.shift()); i++) await check(phone, one);
      await phone.tab.close();
    }
  }));
  site.stop();
  console.log(failed.length ? `\n${failed.length} of ${count} schedules moved the reader` : `\n${count} schedules, ${frames} painted frames, none moved the reader`);
  console.log(`${shifts} layouts moved what was on the screen before it was put right, ${putBack} times by the app`);
  return failed.length ? 1 : 0;
}
