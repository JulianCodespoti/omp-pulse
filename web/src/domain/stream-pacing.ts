/**
 * Pacing for a streaming reply, and the numbers that say how it went.
 *
 * Providers deliver text in bursts of a few tokens, and some in a single
 * burst of a whole answer after seconds of silence. Painting each burst on
 * arrival reads as lumps, and a pacer that merely drains the backlog quickly
 * turns a burst into a fast fade-in. The pacer decouples arrival from display
 * and sets a speed the eye can follow: text is revealed at the rate that
 * drains the backlog in `REVEAL_TAU_MS`, but never faster than `REVEAL_MAX_CPS`
 * and never slower than `REVEAL_MIN_CPS`. A backlog that would take longer than
 * `REVEAL_LAG_CEIL_MS` at that speed is revealed faster, so a fast model is
 * never shown further behind than that, and a reply that has finished is
 * drained at `REVEAL_FINISH_CPS` or better. Pure and framework-free.
 */

/** Time constant of the ordinary reveal: the speed is the backlog over this. */
export const REVEAL_TAU_MS = 450;
/** Slowest reveal while anything is waiting, so a trickle and the tail of a burst still type steadily. */
export const REVEAL_MIN_CPS = 80;
/** Fastest ordinary reveal: a stream the eye can still follow letter by letter. */
export const REVEAL_MAX_CPS = 240;
/** The most that the display may fall behind the arrival: the pace rises to hold it. */
export const REVEAL_LAG_CEIL_MS = 1500;
/** Once the reply has finished, what is left is shown at least this fast. */
export const REVEAL_FINISH_CPS = 360;
/** Shortest gap between two reveals: each one re-renders the reply's markdown. */
export const REVEAL_COMMIT_MS = 33;

/**
 * Characters to reveal after `dtMs`, with `backlog` characters waiting.
 * `carry` is the fraction not yet spent, so a slow rate still advances.
 * `finishing`: the reply has ended and only the backlog is left.
 */
export function revealBudget(
  backlog: number,
  dtMs: number,
  carry: number,
  finishing = false,
): { chars: number; carry: number } {
  if (backlog <= 0) return { chars: 0, carry: 0 };
  let cps = Math.min(REVEAL_MAX_CPS, Math.max(REVEAL_MIN_CPS, (backlog * 1000) / REVEAL_TAU_MS));
  cps = Math.max(cps, (backlog * 1000) / REVEAL_LAG_CEIL_MS);
  if (finishing) cps = Math.max(cps, REVEAL_FINISH_CPS, (backlog * 1000) / 600);
  const exact = carry + (cps * dtMs) / 1000;
  const chars = Math.min(backlog, Math.floor(exact));
  return { chars, carry: chars === backlog ? 0 : exact - chars };
}

// ---- the live row and the saved row are different components -----------------

/** What a row that is revealing text has drawn so far; `shown` characters of `text`. */
interface Drawing {
  text: string;
  shown: number;
  at: number;
}

/** A saved row appearing within this of a live one's last drawing continues its reveal. */
const HANDOFF_MS = 1500;
const MAX_DRAWINGS = 4;
const drawings: Drawing[] = [];

/**
 * A row drew `shown` characters of `text`. Recorded as it draws, not when it
 * goes away: the saved row that replaces a live one renders before the live
 * one's cleanup runs, so a handoff left at unmount was never there to be found,
 * and the saved row showed the whole reply for a frame before restarting.
 * `text` is held by reference; the prefix is only cut when a row asks.
 */
export function noteDrawing(text: string, shown: number, now: number = performance.now()): void {
  if (shown <= 0) return;
  const at = drawings.findIndex((entry) => text.startsWith(entry.text) || entry.text.startsWith(text));
  if (at >= 0) {
    drawings[at] = { text, shown, at: now };
    return;
  }
  drawings.push({ text, shown, at: now });
  if (drawings.length > MAX_DRAWINGS) drawings.shift();
}

/**
 * A saved row mounting with `text`: how much of it a live row had already
 * drawn, or 0. Only when the saved text really continues what was drawn (the
 * saved copy may be normalised, and then it just shows), and only while
 * something is left to reveal. Not consumed: a row that is remounted
 * mid-reveal finds the same place again.
 */
export function takeHandoff(text: string, now: number = performance.now()): number {
  for (let i = drawings.length - 1; i >= 0; i--) {
    const drawing = drawings[i];
    if (now - drawing.at > HANDOFF_MS) {
      drawings.splice(i, 1);
    } else if (drawing.shown < text.length && text.startsWith(drawing.text.slice(0, drawing.shown))) {
      return drawing.shown;
    }
  }
  return 0;
}

export function resetHandoffs(): void {
  drawings.length = 0;
  streamedHeads.length = 0;
}

// ---- a reply that arrives whole ----------------------------------------------

/** How long what streamed on this page is remembered: the saved row follows the live one within moments. */
const STREAMED_TTL_MS = 15_000;
/** Enough of a reply's start to tell it from another; also the most a record keeps. */
const STREAMED_HEAD = 24;
/** Shorter than this a reply is shown at once: there is nothing to type. */
export const REVEAL_ARRIVAL_MIN = 8;
const MAX_STREAMED = 6;
const streamedHeads: { head: string; at: number }[] = [];

/**
 * A reply is streaming with `text` so far. Its start is remembered so the saved
 * row that replaces it is not typed out a second time: both are drawn from an
 * arrival, and only one that never streamed here (a catch-up after a dropped
 * connection, a provider that sends its text in one piece) should be.
 */
export function noteStreamed(text: string, now: number = performance.now()): void {
  if (text.length < REVEAL_ARRIVAL_MIN) return;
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
  return streamedHeads.some((entry) => now - entry.at <= STREAMED_TTL_MS && (text.startsWith(entry.head) || entry.head.startsWith(text)));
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
