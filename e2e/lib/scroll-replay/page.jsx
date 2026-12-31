// The page the reading-position replay drives: the production viewport, loaders, send anchor, folds of a long
// turn's steps, reading-position restore and Down button, around generated rows shaped like a real chat's.
//
// Everything that decides a scroll position here is production code. Only the
// rows, the history they come from and the stand-in for the composer are made up.
// The page also records what was PAINTED: one sample per frame, read after layout and
// every correction and before the paint, together with who moved the scroller since the last.
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import "@/styles.css";
import { LoadEarlier } from "@/app/LoadEarlier";
import { LoadLater } from "@/app/LoadLater";
import { scrollToTarget } from "@/app/chat/message-navigation";
import { CURTAINED } from "@/app/chat/OpenReveal";
import { placeLeft, ReadingPosition } from "@/app/chat/ReadingPosition";
import { SendAnchor } from "@/app/chat/SendAnchor";
import { foldedUntil, useStepFolds } from "@/app/chat/step-folds";
import { ThumbNav } from "@/app/chat/ThumbNav";
import { useBlurComposerOnScroll } from "@/app/composer/blur-on-scroll";
import { Conversation, ConversationContent } from "@/components/ai-elements/conversation";
import { useTranscriptViewport } from "@/components/ai-elements/transcript-viewport";
import { takeRows } from "@/platform/telemetry";

// ---- Repeatable chance -----------------------------------------------------

/** mulberry32: small, seeded, and the same in every browser. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const WORDS = "the retry budget is read once per request and decremented on every attempt so a request that fails three times stops instead of looping while queue worker drains its backlog before new session opens".split(" ");
const words = (random, n) => Array.from({ length: n }, () => WORDS[Math.floor(random() * WORDS.length)]).join(" ");

// ---- Rows ------------------------------------------------------------------

/**
 * Row `n` of the endless history of chat `seed`. A pure function of both, so a
 * page read twice is the same page. Shapes and rough frequencies follow a real
 * tool-heavy chat: many one-line folds, some prose, the odd reply several screens tall.
 * Or a chat of long turns, in which an agent says a sentence about each step it takes.
 */
function rowSpec(seed, n) {
  const random = rng(Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(n + 1_000_003, 0xc2b2ae35));
  const id = `e${n}`;
  const part = (kind, i, more) => ({ kind, id: `${id}.${i}`, ...more });
  const roll = random();
  const { steps } = config;
  if (roll < (steps ? 0.02 : 0.22)) return { n, id, role: "user", parts: [part("text", 0, { text: words(random, 4 + Math.floor(random() * (random() < 0.2 ? 90 : 24))) })] };
  if (roll < 0.5) return { n, id, role: "run", parts: [part("fold", 0, { label: `Worked for ${1 + Math.floor(random() * 50)}s`, height: 60 + Math.floor(random() * 500) })] };
  const parts = [];
  const count = roll < (steps ? 0.88 : 0.62) ? 1 : roll < (steps ? 0.97 : 0.9) ? 2 + Math.floor(random() * 5) : 9 + Math.floor(random() * 16);
  for (let i = 0; i < count; i++) {
    const kind = random();
    // `late`: ms after mounting that a block takes its final size (a fence that
    // gets highlighted, a picture that arrives). Zero: it has its size at once.
    if (kind < 0.12) parts.push(part("code", i, { height: 60 + Math.floor(random() * 420), before: 40 + Math.floor(random() * 420), late: random() < 0.6 ? 40 + random() * 700 : 0 }));
    else if (kind < 0.2) parts.push(part("image", i, { height: 80 + Math.floor(random() * 300), before: random() < 0.5 ? 0 : 64, late: 60 + random() * 900 }));
    else parts.push(part("text", i, { text: words(random, 6 + Math.floor(random() * 70)) }));
  }
  return { n, id, role: "assistant", parts };
}

/** What ChatMessageRow guesses for a row it has not laid out yet (TranscriptRows.tsx, intrinsicSizeForMessage). */
function estimate(row) {
  const length = row.parts.reduce((sum, p) => sum + (p.text?.length ?? 0), 0);
  if (row.role === "user") return length > 600 ? "auto 240px" : length > 240 ? "auto 170px" : "auto 100px";
  return row.parts.length > 5 || length > 1600 ? "auto 760px" : row.parts.length > 3 || length > 900 ? "auto 600px" : "auto 440px";
}

// ---- State -----------------------------------------------------------------

/** Per-block overrides (a late size, a fold's state), read by the block alone so a change never re-renders the list. */
const blocks = new Map();
const blockListeners = new Map();
const blockElements = new Map();
function patchBlock(id, patch) {
  blocks.set(id, { ...blocks.get(id), ...patch });
  blockListeners.get(id)?.forEach((f) => f());
}
function useBlock(id) {
  return useSyncExternalStore(
    useCallback((f) => {
      let set = blockListeners.get(id);
      if (!set) blockListeners.set(id, (set = new Set()));
      set.add(f);
      return () => set.delete(f);
    }, [id]),
    () => blocks.get(id),
  );
}
const register = (id) => (el) => {
  if (!el) return;
  blockElements.set(id, el);
  return () => { if (blockElements.get(id) === el) blockElements.delete(id); };
};

let state = null;
const listeners = new Set();
const store = {
  getState: () => state,
  subscribe: (f) => { listeners.add(f); return () => listeners.delete(f); },
};
function set(patch) {
  state = { ...state, ...patch };
  for (const f of listeners) f();
}

// ---- What a row looks like --------------------------------------------------

/** The pictures that have been drawn. */
const sized = new Set();

function useLate(part) {
  const block = useBlock(part.id);
  // The app remembers how large a picture was, and gives it that box from the start the next time (image-sizes.ts).
  const [arrived, setArrived] = useState(!part.late || config.lateOff || sized.has(part.id));
  useEffect(() => {
    if (arrived) return;
    const timer = setTimeout(() => setArrived(true), part.late);
    return () => clearTimeout(timer);
  }, [arrived, part.late]);
  if (arrived && part.kind === "image") sized.add(part.id);
  return (arrived ? part.height : part.before) + (block?.extra ?? 0);
}

function CodeBlock({ part }) {
  return <pre ref={useMemo(() => register(part.id), [part.id])} data-b={part.id} style={{ height: Math.max(0, useLate(part)), margin: 0, overflow: "hidden", background: "#1c1c22", borderRadius: 8 }}>{part.id}</pre>;
}
function ImageBlock({ part }) {
  const height = Math.max(0, useLate(part));
  const src = `data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='300' height='${height}'><rect width='300' height='${height}' fill='%23345'/></svg>`;
  // No width or height attribute: like most pictures in a chat, its size is known only once it has decoded.
  return <div ref={useMemo(() => register(part.id), [part.id])} data-b={part.id} style={{ minHeight: 0 }}>{height > 0 ? <img alt="" src={src} style={{ display: "block" }} /> : null}</div>;
}
function TextBlock({ part }) {
  const block = useBlock(part.id);
  return (
    <p ref={useMemo(() => register(part.id), [part.id])} data-b={part.id} style={{ margin: 0, fontSize: 17, lineHeight: "28px", paddingBottom: Math.max(0, block?.extra ?? 0) }}>
      {block?.text ?? part.text}
    </p>
  );
}
/** The app's fold: a 44px line, and a body that opens over 260 ms (WorkFold.tsx, `.fluid-collapse`). */
function Fold({ part }) {
  const block = useBlock(part.id);
  const title = useMemo(() => register(part.id), [part.id]);
  const body = useMemo(() => register(`${part.id}/body`), [part.id]);
  const open = block?.open ?? false;
  const [rendered, setRendered] = useState(open);
  if (open && !rendered) setRendered(true);
  useEffect(() => {
    if (open || !rendered) return;
    const timer = setTimeout(() => setRendered(false), 300);
    return () => clearTimeout(timer);
  }, [open, rendered]);
  const extra = Math.max(0, block?.extra ?? 0);
  return (
    <div data-testid="turn-work">
      <button ref={title} data-b={part.id} data-fold={part.id} type="button" aria-expanded={open} onClick={() => { note(`fold ${part.id} toggles`); patchBlock(part.id, { open: !open }); }} style={{ height: 28, display: "block", width: "100%", textAlign: "left" }}>{part.label}</button>
      {rendered ? (
        <div className="fluid-collapse" data-open={open ? "true" : "false"}>
          <div className="fluid-collapse-inner">
            <div data-b={`${part.id}/body`} ref={body} style={{ height: Math.round(part.height * 0.4) + extra, background: "#16161a" }} />
            <div data-b={`${part.id}/rest`} style={{ height: Math.round(part.height * 0.6), background: "#1a1a20" }} />
          </div>
        </div>
      ) : null}
    </div>
  );
}
const PARTS = { text: TextBlock, code: CodeBlock, image: ImageBlock, fold: Fold };

const RowView = memo(function RowView({ row, nearTail }) {
  // Kept once given (TranscriptRows.tsx).
  const [laidOut] = useState(nearTail);
  const body = row.parts.map((part) => { const Part = PARTS[part.kind]; return <Part key={part.id} part={part} />; });
  if (row.role === "run") {
    return (
      <div data-testid="chat-message" data-entry-id={row.first ?? row.id} data-reading-id={row.id} className="min-w-0" style={{ marginTop: 12 }}>{body}</div>
    );
  }
  const user = row.role === "user";
  return (
    <div className="flex flex-col" style={{ marginTop: user ? 24 : 16 }} data-user-turn={user ? "" : undefined}>
      <div
        className={`group flex w-full flex-col gap-2 ${user ? "is-user ml-auto max-w-[85%] justify-end" : "is-assistant max-w-full"} ${nearTail || laidOut ? "" : "[content-visibility:auto]"}`}
        style={{ containIntrinsicSize: estimate(row) }}
        // A reply that is still being written has no entry id until it is saved.
        data-entry-id={row.live ? undefined : row.id}
        data-testid="chat-message"
      >
        <div data-message-box="" className="flex w-fit min-w-0 max-w-full flex-col gap-2 group-[.is-user]:overflow-hidden" style={{ width: user ? undefined : "100%", gap: 12 }}>{body}</div>
      </div>
    </div>
  );
});

// ---- The chat --------------------------------------------------------------

const later = (ms, f) => { const id = setTimeout(() => { jobs.delete(id); f(); }, ms); jobs.add(id); return id; };
const jobs = new Set();
const latency = () => config.latency;

const controller = {
  getStore: () => store,
  getReceiptScope: () => "replay",
  readingPages: { keep() {} }, // The replay supplies its own pages on return.
  releaseRevealedEntry: () => {},
  loadEarlier: () => loadEarlier(),
  /** The remembered row is not in the window this visit opened with: read the span around it. */
  revealEntry: (id, wanted) => new Promise((done) => later(latency(), () => {
    if (!wanted()) return done("cancelled");
    const n = Number(String(id).slice(1));
    if (!Number.isFinite(n)) return done("missing");
    let { from } = state;
    while (from > 0 && n < from + 4) from = Math.max(0, from - config.page);
    note(`read back to row ${from}`);
    commit(() => setWindow(from, state.to));
    done("revealed");
  })),
  /** The window lost its newest rows: start again from the tail. */
  jumpToLatest: (wanted) => new Promise((done) => later(latency(), () => {
    if (!wanted()) return done(false);
    note("window reseeded from the tail");
    commit(() => setWindow(Math.max(0, state.newest - config.page), state.newest));
    done(true);
  })),
};

function rowsOf(from, to, previous) {
  const known = new Map((previous ?? []).map((row) => [row.n, row]));
  const rows = [];
  for (let n = from; n < to; n++) rows.push(known.get(n) ?? added.get(n) ?? rowSpec(config.seed, n));
  return rows;
}
/** Rows made while the schedule runs (sent, streamed, appended) are not in the generated history. */
const added = new Map();

/** The rows on the screen, as numbers, or null before there are any. */
function spared() {
  if (!watched || !state.rows.length || state.visit === null) return null;
  const box = watched.getBoundingClientRect();
  const on = state.rows.filter((row) => {
    const r = blockElements.get(row.parts[0].id)?.closest("[data-testid='chat-message']")?.getBoundingClientRect();
    return r && r.bottom > box.top && r.top < box.bottom;
  });
  // The steps behind a line are on the screen where the line is (viewport-report.ts, onScreen).
  const folded = [...watched.querySelectorAll("[data-folded-from]")].filter((line) => {
    const r = line.getBoundingClientRect();
    return r.bottom > box.top && r.top < box.bottom;
  });
  const first = [...on.slice(0, 1).map((row) => row.n), ...folded.slice(0, 1).map((line) => Number(line.dataset.foldedTo))];
  const last = [...on.slice(-1).map((row) => row.n), ...folded.slice(-1).map((line) => Number(line.dataset.foldedFrom))];
  return first.length ? [Math.min(...first), Math.max(...last)] : null;
}

function setWindow(from, to) {
  const rows = rowsOf(from, to, state.rows);
  // `messages` is what ThumbNav counts and `evictedBottom` what it says was dropped (omp-store.ts).
  set({ from, to, rows, messages: rows.map((r) => ({ id: r.id, role: r.role === "user" ? "user" : "assistant", sourceEntryId: r.id })), evictedBottom: state.newest - to, hasEarlier: from > 0 });
}

/** The window moves on. Rows on the screen are never dropped, however many that leaves (transcript-record.ts, trim). */
function slide(from, to) {
  const [first, last] = spared() ?? [from, to - 1];
  setWindow(Math.min(from, first), Math.max(to, last + 1));
}

/** How the app keeps its window bounded: the end the reader is not at goes (history-window.ts, enforceWindow). */
function trimmed(from, to, keepOldest) {
  const over = to - from - config.cap;
  if (over <= 0) return [from, to];
  return !keepOldest && atLowerEnd() ? [from + over, to] : [from, to - over];
}
const atLowerEnd = () => !watched || watched.scrollTop + watched.clientHeight / 2 >= watched.scrollHeight / 2;

const loadEarlier = () => {
  if (state.loadingEarlier || state.from === 0) return Promise.resolve(true);
  set({ loadingEarlier: true });
  return new Promise((done) => later(latency(), () => {
    const from = Math.max(0, state.from - config.page);
    note(`older page: ${state.from - from} rows above`);
    commit(() => {
      // A message sent from here is no line of the file yet, and only those are dropped (transcript-record.ts).
      const [a, b] = state.live || state.sentId ? [from, state.to] : trimmed(from, state.to, true);
      // The run at the top continues in the page that arrived: its first call, and so its row's id, change.
      const rows = state.rows.map((row, i) => (i === 0 && row.role === "run" ? { ...row, first: `e${row.n - 1}+`, key: `${row.id}+${from}` } : row));
      state = { ...state, rows, loadingEarlier: false };
      slide(a, b);
    });
    done(true);
  }));
};
const loadLater = () => new Promise((done) => later(latency(), () => {
  const to = Math.min(state.newest, state.to + config.page);
  note(`newer page: ${to - state.to} rows below`);
  commit(() => { const [a, b] = trimmed(state.from, to, false); slide(a, b === to ? b : to); });
  done(true);
}));

const dayOf = (row) => Math.floor(row.n / 40);
const Day = ({ n }) => <div style={{ height: 24, marginTop: 16, textAlign: "center" }}>Day {n}</div>;

/** The rows as the app's timeline has them (domain/timeline.ts). The first one on the page has a date above it, whichever that is. */
function timelineOf(rows) {
  const items = [];
  rows.forEach((row, i) => {
    if (i === 0 || dayOf(row) !== dayOf(rows[i - 1])) items.push({ kind: "day", key: `day:${dayOf(row)}`, row });
    const message = { id: row.id, role: row.role === "user" ? "user" : "assistant", text: row.role === "run" ? "" : "what was said" };
    items.push(row.role === "run" ? { kind: "run", key: `run:${row.id}`, messages: [message], row } : { kind: "message", message, row });
  });
  return items;
}

/** The line in place of a turn's older steps (TranscriptRows.tsx, FoldedSteps). */
function StepsLine({ fold, from, to, onToggle }) {
  const id = `steps-${fold.key}`;
  return (
    <div data-folded-from={from} data-folded-to={to} style={{ marginTop: 12 }}>
      <button data-b={id} data-fold={id} type="button" aria-expanded={fold.open} onClick={() => { note(`fold ${id} toggles`); onToggle(fold.key); }} style={{ height: 28, display: "block", width: "100%", textAlign: "left" }}>
        {fold.open ? "Hide earlier steps" : `${fold.count} earlier steps`}
      </button>
    </div>
  );
}

function useReplay() { return useSyncExternalStore(store.subscribe, store.getState); }

function Probe() {
  const viewport = useTranscriptViewport();
  probe.viewport = viewport;
  useBlurComposerOnScroll(viewport.scrollRef);
  useLayoutEffect(() => { watch(viewport.scrollRef.current); return () => watch(null); }, [viewport.scrollRef]);
  return null;
}
const probe = { viewport: null };

function Chat() {
  const s = useReplay();
  const [revealed, setRevealed] = useState(null);
  const target = useRef(null);
  const onReveal = useCallback(() => setRevealed(state.visit), []);
  const shown = revealed === s.visit;
  useLayoutEffect(() => { probe.revealed = shown; }, [shown]);
  const timeline = useMemo(() => timelineOf(s.rows), [s.rows]);
  const { folds, drawn, toggle } = useStepFolds(timeline, s.sessionPath, target, () => placeLeft(controller, s.sessionPath)?.steps);
  const rows = useMemo(() => timeline.flatMap((item, i) => {
    const { row } = item;
    if (item.kind === "day") return <Day key={item.key} n={dayOf(row)} />;
    const fold = folds.starts.get(i);
    const last = fold ? foldedUntil(folds, i) : null;
    const line = fold ? [<StepsLine key={`fold:${fold.key}`} fold={fold} from={last === null ? undefined : row.n} to={last === null ? undefined : timeline[last].row.n} onToggle={toggle} />] : [];
    if (folds.hidden.has(i)) return line;
    return [...line, (
      <Fragment key={row.key ?? row.id}>
        <RowView row={row} nearTail={i >= timeline.length - 3} />
        {row.footer ? <div style={{ height: 44, marginTop: 4 }} /> : null}
      </Fragment>
    )];
  }), [timeline, folds, toggle]);
  return (
    <main className="relative flex h-[calc(100dvh-var(--kb,0px))] flex-col overflow-hidden bg-background">
      {s.visit === null ? null : <Conversation key={s.visit} streaming={s.streaming} working={s.streaming} earlier={s.hasEarlier} className="relative min-h-0 flex-1">
        <ReadingPosition controller={controller} target={target} drawn={drawn} sessionPath={s.sessionPath} rowsReady={s.ready} plainRows={0} hasEarlier={s.hasEarlier} revealed={shown} onReveal={onReveal}>
          <ConversationContent
            className="mx-auto flex w-full max-w-[48rem] flex-col justify-start pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] pt-[calc(env(safe-area-inset-top)+4.5rem)] relative pb-[calc(var(--composer-height,7rem)+1rem)]"
            scrollClassName={`chat-scroll no-scrollbar [touch-action:pan-x_pan-y] ${shown ? "" : CURTAINED}`}
          >
            {/* A message sent while the chat is still being read is on the page before the rest of it. */}
            {s.ready || s.sentId ? <>
              <LoadEarlier hasEarlier={s.hasEarlier} connected paused={false} loading={s.loadingEarlier} revealed={shown} messageCount={s.rows.length} onLoadEarlier={loadEarlier} onPrefetchEarlier={() => {}} />
              {rows}
              <LoadLater hasLater={s.evictedBottom > 0} cursor={s.evictedBottom > 0 ? s.to : null} connected paused={false} onLoadLater={loadLater} />
              {s.streaming ? <div style={{ marginTop: 8, height: 24 }}>Working…</div> : null}
            </> : null}
            <SendAnchor sentId={s.sentId} />
          </ConversationContent>
          <Probe />
        </ReadingPosition>
        <ThumbNav controller={controller} messageCount={s.rows.length} hidden={!shown || s.rows.length === 0} />
      </Conversation>}
      {/* A tap beside the input leaves the input its focus, as the app's own buttons there do. */}
      <div data-composer="" onMouseDown={(e) => { if (e.target === e.currentTarget) e.preventDefault(); }} style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: s.composer, background: "#222", zIndex: 5 }}>
        <textarea data-composer-input="" style={{ position: "absolute", inset: "auto 12px 12px", height: 40, width: 300 }} onBlur={() => { if (state.keyboard) later(60, () => perform({ do: "keyboard", open: false, why: "dragging the chat down put it away" })); }} />
      </div>
    </main>
  );
}

// ---- Who moved the scroller ------------------------------------------------

const position = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
const nativeTop = (el) => position.get.call(el);
let watched = null;
let recording = null;

/** Everything seen since the last painted frame. */
const fresh = () => ({ reader: 0, clamped: 0, held: 0, writes: [], notes: [], smooth: 0 });
let since = fresh();
/** The scroller's position as last seen by anyone: what a scroll event is measured from. */
let known = 0;
let fingers = 0;

const note = (text) => { since.notes.push(text); };

// The browser moves the position itself to keep a block where it is (scroll anchoring), as part of laying out a change to the page.
/** What the browser holds on to, and how far down the content that was when it was last looked at. */
let holding = null;
function holds() {
  const at = (node) => node.getBoundingClientRect().top - watched.getBoundingClientRect().top + nativeTop(watched);
  // The row under it, when the block itself has gone.
  const still = holding?.find(({ node }) => node.isConnected);
  const went = still ? at(still.node) - still.at : 0;
  holding = [[...watched.querySelectorAll('[data-kept=""]')].at(-1), watched.querySelector('[data-kept="under"]')].flatMap((node) => (node ? [{ node, at: at(node) }] : []));
  return went;
}
/** How far the finger last went in a frame, and when. A phone skips one now and then, which is not a finger at rest. */
let pace = 0;
let pacedAt = -Infinity;
/** Whether anybody has touched the chat on this visit. */
let touched = false;
/** The finger on the text, and how far the page is held to have gone with it. Null when it can't go with it all the way. */
let drag = null;

function watch(el) {
  if (watched) delete watched.scrollTop;
  watched = el;
  // A finger that came down on a chat that is gone holds nothing in this one: the browser keeps sending its moves to the old one.
  fingers = 0;
  holding = null;
  pace = 0;
  drag = null;
  touched = false;
  if (!el) return;
  known = nativeTop(el);
  // Counted at the element: nothing that writes a position can go around it.
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get() { return nativeTop(this); },
    set(value) {
      const before = nativeTop(this);
      position.set.call(this, value);
      const after = nativeTop(this);
      // A position the browser moved by itself (a clamp) between the last look and this write is not the write's.
      since.writes.push([round(before), round(after)]);
      // The view does not stay at the very top while older rows are to come. A finger that pulls there gets that pixel back.
      if (before === 0 && after < 2) since.reader += after;
      known = after;
    },
  });
}
for (const name of ["scrollTo", "scroll", "scrollBy", "scrollIntoView"]) {
  const native = Element.prototype[name];
  Element.prototype[name] = function (...args) {
    if (this === watched || watched?.contains(this)) {
      const smooth = args[0]?.behavior === "smooth";
      const before = nativeTop(watched);
      const result = native.apply(this, args);
      if (smooth) since.smooth += 1;
      else { const after = nativeTop(watched); since.writes.push([round(before), round(after)]); known = after; }
      return result;
    }
    return native.apply(this, args);
  };
}

// First in the frame, before any listener of the app's: what the finger (or its momentum) did.
function byReader() {
  if (!watched) return;
  const top = nativeTop(watched);
  // A scroller that grew taller, or was turned, was first clamped to its new end: that is not the finger. The end it was
  // clamped to is that of the last frame or the one now, whatever else has changed since.
  const lowest = Math.min(seen.area, watched.scrollHeight) - watched.clientHeight;
  const clamped = watched.clientWidth !== seen.width ? top - known : watched.clientHeight > seen.height ? Math.min(0, Math.max(top, lowest) - known) : 0;
  since.clamped += clamped;
  // Asking lays the page out, so what a scroll event finds can be both: the finger, and the browser holding on to what a page
  // that has landed pushed away. A finger, or a page it has thrown, goes on much as it did.
  const by = top - known - clamped, pushed = holds();
  // It can't go past either end, and hardly ever does not hold on.
  const from = known + clamped;
  const held = pushed > 0 ? Math.min(pushed, Math.max(0, watched.scrollHeight - watched.clientHeight - from)) : Math.max(pushed, -from);
  const expected = performance.now() - pacedAt < 100 ? pace : 0;
  const share = !touched ? by : Math.abs(by - held - expected) < Math.abs(by - expected) + 60 ? held : 0;
  since.held += share;
  since.reader += pace = by - share;
  pacedAt = performance.now();
  known = top;
  if (drag) drag.read += by - share;
  if (top < 1 || watched.scrollHeight - watched.clientHeight - top < 1) drag = null;
}
window.addEventListener("scroll", (event) => { if (event.target === watched) byReader(); }, { capture: true, passive: true });
/** The scroller's size in the last painted frame, and that of what it scrolls. */
const seen = { width: 0, height: 0, area: 0 };
/** Half the width of what a finger covers. */
const FINGER_PX = 16;
window.addEventListener("touchstart", (event) => {
  // A finger that lands on a coasting page: how far it had come by then is known before the scroll event says so, and the
  // viewport writes a position right away.
  byReader();
  // One on the composer or a button holds no text.
  if (!watched?.contains(event.target)) return note("the finger lands beside the transcript");
  touched = true;
  const onText = (touches) => [...touches].filter(({ target }) => watched?.contains(target));
  fingers = onText(event.touches).length;
  // What was painted there. The event's own target is what is there now: the page can have changed since, and not been put right yet.
  const x = event.changedTouches[0].clientX, y = event.changedTouches[0].clientY - watched.getBoundingClientRect().top;
  const within = (px) => ([id, top, height]) => {
    const across = watched.querySelector(`[data-fold="${id}"]`)?.getBoundingClientRect();
    return across && x >= across.left - px && x < across.right + px && y >= top - px && y < top + height + px;
  };
  // The browser gives a tap in the gap beside a button to the button.
  const folds = (recording?.frames.at(-1)?.blocks ?? []).filter(within(FINGER_PX));
  const [hit] = folds.filter(within(0));
  note(`the finger lands ${hit || !folds.length ? "on" : "beside"} ${(hit ? [hit] : folds).map(([id]) => `fold ${id}`).join(" or ") || "the text"}`);
  // On the touched node itself: a row can be replaced under a finger, and its later events then never reach the window.
  // What it scrolls inside a code block moves no page.
  const nested = (at) => at !== watched && (at.scrollHeight > at.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(at).overflowY) || nested(at.parentElement));
  const down = event.touches[0].clientY;
  let moved = event.timeStamp;
  drag = null;
  let first = event.touches.length === 1 && !nested(event.target);
  event.target.addEventListener("touchmove", (e) => {
    moved = e.timeStamp;
    // Not before: a page that was coasting as the finger came down goes on for a frame.
    if (first) drag = { read: 0, travel: null, frames: 0 };
    first = false;
  }, { passive: true });
  const up = (e) => {
    fingers = onText(e.touches).length;
    // Lifted at rest, it leaves the page no way to go on.
    if (drag && e.type === "touchend" && e.timeStamp - moved > 100) drag.travel = e.changedTouches[0].clientY - down;
    else drag = null;
  };
  event.target.addEventListener("touchend", up, { once: true, passive: true });
  event.target.addEventListener("touchcancel", up, { once: true, passive: true });
}, { capture: true, passive: true });

window.addEventListener("click", (event) => {
  if (event.target.closest?.("[data-testid='jump-next']")) note("Down is pressed");
  // Where the browser takes the tap to, before the app has heard of it.
  if (event.isTrusted) note(`the browser gives the tap to ${event.target.closest?.("[data-fold]") ? `fold ${event.target.closest("[data-fold]").dataset.fold}` : "no fold"}`);
}, { capture: true, passive: true });

const round = (n) => Math.round(n * 100) / 100;

/** The blocks on the screen that are drawn: `[id, top, height]`. */
function onScreen(el) {
  const box = el.getBoundingClientRect();
  const visible = [];
  // Only rows on screen: looking inside a skipped row would lay it out, which the app does not do.
  const wrappers = el.firstElementChild.children;
  let lo = 0, hi = wrappers.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (wrappers[mid].getBoundingClientRect().bottom - box.top < 0 && getComputedStyle(wrappers[mid]).position !== "absolute") lo = mid + 1; else hi = mid; }
  for (let i = Math.max(0, lo - 1); i < wrappers.length; i++) {
    const r = wrappers[i].getBoundingClientRect();
    if (r.top - box.top > box.height) break;
    if (r.bottom - box.top < 0) continue;
    for (const node of wrappers[i].querySelectorAll("[data-b]")) {
      // A row that has not been drawn yet has no text to look at, and what it holds is not where it will be.
      if (!node.checkVisibility({ contentVisibilityAuto: true })) continue;
      const b = node.getBoundingClientRect();
      // A fold on its way open shows only part of what is in it.
      const height = Math.max(0, Math.min(b.bottom, node.closest(".fluid-collapse")?.getBoundingClientRect().bottom ?? Infinity) - b.top);
      if (b.bottom - box.top > -400 && b.top - box.top < box.height + 200) visible.push([node.dataset.b, round(b.top - box.top), round(height)]);
    }
  }
  return visible;
}

/** The browser's own report of what a layout moved, as telemetry-recorder.ts keeps it. */
const shifts = [];
new PerformanceObserver((list) => {
  for (const { value, hadRecentInput } of list.getEntries()) if (value >= 0.05 && !hadRecentInput) shifts.push(round(value));
}).observe({ type: "layout-shift" });

/** What was on screen in the frame that has just been painted. */
function sample(frameTime) {
  const el = watched;
  if (!el || !recording) return;
  const box = el.getBoundingClientRect();
  const top = nativeTop(el);
  const content = el.firstElementChild;
  const visible = onScreen(el);
  const lastRow = state.rows.length ? blockElements.get(state.rows.at(-1).parts.at(-1).id) : null;
  const { rows } = takeRows();
  // A busy page hears of the last bit after the finger has gone.
  if (drag && drag.travel !== null && ++drag.frames > 3) {
    since.drag = [round(drag.travel), round(drag.read)];
    drag = null;
  }
  recording.frames.push({
    t: round(frameTime - recording.start), top: round(top), sh: el.scrollHeight, ch: el.clientHeight, cw: el.clientWidth,
    end: round(content.getBoundingClientRect().bottom - box.top), last: lastRow ? round(lastRow.getBoundingClientRect().bottom - box.top) : null,
    follow: probe.viewport.isFollowing(), near: probe.viewport.nearBottom, shown: probe.revealed === true, visit: state.visit, composer: state.composer,
    finger: fingers > 0, reader: round(since.reader), held: round(since.held), drag: since.drag, drift: round(top - known + since.clamped), writes: since.writes, smooth: since.smooth, notes: since.notes,
    // What the app has recorded about the frame before this one: that the text was painted out of place.
    seen: rows.flatMap(({ k, px, gone }) => (k === "scroll.seen" ? [{ px, gone }] : [])),
    // What a phone's recording would hold of it (scripts/telemetry/report.mjs): layouts that moved the text, put right or not.
    putBack: rows.flatMap(({ k, px }) => (k === "scroll.fix" ? [px] : [])), shifts: shifts.splice(0),
    // Older rows that nobody is reading.
    more: state.hasEarlier && !state.loadingEarlier,
    streaming: state.streaming, evicted: state.evictedBottom, rows: state.ready || state.sentId ? state.rows.length : 0, blocks: visible,
  });
  known = top;
  holds();
  seen.width = el.clientWidth;
  seen.height = el.clientHeight;
  seen.area = el.scrollHeight;
  since = fresh();
}

// ---- What the schedule can do ----------------------------------------------

/** Runs a state change the way the app's do: inside React, committed before the task ends. */
const commit = (f) => flushSync(f);

/** The block on screen that suits `where`, from the reading line's point of view. */
function pick(where, kinds) {
  const el = watched;
  const box = el.getBoundingClientRect();
  const line = readingLine(box.height);
  const on = [];
  for (const row of state.rows) {
    for (const part of row.parts) {
      const node = blockElements.get(part.id);
      if (!node || (kinds && !kinds.includes(part.kind))) continue;
      // Position in the list is enough for rows that are far away, and does not force their layout.
      const holder = node.closest("[data-entry-id]") ?? node;
      const far = holder.getBoundingClientRect();
      const skipped = far.bottom < box.top - 900 || far.top > box.bottom + 900;
      const r = skipped ? far : node.getBoundingClientRect();
      on.push({ row, part, top: r.top - box.top, bottom: r.bottom - box.top });
    }
  }
  const zone = {
    far: (b) => b.bottom < -900,
    above: (b) => b.bottom < 0 && b.bottom > -900,
    // Above the edge, but in the row that is still partly on screen: the case of one long reply.
    cut: (b) => b.bottom < 0 && b.bottom > -1500 && rowSpans(b.row, box),
    upper: (b) => b.top >= 0 && b.bottom < line - 2,
    lower: (b) => b.top > line + 2 && b.top < box.height,
    below: (b) => b.top >= box.height,
    any: () => true,
  }[where];
  const fits = on.filter(zone);
  if (!fits.length) return null;
  return where === "below" || where === "lower" ? fits[Math.floor(config.random() * Math.min(4, fits.length))] : fits[Math.max(0, fits.length - 1 - Math.floor(config.random() * Math.min(4, fits.length)))];
}
function rowSpans(row, box) {
  const first = blockElements.get(row.parts[0].id), last = blockElements.get(row.parts.at(-1).id);
  if (!first || !last) return false;
  return first.getBoundingClientRect().top < box.top && last.getBoundingClientRect().bottom > box.top;
}
const composerHeight = () => state.composer;
/**
 * What the keyboard takes, and a pixel or two of the screen's own. A phone's screen is a whole number of those, not of the
 * page's: the transcript is 843.71 px tall and says 844, or 523.43 and says 523.
 */
const under = (keyboard) => `${(keyboard ? 320 : 0) + (Number.isInteger(devicePixelRatio) ? 0 : (keyboard ? 2 : 1) / devicePixelRatio)}px`;
/** What the app keeps of a chat for painting it at once on the next visit (offline-cache.ts). */
const KEPT_ROWS = 50;
/** Two fifths of the way down the screen, as invariants.mjs has it. */
const readingLine = (height) => height * 0.4;

let liveText = 0;
const ACTIONS = {
  /** A block changes size late: a picture decodes, a fence is highlighted, output lands in an open tool call. */
  resize({ where, by }) {
    const hit = pick(where);
    if (!hit) return "nothing there to resize";
    const now = blocks.get(hit.part.id)?.extra ?? 0;
    const next = by < 0 && (hit.part.kind === "text" || hit.part.kind === "fold") ? Math.max(0, now + by) : now + by;
    commit(() => patchBlock(hit.part.id, { extra: next }));
    return `${hit.part.id} (${where}) ${next >= now ? "grew" : "shrank"} by ${Math.abs(next - now)} px`;
  },
  /**
   * The reply grows by `chunk` words, and once that is drawn the end of the scroll area is where the app has put it (`reach` in
   * transcript-viewport.tsx). What the browser does when it is not depends on which of the two looks first, so that is not waited for.
   */
  measureEnd({ chunk }) {
    const part = state.live ? state.rows.at(-1).parts[0] : null;
    if (!part) return "nothing is streaming";
    commit(() => patchBlock(part.id, { text: `${blocks.get(part.id)?.text ?? part.text} ${words(rng(config.seed ^ ++liveText), chunk)}` }));
    requestAnimationFrame(() => setTimeout(() => {
      const floor = watched?.lastElementChild;
      if (!floor?.style.top) return;
      note("the end is measured");
      if (getComputedStyle(floor).top !== floor.style.top) throw new Error(`the end of the scroll area was put at ${floor.style.top} and is at ${getComputedStyle(floor).top}`);
    }));
    return `${part.id} grew by ${chunk} words`;
  },
  /** A fold opens or closes by itself: a running step's preview, a settled turn. */
  fold({ where }) {
    const hit = pick(where, ["fold"]);
    if (!hit) return "no fold there";
    const open = blocks.get(hit.part.id)?.open ?? false;
    commit(() => patchBlock(hit.part.id, { open: !open }));
    return `${hit.part.id} (${where}) ${open ? "closed" : "opened"} by itself, ${hit.part.height} px`;
  },
  /** The same row again as a new element: a provisional row replaced by its saved copy. */
  replace({ where, by }) {
    const hit = pick(where);
    if (!hit) return "nothing there to replace";
    const row = { ...hit.row, key: `${hit.row.id}~${++liveText}` };
    if (hit.part.kind !== "text" && by) blocks.set(hit.part.id, { ...blocks.get(hit.part.id), extra: (blocks.get(hit.part.id)?.extra ?? 0) + by });
    added.set(row.n, row);
    commit(() => set({ rows: state.rows.map((r) => (r.n === row.n ? row : r)) }));
    return `row ${row.id} (${where}) replaced by its saved copy`;
  },
  append({ rows: n }) {
    if (state.live) return "a reply is still being written";
    const newest = state.newest + n;
    for (let i = state.newest; i < newest; i++) added.set(i, { ...rowSpec(config.seed ^ 77, i), footer: true });
    commit(() => {
      const held = state.evictedBottom > 0;
      state = { ...state, newest };
      if (held) set({ evictedBottom: newest - state.to });
      else slide(...trimmed(state.from, newest, false));
    });
    return `${n} new row${n === 1 ? "" : "s"} at the end`;
  },
  /** A reply is written: text a few words at a time, the odd whole paragraph or fence at once. */
  stream({ ms, every, chunk }) {
    if (state.live || state.evictedBottom > 0) return "cannot stream here";
    const random = rng(config.seed ^ 0x5bd1e995 ^ state.newest);
    const n = state.newest;
    const row = { n, id: `e${n}`, role: "assistant", live: true, parts: [{ kind: "text", id: `e${n}.0`, text: "" }] };
    added.set(n, row);
    commit(() => { state = { ...state, newest: n + 1, streaming: true, live: true }; slide(...trimmed(state.from, n + 1, false)); });
    const until = performance.now() + ms;
    const step = () => {
      const current = state.rows.at(-1);
      if (!state.live || current?.n !== n) return;
      if (performance.now() >= until) { perform({ do: "settle" }); return; }
      const tail = current.parts.at(-1);
      const roll = random();
      commit(() => {
        if (roll < 0.06 || (tail.kind !== "text")) addPart(current, { kind: "text", id: `${current.id}.${current.parts.length}`, text: words(random, chunk) });
        else if (roll < 0.09) addPart(current, { kind: "code", id: `${current.id}.${current.parts.length}`, height: 80 + Math.floor(random() * 300), before: 60, late: 200 });
        else patchBlock(tail.id, { text: `${blocks.get(tail.id)?.text ?? tail.text} ${words(random, chunk)}` });
      });
      later(every, step);
    };
    later(every, step);
    return "a reply starts streaming";
  },
  settle() {
    const live = state.rows.at(-1);
    if (!state.live) return "nothing is streaming";
    commit(() => {
      if (live?.live) {
        const done = { ...live, live: false, footer: true };
        added.set(done.n, done);
        state = { ...state, rows: state.rows.map((r) => (r.n === done.n ? done : r)) };
      }
      set({ streaming: false, live: false, sentId: null });
    });
    return "the reply ends";
  },
  /** The computer answers with a page that is shorter than the copy kept from the last visit. */
  shorten({ rows: n }) {
    commit(() => setWindow(state.newest - n, state.newest));
    return `the saved copy makes way for a page of ${n} rows`;
  },
  /** What a reconnect or another device's activity does to the window, with no gesture behind it. */
  older({ rows: n, trim }) {
    if (state.from === 0) return "already at the first row";
    const from = Math.max(0, state.from - n);
    // The app drops rows only at the end the reader is not at.
    const to = trim && !state.live && !atLowerEnd() ? Math.max(from + 8, state.to - trim) : state.to;
    commit(() => slide(from, to));
    return `${state.from - from + n} older rows above${to < state.newest ? ", newest rows dropped" : ""}`;
  },
  newer({ rows: n, trim }) {
    if (state.evictedBottom === 0) return "already at the newest row";
    const to = Math.min(state.newest, state.to + n);
    commit(() => slide(Math.min(state.from + (trim ?? 0), to - 8), to));
    return "newer rows below, oldest rows dropped";
  },
  trim({ end, rows: n }) {
    if (state.to - state.from < n + 12 || state.live) return "too few rows to trim";
    const lower = atLowerEnd();
    if ((end === "top") !== lower) return `the reader is at the ${lower ? "lower" : "upper"} end`;
    commit(() => (end === "top" ? slide(state.from + n, state.to) : slide(state.from, state.to - n)));
    return `${n} rows dropped at the ${end}`;
  },
  keyboard({ open, why }) {
    if (state.keyboard === open) return `keyboard already ${open ? "open" : "closed"}`;
    state = { ...state, keyboard: open };
    const input = document.querySelector("[data-composer-input]");
    if (open) input.focus({ preventScroll: true });
    else if (document.activeElement === input) input.blur();
    document.documentElement.style.setProperty("--kb", under(open));
    return `keyboard ${open ? "opens" : "closes"}${why ? `: ${why}` : ""}`;
  },
  composer({ height }) {
    document.documentElement.style.setProperty("--composer-height", `${height}px`);
    commit(() => set({ composer: height }));
    return `composer is ${height} px tall`;
  },
  send() {
    if (fingers > 0) return "a finger is still on the transcript";
    if (state.live) return "a reply is still being written";
    if (!state.ready || !state.rows.length) return "the chat is not there yet";
    if (state.evictedBottom > 0) return "the newest rows are not loaded";
    const n = state.newest;
    const row = { ...rowSpec(config.seed ^ 99, n), role: "user", parts: [{ kind: "text", id: `e${n}.0`, text: words(rng(config.seed ^ n), 12) }] };
    added.set(n, row);
    commit(() => { state = { ...state, newest: n + 1, sentId: `local:${n}` }; setWindow(state.from, n + 1); });
    return `the reader sends a message ${row.parts[0].id}`;
  },
  /**
   * Another chat, then this one again. The rows kept from the last visit may be there at once; the page this visit
   * reads joins them. What arrived meanwhile is on that page.
   */
  leave({ rows: arrived, away, kept }) {
    // Two taps, in two places.
    if (since.goto) return "the reader has only just gone to a row";
    const before = state;
    // What the finger did since the last frame is part of where the reader leaves the chat, and is never painted.
    byReader();
    recording.frames.at(-1).after = round(since.reader);
    since.reader = 0;
    commit(() => set({ visit: null, streaming: false, live: false, sentId: null, loadingEarlier: false }));
    for (let i = before.newest; i < before.newest + arrived; i++) added.set(i, { ...rowSpec(config.seed ^ 77, i), footer: true });
    const newest = before.newest + arrived;
    const back = { visit: `${before.visit}'`, newest };
    later(away, () => {
      note("the chat is opened again");
      commit(() => {
        state = { ...state, ...back, ready: kept };
        setWindow(kept ? Math.max(0, before.to - KEPT_ROWS) : before.to, before.to);
      });
      later(latency(), () => {
        note("the chat is read again");
        // With what the reader has sent since. When it does not reach the rows that were kept, only a reader at the end gets it
        // instead of them.
        const from = Math.max(0, state.newest - config.page);
        const joins = kept && from <= state.to, stays = kept && !joins && !probe.viewport?.isFollowing();
        commit(() => {
          state = { ...state, ready: true };
          setWindow(joins ? Math.min(state.from, from) : stays ? state.from : from, stays ? state.to : state.newest);
        });
      });
    });
    return "the reader leaves the chat";
  },
  /** The same chat, opened on top of itself: the tap on its notification. That is about the newest message. */
  reopen() {
    commit(() => {
      state = { ...state, visit: `${state.visit}'`, ready: false, streaming: false, live: false, sentId: null, loadingEarlier: false };
      setWindow(state.newest, state.newest);
    });
    later(latency(), () => commit(() => { state = { ...state, ready: true }; setWindow(Math.max(0, state.newest - config.page), state.newest); }));
    return "the chat is opened on top of itself";
  },
  /** A search hit, the timeline, Catch up: the app takes the reader to a row. */
  goto({ back }) {
    if (fingers > 0) return "a finger is still on the transcript";
    const row = state.rows[Math.max(0, state.rows.length - 1 - back)];
    const node = row && watched.querySelector(`[data-entry-id="${row.id}"]`);
    if (!node) return "that row is not loaded";
    void scrollToTarget(probe.viewport, node);
    since.goto = row.parts[0].id;
    return `jump to row ${row.id} ${row.parts[0].id}`;
  },
  /** A long task: frames are dropped, and what the finger did arrives in one lump. */
  jank({ ms }) {
    const until = performance.now() + ms;
    while (performance.now() < until);
    return `the main thread is busy for ${ms} ms`;
  },
};
function addPart(row, part) {
  const next = { ...row, parts: [...row.parts, part] };
  added.set(next.n, next);
  set({ rows: state.rows.map((r) => (r.n === next.n ? next : r)) });
}
function perform(action) {
  if (!state || !watched) return;
  note(ACTIONS[action.do](action) ?? action.do);
}

// ---- The recorder ----------------------------------------------------------

let queue = [];
const channel = new MessageChannel();
channel.port1.onmessage = () => {
  if (!recording) return;
  // Between frames, where a network answer or a timer lands in the app.
  const at = performance.now() - recording.start;
  while (queue.length && queue[0].at <= at && !queue[0].inFrame) perform(queue.shift());
};
function loop(now) {
  if (recording) {
    const at = performance.now() - recording.start;
    // Rows that were given back their place in the last frame were drawn after the observers ran and before the paint.
    const painted = recording.frames.at(-1);
    if (watched && painted?.shown && !painted.blocks.length) painted.drawn = onScreen(watched).length > 0;
    // Inside the frame, before layout: what an animation callback of the app's does.
    while (queue.length && queue[0].at <= at && queue[0].inFrame) perform(queue.shift());
    channel.port2.postMessage(null);
    if (watched) {
      // Resize observers run after layout, in the order they were made, and then once more for whatever has changed size further
      // down the page meanwhile. The newest one, on a row, has the last word in that second round: what it sees is painted.
      // In the first round it watches the content and not the scroller, whose being there would get the content a second round.
      const content = watched.firstElementChild;
      const row = [...content.children].find((child) => child.offsetWidth > 0);
      const last = new ResizeObserver(() => {
        if (!row?.isConnected || last.second) { last.disconnect(); sample(now); return; }
        last.second = true;
        last.unobserve(content);
        last.observe(row);
      });
      last.observe(content);
    }
  }
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);

// ---- The outside's handle --------------------------------------------------

let root = null;
/** Every run is a chat of its own: the app remembers where a chat was left. */
let opened = 0;
let config = { seed: 1, page: 24, cap: 90, latency: 120, random: Math.random, lateOff: false };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

window.replay = {
  /** Opens the chat and starts recording. Resolves once the transcript is on screen. */
  async open({ seed, steps, rows, held, page, cap, latency: ms, composer, streaming, arrive, place }) {
    this.close();
    config = { seed, steps, page, cap, latency: ms, random: rng(seed ^ 0x1234567), lateOff: false };
    liveText = 0;
    const from = Math.max(0, rows - held);
    sized.clear();
    state = {
      transcript: { lines: [] },
      visit: `v${seed}`, newest: rows, from, to: rows, rows: rowsOf(from, rows), messages: [], evictedBottom: 0, hasEarlier: from > 0,
      loadingEarlier: false, streaming: false, live: false, sentId: null, composer, keyboard: false, ready: arrive === 0, sessionPath: `/replay/${++opened}`,
    };
    state.messages = state.rows.map((r) => ({ id: r.id, role: r.role === "user" ? "user" : "assistant", sourceEntryId: r.id }));
    document.documentElement.style.setProperty("--composer-height", `${composer}px`);
    document.documentElement.style.setProperty("--kb", under(false));
    const host = document.createElement("div");
    host.style.height = "100%";
    document.getElementById("root").replaceChildren(host);
    root = createRoot(host);
    since = fresh();
    fingers = 0;
    recording = { start: performance.now(), frames: [] };
    root.render(<Chat />);
    if (arrive > 0) later(arrive, () => commit(() => set({ ready: true })));
    const shown = async () => { const end = performance.now() + 6000; while (!(probe.revealed === true && recording.frames.at(-1)?.shown) && performance.now() < end) await wait(10); };
    await shown();
    if (place) {
      // A visit that ended part-way up, then this one: the place is saved by the app's own code.
      probe.viewport.release();
      watched.scrollTop = Math.max(0, watched.scrollHeight * place);
      await wait(200);
      // The last frame is what the reader left; getting there was not a finger's doing.
      recording.frames.splice(0, recording.frames.length - 1);
      probe.revealed = false;
      perform({ do: "leave", rows: streaming ? 1 : 0, away: 60, kept: seed % 2 === 0 });
      await shown();
    }
    if (streaming) perform({ do: "stream", ms: streaming.ms, every: streaming.every, chunk: streaming.chunk });
    return { frames: recording.frames.length };
  },
  /** Starts the page's side of the schedule; times are from now. */
  go(actions) {
    const offset = performance.now() - recording.start;
    queue = actions.map((a) => ({ ...a, at: a.at + offset })).sort((a, b) => a.at - b.at);
    return offset;
  },
  finish() {
    const { frames } = recording;
    this.close();
    return frames;
  },
  close() {
    recording = null;
    queue = [];
    for (const id of jobs) clearTimeout(id);
    jobs.clear();
    root?.unmount();
    root = null;
    probe.revealed = false;
    blocks.clear();
    blockListeners.clear();
    blockElements.clear();
    added.clear();
  },
  perform,
  /**
   * Where to put a finger on something, or null when it is not on screen. `beside` misses it by that many pixels: above it, or
   * below. A finger is wider than the point it is reported at, so the browser gives it the button all the same.
   */
  find(what, beside = 0) {
    const box = watched?.getBoundingClientRect();
    if (!box) return null;
    const miss = (r) => (beside < 0 ? r.top + beside : beside > 0 ? r.bottom + beside : r.top + r.height / 2);
    if (what === "latest") {
      const button = document.querySelector("[data-testid='jump-next']");
      if (!button || button.getAttribute("aria-hidden") !== "false") return null;
      const r = button.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: miss(r) };
    }
    const folds = [...watched.querySelectorAll("[data-fold]")].map((b) => [b, b.getBoundingClientRect()]).filter(([, r]) => r.top > box.top + 80 && r.bottom < box.bottom - composerHeight() - 10);
    // "steps" is the line in place of a turn's older steps, which looks like any other fold.
    const [button, r] = (what === "steps" ? folds.find(([b]) => b.dataset.fold.startsWith("steps-")) : folds[Math.floor(what * folds.length) % folds.length]) ?? [];
    if (!button) return null;
    return { x: r.left + 60, y: miss(r), id: button.dataset.fold };
  },
  /** The lowest point of the transcript a finger can be put on: above the composer. */
  reach: () => (watched?.clientHeight ?? 844) - composerHeight() - 20,
  /** Beside the transcript: where the reader taps to send, or to go to a search hit. */
  beside() {
    const r = document.querySelector("[data-composer]").getBoundingClientRect();
    return { x: r.right - 20, y: r.bottom - 6 };
  },
  mark: note,
  /** As the browser would say it, for one that has nothing to hide a page behind. */
  hide(hidden) {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
    document.dispatchEvent(new Event("visibilitychange"));
  },
  get state() { return state; },
  get viewport() { return probe.viewport; },
};
