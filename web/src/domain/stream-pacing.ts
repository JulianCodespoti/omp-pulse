/**
 * Pacing for a streaming reply, and the numbers that say how it went.
 *
 * Providers deliver text in bursts of a few tokens, and some in a single
 * burst of a whole answer after seconds of silence. Painting each burst on
 * arrival reads as lumps. The pacer is Tern's (its `md` node: "30 steps a
 * second, each at least three characters and an eighth of what waits, so a
 * burst catches up within about a second"): every `REVEAL_COMMIT_MS` step
 * reveals an eighth of the backlog, never fewer than `REVEAL_MIN_STEP`
 * characters. Display lag therefore follows the arrival rate instead of a
 * speed cap: a steady model is shown a few hundred milliseconds behind, and
 * a burst drains geometrically.
 *
 * The pacer this replaced capped the speed at 240 characters a second, below
 * what current models produce, so the backlog climbed to its 1.5 s lag ceiling
 * on every long reply, and after the reply ended it kept typing the remaining
 * second at a finishing speed and handed its place to the saved row through a
 * table of drawings. The reply now shows whole the moment it stops streaming,
 * as Tern's does, and there is nothing to hand over. Pure and framework-free.
 */

/** Shortest gap between two reveals: each one re-renders the reply's markdown. 30 steps a second. */
export const REVEAL_COMMIT_MS = 33;
/** Each step reveals at least this many characters while anything waits. */
export const REVEAL_MIN_STEP = 3;
/** Each step reveals this share of what waits. */
export const REVEAL_SHARE = 1 / 8;

/**
 * Characters to reveal after `dtMs`, with `backlog` characters waiting: an
 * eighth of the backlog per `REVEAL_COMMIT_MS`, compounded when a step comes
 * late (a dropped frame does not slow the reveal), and at least
 * `REVEAL_MIN_STEP`.
 */
export function revealBudget(backlog: number, dtMs: number): number {
  if (backlog <= 0) return 0;
  const steps = Math.max(1, dtMs / REVEAL_COMMIT_MS);
  const share = 1 - (1 - REVEAL_SHARE) ** steps;
  return Math.min(backlog, Math.max(REVEAL_MIN_STEP, Math.ceil(backlog * share)));
}

// ---- the saved row that replaces a live one -----------------------------------

/** How long what streamed on this page is remembered: the saved row follows the live one within moments. */
const STREAMED_TTL_MS = 15_000;
/** Enough of a reply's start to tell it from another; also the most a record keeps. */
const STREAMED_HEAD = 24;
/** Shorter than this a reply's start says too little to recognise it. */
const STREAMED_MIN = 8;
const MAX_STREAMED = 6;
const streamedHeads: { head: string; at: number }[] = [];

/**
 * A reply is streaming with `text` so far. Its start is remembered so the saved
 * row that replaces it (a different component) does not play an entrance: it
 * continues what was already on screen. Only a reply that never streamed here
 * (a catch-up after a dropped connection, a provider that sends its text in one
 * piece) arrives as a new row.
 */
export function noteStreamed(text: string, now: number = performance.now()): void {
  if (text.length < STREAMED_MIN) return;
  const head = text.slice(0, STREAMED_HEAD);
  const at = streamedHeads.findIndex((entry) => head.startsWith(entry.head) || entry.head.startsWith(head));
  if (at >= 0) {
    if (head.length > streamedHeads[at].head.length) streamedHeads[at].head = head;
    streamedHeads[at].at = now;
    return;
  }
  streamedHeads.push({ head, at: now });
  if (streamedHeads.length > MAX_STREAMED) streamedHeads.shift();
}

/** Whether a reply that starts like `text` streamed on this page just now. */
export function hasStreamed(text: string, now: number = performance.now()): boolean {
  if (text.length < STREAMED_MIN) return false;
  return streamedHeads.some((entry) => now - entry.at <= STREAMED_TTL_MS && (text.startsWith(entry.head) || entry.head.startsWith(text)));
}

export function resetStreamed(): void {
  streamedHeads.length = 0;
}

const segmenter: Intl.Segmenter | null = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : null;

/** How far past the target a grapheme cluster is searched for its end. */
const CLUSTER_WINDOW = 32;

/**
 * The index `chars` characters after `from`, moved forward to the end of the
 * grapheme cluster it lands in: an emoji, a flag or an accented letter is
 * never shown half-drawn. `from` must itself be a boundary.
 */
export function advanceTo(text: string, from: number, chars: number): number {
  return Math.max(from, keepWhole(text, clusterEnd(text, from, chars)));
}

function clusterEnd(text: string, from: number, chars: number): number {
  const target = Math.min(text.length, from + chars);
  if (target >= text.length) return text.length;
  if (segmenter) {
    const end = Math.min(text.length, target + CLUSTER_WINDOW);
    for (const { index, segment } of segmenter.segment(text.slice(from, end))) {
      const cut = from + index + segment.length;
      if (cut >= target) return cut;
    }
    return end;
  }
  const last = text.charCodeAt(target - 1);
  return last >= 0xd800 && last <= 0xdbff ? target + 1 : target;
}

/** How far a unit's end is looked for: past this it is drawn as it comes. */
const UNIT_WINDOW = 2048;

/**
 * `cut` moved off the inside of a unit that Tern draws whole: a link's
 * destination, a formula and a table row. Typing them out drew a link that
 * pointed nowhere, then somewhere half-written; a formula that failed to
 * parse until its closing `$$`; and a row that the live markdown buffer holds
 * back anyway, so the pacer spent steps on text nobody saw and then the row
 * popped in. When the unit has arrived whole the cut moves to its end; when it
 * has not, the cut moves back to its start and waits for it.
 */
function keepWhole(text: string, cut: number): number {
  if (cut <= 0) return cut;
  const lineStart = text.lastIndexOf("\n", cut - 1) + 1;
  const lineEndAt = text.indexOf("\n", cut);
  const lineEnd = lineEndAt < 0 ? text.length : lineEndAt;

  // A table row: the line opens with a pipe.
  if (/^ {0,3}\|/.test(text.slice(lineStart, Math.min(lineEnd, lineStart + 4)))) {
    if (cut === lineStart) return cut;
    return lineEndAt >= 0 ? lineEndAt + 1 : lineStart;
  }

  // A formula: `$$`, `\[` or `\(` opened in this block and not yet closed.
  const blockAt = text.lastIndexOf("\n\n", cut - 1);
  const blockStart = blockAt < 0 ? 0 : blockAt + 2;
  const formula = openFormula(text, blockStart, cut);
  if (formula) {
    const close = text.indexOf(formula.close, cut);
    if (close >= 0 && close - cut <= UNIT_WINDOW) return close + formula.close.length;
    if (close < 0) return formula.start;
  }

  // A link's destination: `](` before the cut on this line, its `)` not yet passed.
  const dest = text.lastIndexOf("](", cut - 1);
  if (dest >= lineStart && dest + 2 <= cut) {
    const close = text.indexOf(")", dest + 2);
    if (close >= cut && close <= lineEnd && close - cut <= UNIT_WINDOW) return close + 1;
    // Not arrived yet: the link text waits at its `]`.
    if (close < 0 && lineEndAt < 0) return dest;
  }
  return cut;
}

function openFormula(text: string, start: number, cut: number): { start: number; close: string } | null {
  let open: { start: number; close: string } | null = null;
  for (let i = start; i < cut - 1; i++) {
    const pair = text.slice(i, i + 2);
    if (open) {
      if (pair === open.close) { open = null; i++; }
    } else if (pair === "$$") { open = { start: i, close: "$$" }; i++; }
    else if (pair === "\\[") { open = { start: i, close: "\\]" }; i++; }
    else if (pair === "\\(") { open = { start: i, close: "\\)" }; i++; }
  }
  return open;
}

// ---- measurement -----------------------------------------------------------

interface Commit {
  t: number;
  chars: number;
  lag: number;
}

const MAX_SAMPLES = 300;
/** A longer pause than this is the provider stalling, not the pacer. */
const STALL_MS = 500;

let received: { t: number; len: number }[] = [];
let commits: Commit[] = [];
/** The reveal instance whose samples are currently recorded, so concurrent parts do not reset each other. */
let activeRun = 0;

/** The reply now holds `len` characters. A shorter reply or a new live run starts a fresh sample. */
export function noteReceived(len: number, now: number = performance.now(), runId = 0): void {
  const last = received.at(-1);
  if (runId !== activeRun || (last && len < last.len)) {
    activeRun = runId;
    received = [];
    commits = [];
  } else if (last && len === last.len) return;
  received.push({ t: now, len });
  if (received.length > MAX_SAMPLES) received.shift();
}

/** `chars` more characters were painted, `shown` in all. */
export function noteShown(shown: number, chars: number, now: number = performance.now(), runId = 0): void {
  if (runId !== activeRun) return;
  const arrived = received.find((sample) => sample.len >= shown);
  commits.push({ t: now, chars, lag: arrived ? Math.max(0, now - arrived.t) : 0 });
  if (commits.length > MAX_SAMPLES) commits.shift();
}

export interface StreamSmoothness {
  /** Paints in the sample. */
  commits: number;
  /** 95th percentile gap between paints, stalls excluded. */
  p95GapMs: number;
  /** Most characters one paint added. */
  maxChars: number;
  /** Median time from a character arriving to it being painted. */
  medianLagMs: number;
}

function percentile(values: number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
}

/** How the recent paced stream went on this device, or null before one has. */
export function streamSmoothness(): StreamSmoothness | null {
  if (commits.length < 4) return null;
  const gaps: number[] = [];
  for (let i = 1; i < commits.length; i++) {
    const gap = commits[i].t - commits[i - 1].t;
    if (gap < STALL_MS) gaps.push(gap);
  }
  return {
    commits: commits.length,
    p95GapMs: Math.round(percentile(gaps, 0.95)),
    maxChars: Math.max(...commits.map((commit) => commit.chars)),
    medianLagMs: Math.round(percentile(commits.map((commit) => commit.lag), 0.5)),
  };
}

export function resetStreamSmoothness(): void {
  activeRun = 0;
  received = [];
  commits = [];
}
