/**
 * The recording's watching half, fetched only while recording is on: what the
 * page did (taps, scrolling, layout shifts, slow frames, errors), what the open
 * chat showed, and the upload to the computer. Rows others report themselves
 * (the controller's sync decisions, sends, screens) arrive through `track`.
 *
 * INVARIANT: watching must not cause what it looks for. Everything here is a
 * passive listener, a browser observer or a timer that stops while the page is
 * hidden; nothing measures layout during a scroll or a stream.
 */
import { streamSmoothness } from "../domain/stream-pacing";
import { slotOf, type UiMessage } from "../domain/messages";
import type { OmpSessionState } from "../runtime/omp-store";
import { startVisibleInterval } from "../runtime/visible-interval";
import { readPairingToken } from "./browser-storage";
import { isNativeShell } from "./native-shell";
import { getPerformance } from "./performance";
import {
  KEPT_KEY,
  bufferedRows,
  chatId,
  noticeText,
  returnRows,
  setTelemetry,
  takeRows,
  takeTallies,
  tally,
  telemetryOn,
  telemetryStore,
  track,
  trackClick,
  type Fields,
  type Row,
} from "./telemetry";

const UPLOAD_MS = 15_000;
const SAMPLE_MS = 60_000;
/** One request's rows. The daemon takes 1 MiB. */
const BATCH_CHARS = 700_000;
const BATCH_ROWS = 2_000;
/** A page being hidden may send this much and no more (the browser's limit for all `keepalive` requests). */
const PARTING_CHARS = 60_000;
/** What waits in storage for the next launch when it could not be sent. */
const KEPT_CHARS = 200_000;
const RUN_KEY = "omp-telemetry-run";

type Stop = () => void;
/** One launch's rows as JSON, oldest first. */
interface Unsent { run: string; rows: string[] }

export function startRecorder(): (keep: boolean) => void {
  if (!telemetryOn()) return () => {};
  const run = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  const stops: Stop[] = [recordLaunch(run), watchPage(), watchTaps(), watchScrolling(), watchPerformance(), watchErrors()];
  const store = telemetryStore();
  if (store) stops.push(watchChat(store.getState, store.subscribe));
  const uploader = startUploader(run);
  return (keep) => {
    for (const stop of stops) stop();
    uploader(keep);
  };
}

/** When a performance timestamp happened, on the wall clock. Not `timeOrigin`: a phone that slept leaves that behind. */
function wallClock(at: number): number {
  return Date.now() - (performance.now() - at);
}

/** Error text worth keeping, without the excerpt of the data it failed on. */
export function errorText(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : typeof error === "string" ? error : Object.prototype.toString.call(error);
  // "Unexpected token 'h', "here is wh"... is not valid JSON" quotes a message.
  return noticeText(text.replace(/(?:, )?["“].*["”](?:\.\.\.|…)? is not valid JSON/s, " (not valid JSON)"));
}

const CONTROL = "button,a[href],summary,select,label,input,textarea,[role=button],[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox],[role=switch],[role=tab],[role=option],[role=radio],[role=checkbox]";

/** Names an element by its test id and kind. Never by its text or label: those hold chat titles and messages. */
export function describe(node: Node | null | undefined): string {
  const el = node instanceof Element ? node : node?.parentElement;
  if (!el) return "?";
  const named = el.closest("[data-testid]");
  const control = el.closest(CONTROL) ?? el;
  const slot = control.closest("[data-slot]")?.getAttribute("data-slot");
  const kind = control.getAttribute("role") ?? control.localName;
  // Much of the transcript carries no test id. Its classes come from the source, so they say where to look.
  const style = named || slot ? undefined : [...control.classList].slice(0, 3).map((name) => `.${name}`).join("");
  const parts = [named?.getAttribute("data-testid"), slot, kind, style].filter(Boolean);
  return [...new Set(parts)].join(" ").slice(0, 100);
}

/** At most `perMinute` rows; the next row says how many were left out. */
function limited(perMinute: number): (kind: string, fields: Fields, at?: number) => void {
  let minute = 0;
  let used = 0;
  let skipped = 0;
  return (kind, fields, at) => {
    const now = Math.floor(Date.now() / 60_000);
    if (now !== minute) { minute = now; used = 0; }
    if (used >= perMinute) { skipped++; return; }
    used++;
    track(kind, skipped ? { ...fields, skipped } : fields, at);
    skipped = 0;
  };
}

// Strip the suffix first: slashes in a query or in a chat's #s= fragment
// are not part of the URL path. Never decode an encoded path into a filename.
const LOCATION = /^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,95}(?:\.min)?\.[cm]?js(?::[0-9]{1,10}){0,2}$/;
function scriptLocation(url: string | undefined, ...position: (number | undefined)[]): string | undefined {
  if (!url || /^(?!https?:)[a-z]+:/i.test(url)) return;
  const path = url.split(/[?#]/, 1)[0];
  const file = path.slice(path.lastIndexOf("/") + 1);
  if (path.includes("%") || file.includes(":")) return;
  const at = [file, ...position.filter((n) => Number.isSafeInteger(n))].join(":");
  return LOCATION.test(at) ? at : undefined;
}

function scriptName(name: unknown): string | undefined {
  return typeof name === "string" && name.length <= 100 && /^[a-zA-Z_$][\w$]*(?:\.[a-zA-Z_$][\w$]*)*$/.test(name)
    && !/\.jsonl/i.test(name) ? name : undefined;
}

const BUILD = /^[a-zA-Z0-9_-]{1,64}$/;
const buildId = (value: unknown) => typeof value === "string" && BUILD.test(value);

// Recheck both live and retained rows at the boundary. Old WebViews kept
// the page's #s= fragment as a script location and raw URLs in stack traces.
function serialise(row: Fields): string {
  if (row.k === "freeze") {
    row.by = Array.isArray(row.by) ? row.by.slice(0, 3).map((item: Fields | null) => ({
      ms: typeof item?.ms === "number" ? item.ms : undefined,
      layoutMs: typeof item?.layoutMs === "number" ? item.layoutMs : undefined,
      at: typeof item?.at === "string" && LOCATION.test(item.at) ? item.at : undefined,
      what: scriptName(item?.what), fn: scriptName(item?.fn),
    })) : [];
  }
  if (row.k === "error") {
    if (typeof row.at !== "string" || !LOCATION.test(row.at)) delete row.at;
    if (Array.isArray(row.stack)) row.stack = row.stack.filter(line => typeof line === "string" && LOCATION.test(line)).slice(0, 6);
    else delete row.stack;
  }
  if (typeof row.chat === "string" && /[\\/%?#]/.test(row.chat)) row.chat = chatId(row.chat);
  for (const field of ["text", "error"]) {
    const value = row[field];
    if (typeof value === "string") row[field] = noticeText(value);
    else if (value != null) delete row[field];
  }
  return JSON.stringify(row);
}

function restoreRow(line: string): string[] {
  try {
    const row = JSON.parse(line);
    if (typeof row?.k !== "string" || !Number.isSafeInteger(row.t)) return [];
    if (!buildId(row.apkId)) delete row.apkId;
    if (!buildId(row.release)) delete row.release;
    if (!["android-app", "mobile-web", "desktop-web"].includes(row.surface)) delete row.surface;
    if (typeof row.automated !== "boolean") delete row.automated;
    return [serialise(row)];
  } catch { return []; }
}

// ---- sending ------------------------------------------------------------------

function readUnsent(): Unsent[] {
  try {
    const raw = localStorage.getItem(KEPT_KEY);
    if (raw === null) return [];
    const kept: unknown = JSON.parse(raw);
    const clean = Array.isArray(kept) ? kept.flatMap((one) => {
      if (!buildId(one?.run) || !Array.isArray(one.rows)) return [];
      const rows = one.rows.flatMap((row: unknown) => typeof row === "string" ? restoreRow(row) : []);
      return rows.length ? [{ run: one.run, rows }] : [];
    }) : [];
    keepUnsent(clean);
    return clean;
  } catch { keepUnsent([]); return []; }
}

function keepUnsent(unsent: readonly Unsent[]): void {
  let room = KEPT_CHARS;
  const kept: Unsent[] = [];
  // Newest first: what happened just before the app went away explains the most.
  for (const { run, rows } of [...unsent].reverse()) {
    let from = rows.length;
    while (from > 0 && room >= rows[from - 1].length) room -= rows[--from].length;
    if (from < rows.length) kept.unshift({ run, rows: rows.slice(from) });
    if (from > 0) break;
  }
  try {
    if (kept.length) localStorage.setItem(KEPT_KEY, JSON.stringify(kept));
    else localStorage.removeItem(KEPT_KEY);
  } catch {
    // A quota failure while replacing a legacy queue must not leave its
    // unfiltered contents there. Never evict the reader's drafts.
    try { localStorage.removeItem(KEPT_KEY); } catch { /* storage refused */ }
  }
}

/** Where a batch of at most `chars` ends. Always at least one row. */
function batchEnd(rows: readonly string[], from: number, chars: number): number {
  let end = from;
  let size = 0;
  while (end < rows.length && end - from < BATCH_ROWS && (end === from || size + rows[end].length < chars)) size += rows[end++].length + 1;
  return end;
}

type Outcome = "sent" | "later" | "off";

async function send(run: string, rows: readonly string[], options: { parting?: boolean; position?: Fields | null } = {}): Promise<Outcome> {
  const token = readPairingToken();
  if (!token) return "later";
  const head = JSON.stringify({ run, now: Date.now(), position: options.position ?? undefined });
  try {
    const response = await fetch("/api/telemetry/rows", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: `${head.slice(0, -1)},"rows":[${rows.join(",")}]}`,
      keepalive: options.parting,
      signal: AbortSignal.timeout(20_000),
    });
    // A computer from before recording existed.
    if (response.status === 404) { setTelemetry(false); return "off"; }
    if (response.status === 401 || response.status === 403 || response.status >= 500) return "later";
    const answer: unknown = await response.json().catch(() => null);
    if (answer && typeof answer === "object" && "enabled" in answer && answer.enabled === false) {
      setTelemetry(false);
      return "off";
    }
    // Any other refusal would refuse the same rows again.
    return "sent";
  } catch { return "later"; }
}

/** What the phone holds of the open chat, once it has had time to be right. */
function position(shownAt: number, openedAt: number): Fields | null {
  const state = telemetryStore()?.getState();
  const settled = Date.now() - Math.max(shownAt, openedAt) > 10_000;
  return settled && state?.sessionPath && !state.isOpening && state.endOffset > 0 && state.evictedBottom === 0
    ? { session: state.sessionPath, end: state.endOffset }
    : null;
}

// getStatus describes the installed shell. The daemon can already be
// advertising a different APK by the time the phone reconnects.
async function installedApk(): Promise<string> {
  type Shell = Window & { Capacitor?: { Plugins?: { OmpNotify?: { getStatus(): Promise<{ releaseId?: string }> } } } };
  try {
    const status = await (window as Shell).Capacitor?.Plugins?.OmpNotify?.getStatus();
    const id = status?.releaseId;
    return id && buildId(id) ? id : "unknown";
  } catch { return "unknown"; }
}

function startUploader(run: string): (keep: boolean) => void {
  const earlier = readUnsent();
  const native = isNativeShell();
  const mobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
  const release = import.meta.env?.VITE_RELEASE_ID || "dev";
  const stamp = {
    release: buildId(release) ? release : "unknown",
    surface: native ? "android-app" : mobile ? "mobile-web" : "desktop-web",
    automated: navigator.webdriver === true || /HeadlessChrome/i.test(navigator.userAgent),
    apkId: native ? "unknown" : undefined,
  };
  const line = (row: Row) => serialise({ ...row, ...stamp });
  let stopped = false;
  let sending: Row[] = [];
  let busy = false;
  let shownAt = Date.now();
  let opened = { generation: -1, at: 0 };

  const upload = async () => {
    if (stopped || !telemetryOn()) return;
    const generation = telemetryStore()?.getState().openGeneration ?? -1;
    if (generation !== opened.generation) opened = { generation, at: Date.now() };
    if (busy) return;
    busy = true;
    try {
      while (earlier.length) {
        const [{ run: past, rows }] = earlier;
        const end = batchEnd(rows, 0, BATCH_CHARS);
        const outcome = await send(past, rows.slice(0, end));
        if (stopped || !telemetryOn() || outcome !== "sent") return;
        rows.splice(0, end);
        if (!rows.length) earlier.shift();
        keepUnsent(earlier);
      }
      const { rows, lost } = takeRows();
      if (lost) track("lost", { rows: lost });
      sending = rows;
      const lines = rows.map(line);
      for (let from = 0; from < lines.length;) {
        const end = batchEnd(lines, from, BATCH_CHARS);
        const last = end === lines.length;
        const outcome = await send(run, lines.slice(from, end), { position: last ? position(shownAt, opened.at) : null });
        if (stopped || !telemetryOn() || outcome === "off") return;
        if (outcome === "later") { returnRows(rows.slice(from)); return; }
        from = end;
        sending = rows.slice(from);
      }
    } finally {
      busy = false;
      sending = [];
    }
  };

  // Android may end a hidden page without another word, so what it holds is
  // sent now if it fits and kept for the next launch until that is confirmed.
  const part = () => {
    if (!telemetryOn()) return;
    const held = [...sending, ...takeRows().rows];
    if (!held.length) return;
    const lines = held.map(line);
    keepUnsent([...earlier, { run, rows: lines }]);
    const end = batchEnd(lines, 0, PARTING_CHARS);
    const inFlight = sending.length;
    void send(run, lines.slice(0, end), { parting: true }).then((outcome) => {
      if (stopped || !telemetryOn() || outcome === "off") return;
      const rest = outcome === "sent" ? held.slice(end) : held.slice(inFlight);
      returnRows(rest);
      if (document.visibilityState === "hidden") keepUnsent([...earlier, { run, rows: rest.map(line) }]);
    });
  };

  const onVisibility = () => {
    if (document.visibilityState === "hidden") return part();
    shownAt = Date.now();
    // Back alive: memory has these rows, and storage must not send them again.
    keepUnsent(earlier);
  };
  document.addEventListener("visibilitychange", onVisibility);
  const stopTimer = startVisibleInterval(() => void upload(), UPLOAD_MS);
  // Wait only for the first normal upload. Never make page hide or a
  // subsequent upload wait for a stalled bridge.
  let deadline: number | undefined;
  if (native) {
    deadline = window.setTimeout(() => void upload(), 1_000);
    void installedApk().then((id) => {
      stamp.apkId = id;
      window.clearTimeout(deadline);
      void upload();
    });
  } else void upload();
  return (keep) => {
    stopped = true;
    window.clearTimeout(deadline);
    stopTimer();
    document.removeEventListener("visibilitychange", onVisibility);
    if (!keep) try { localStorage.removeItem(KEPT_KEY); } catch { /* nothing kept */ }
  };
}

// ---- the app itself ------------------------------------------------------------

/** One row for this launch, saying how the last one ended: a page that vanished while shown crashed or was killed. */
function recordLaunch(run: string): Stop {
  const mark = (state: "shown" | "hidden" | "closed") => {
    try { localStorage.setItem(RUN_KEY, JSON.stringify({ run, state, at: Date.now() })); } catch { /* the next launch will not know */ }
  };
  let before: { state?: string; at?: number } = {};
  try { before = JSON.parse(localStorage.getItem(RUN_KEY) ?? "{}") ?? {}; } catch { /* unknown */ }
  const visible = () => mark(document.visibilityState === "hidden" ? "hidden" : "shown");
  visible();

  const now = performance.now();
  const page = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
  const painted = performance.getEntriesByName("first-contentful-paint")[0]?.startTime;
  const { mode, level } = getPerformance();
  const device = navigator as Navigator & { deviceMemory?: number };
  track("app.start", {
    before: before.state === "shown" || before.state === "hidden" || before.state === "closed" ? before.state : null,
    beforeMs: typeof before.at === "number" ? Date.now() - before.at : null,
    how: page?.type,
    paintMs: painted === undefined ? undefined : Math.round(painted),
    readyMs: Math.round(now),
    engine: /(?:Chrome|Version|Firefox)\/[\d.]+/.exec(navigator.userAgent)?.[0],
    android: /Android [\d.]+/.exec(navigator.userAgent)?.[0],
    width: innerWidth,
    height: innerHeight,
    dpr: devicePixelRatio,
    cores: navigator.hardwareConcurrency,
    memoryGb: device.deviceMemory,
    mode,
    level,
  }, wallClock(0));

  const closed = () => mark("closed");
  document.addEventListener("visibilitychange", visible);
  window.addEventListener("pagehide", closed);
  window.addEventListener("pageshow", visible);
  const beat = startVisibleInterval(visible, UPLOAD_MS);
  return () => {
    beat();
    document.removeEventListener("visibilitychange", visible);
    window.removeEventListener("pagehide", closed);
    window.removeEventListener("pageshow", visible);
  };
}

type Connection = EventTarget & { effectiveType?: string; type?: string; rtt?: number; downlink?: number };
type Battery = { level: number; charging: boolean };

// Interaction is a proxy, not gaze. Close the preceding span before
// changing focus, and never carry an input window through a blur or sleep.
function watchAttention(signal: AbortSignal): () => void {
  let focused = false;
  let since = performance.now();
  let until = 0;
  let active = 0;
  let counted = since;
  const accrue = (now: number) => {
    active += Math.max(0, Math.min(now, until) - counted);
    counted = now;
  };
  const input = (event: Event) => {
    if (!focused || !event.isTrusted) return;
    const now = performance.now();
    accrue(now);
    until = now + 30_000;
  };
  const report = (reason: "start" | "focus" | "blur" | "visibility" | "sample") => {
    const now = performance.now();
    accrue(now);
    const focusedMs = focused ? Math.round(now - since) : 0;
    const visible = document.visibilityState === "visible";
    focused = visible && reason !== "blur" && (reason === "focus" || document.hasFocus());
    if (!focused) until = 0;
    track("attention", { reason, visible, focused, focusedMs, activeMs: Math.round(active) });
    since = now;
    active = 0;
  };
  for (const type of ["pointerdown", "wheel", "keydown"]) {
    document.addEventListener(type, input, { signal, passive: true, capture: true });
  }
  window.addEventListener("focus", () => report("focus"), { signal });
  window.addEventListener("blur", () => report("blur"), { signal });
  document.addEventListener("visibilitychange", () => report("visibility"), { signal });
  report("start");
  return () => report("sample");
}

function watchPage(): Stop {
  const events = new AbortController();
  const { signal } = events;
  const sampleAttention = watchAttention(signal);
  const connection = (navigator as Navigator & { connection?: Connection }).connection;
  const network = () => track("net", { online: navigator.onLine, type: connection?.type ?? connection?.effectiveType, rtt: connection?.rtt });
  let since = Date.now();
  document.addEventListener("visibilitychange", () => {
    track("shown", { shown: document.visibilityState !== "hidden", afterMs: Date.now() - since });
    since = Date.now();
  }, { signal });
  window.addEventListener("online", network, { signal });
  window.addEventListener("offline", network, { signal });
  connection?.addEventListener("change", network, { signal });
  network();

  // The soft keyboard takes a third of the screen or more; nothing else does.
  const viewport = window.visualViewport;
  let tallest = viewport?.height ?? 0;
  let keyboard = false;
  viewport?.addEventListener("resize", () => {
    tallest = Math.max(tallest, viewport.height);
    const open = tallest - viewport.height > tallest / 5;
    if (open === keyboard) return;
    keyboard = open;
    track("keyboard", { open, height: Math.round(viewport.height) });
  }, { signal });

  let battery: Battery | null = null;
  void (navigator as Navigator & { getBattery?: () => Promise<Battery> }).getBattery?.().then((found) => { battery = found; }, () => undefined);
  const sample = startVisibleInterval(() => {
    sampleAttention();
    const heap = (performance as Performance & { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory;
    track("sample", {
      heapMb: heap ? Math.round(heap.usedJSHeapSize / 1_048_576) : undefined,
      heapLimitMb: heap ? Math.round(heap.jsHeapSizeLimit / 1_048_576) : undefined,
      nodes: document.getElementsByTagName("*").length,
      held: telemetryStore()?.getState().messages.length,
      buffered: bufferedRows().length,
      battery: battery ? Math.round(battery.level * 100) : undefined,
      charging: battery?.charging,
      counts: takeTallies(),
    });
  }, SAMPLE_MS);
  return () => { events.abort(); sample(); };
}

function watchErrors(): Stop {
  const events = new AbortController();
  const note = limited(30);
  const report = (where: string, error: unknown, extra: Fields = {}) => {
    const stack = error instanceof Error ? error.stack?.split("\n").slice(1, 7).flatMap((line) => {
      const frame = /(?:^\s*at |\()([^\s()]+):(\d+):(\d+)\)?$/.exec(line);
      const at = frame && scriptLocation(frame[1], Number(frame[2]), Number(frame[3]));
      return at ? [at] : [];
    }) : undefined;
    note("error", { where, text: errorText(error), stack, ...extra });
  };
  window.addEventListener("error", (event) => {
    // Layout that changed inside a resize callback is left for the next frame.
    // The browser says so as an error; it is a count of layout churn.
    if (event.message?.startsWith("ResizeObserver loop")) return tally("resizeLoops");
    if (!event.error && !event.message) return;
    // Without a script to name, this is the page's own address, and the part
    // after # is the open chat's file.
    report("page", event.error ?? event.message, { at: scriptLocation(event.filename, event.lineno, event.colno) });
  }, { signal: events.signal });
  window.addEventListener("unhandledrejection", (event) => report("promise", event.reason), { signal: events.signal });
  // React reports what a boundary caught here, and so do libraries.
  const original = console.error;
  const patched = (...args: unknown[]) => {
    original.apply(console, args);
    report("console", args.find((arg) => arg instanceof Error) ?? args[0]);
  };
  console.error = patched;
  return () => {
    events.abort();
    if (console.error === patched) console.error = original;
  };
}

// ---- touch ----------------------------------------------------------------------

/** How long a tap may go unanswered on screen before it counts as ignored. */
const ANSWER_MS = 1_000;
/** Changes a control makes when it answers. Press feedback (styles, data-pressed) is not an answer. */
const ANSWERS = ["class", "hidden", "disabled", "open", "value", "inert", "data-state", "data-open", "data-checked", "data-selected",
  "aria-expanded", "aria-checked", "aria-pressed", "aria-selected", "aria-current", "aria-busy", "aria-disabled", "aria-hidden", "aria-label"];

function watchTaps(): Stop {
  const events = new AbortController();
  const passive = { signal: events.signal, passive: true, capture: true };
  let recent: { el: string; at: number }[] = [];
  let settle: (() => void) | null = null;

  const awaitAnswer = (el: string, at: number) => {
    settle?.();
    const answered = new AbortController();
    const done = () => {
      changes.disconnect();
      answered.abort();
      window.clearTimeout(timer);
      if (settle === done) settle = null;
    };
    const changes = new MutationObserver(done);
    changes.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ANSWERS });
    const once = { signal: answered.signal, capture: true, passive: true };
    // Moving the view, the focus or the page is an answer too.
    for (const type of ["scroll", "focusin", "focusout", "visibilitychange"]) document.addEventListener(type, done, once);
    window.addEventListener("popstate", done, once);
    const timer = window.setTimeout(() => { done(); track("tap.dead", { el }, at); }, ANSWER_MS);
    settle = done;
  };

  document.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    // A label's click arrives again on the control it names.
    if (!target || event.detail === 0 && target.localName === "input") return;
    const control = target.closest(CONTROL);
    const el = describe(target);
    const at = Date.now();
    trackClick({ el, x: Math.round(event.clientX), y: Math.round(event.clientY), plain: control ? undefined : true });
    recent = [...recent.filter((tap) => at - tap.at < 1_500 && tap.el === el), { el, at }];
    if (recent.length === 3) track("tap.repeated", { el });
    if (control && !control.matches("input,textarea,select,label")) awaitAnswer(el, at);
  }, passive);
  // A disabled control swallows its click, so the tap shows only here.
  document.addEventListener("pointerup", (event) => {
    const control = event.target instanceof Element ? event.target.closest(":disabled,[aria-disabled=true]") : null;
    if (control) track("tap.disabled", { el: describe(control) });
  }, passive);
  return () => { events.abort(); settle?.(); };
}

/** Frame times while something scrolls, whoever moves it: a finger, a fling, or a reply being followed. */
function watchScrolling(): Stop {
  const note = limited(40);
  let frame = 0;
  let last = 0;
  let touched = -Infinity;
  let wheeled = -Infinity;
  let finish: Stop | undefined;
  const started = (target: EventTarget | null) => {
    const el = describe(target instanceof Document ? target.documentElement : target as Node | null);
    const begun = performance.now();
    const gaps: number[] = [];
    let previous = begun;
    finish = () => {
      cancelAnimationFrame(frame);
      frame = 0;
      finish = undefined;
      const sorted = gaps.toSorted((a, b) => a - b);
      note("scroll", {
        el,
        ms: Math.round(previous - begun),
        frames: gaps.length,
        slow: gaps.filter((gap) => gap > 25).length,
        worst: sorted.length ? Math.round(sorted[sorted.length - 1]) : undefined,
        usual: sorted.length ? Math.round(sorted[sorted.length >> 1] * 10) / 10 : undefined,
        short: gaps.length < 15,
        finger: touched >= begun - 100,
        wheel: wheeled >= begun - 100,
      }, wallClock(begun));
    };
    const tick = (now: number) => {
      gaps.push(Math.max(0, now - previous));
      previous = now;
      // Ten seconds at most, so a long reply is several rows and not one average.
      if (document.hidden || now - last > 120 || now - begun > 10_000) return finish?.();
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame((now) => { previous = now; frame = requestAnimationFrame(tick); });
  };
  const onScroll = (event: Event) => {
    last = performance.now();
    if (!frame && !document.hidden) started(event.target);
  };
  const onTouch = () => { touched = performance.now(); };
  const events = new AbortController();
  const options = { passive: true, capture: true, signal: events.signal };
  document.addEventListener("scroll", onScroll, options);
  document.addEventListener("touchmove", onTouch, options);
  document.addEventListener("wheel", () => { wheeled = performance.now(); }, options);
  document.addEventListener("visibilitychange", () => {
    // A hidden WebView may never draw another frame. Finish before upload.
    if (!document.hidden) return;
    finish?.();
    touched = wheeled = -Infinity;
  }, { signal: events.signal });
  return () => {
    cancelAnimationFrame(frame);
    events.abort();
  };
}

// ---- what the browser measures ---------------------------------------------------

interface LayoutShift extends PerformanceEntry {
  value: number;
  hadRecentInput: boolean;
  sources?: { node?: Node | null; previousRect: DOMRectReadOnly; currentRect: DOMRectReadOnly }[];
}
interface LongFrame extends PerformanceEntry {
  blockingDuration?: number;
  styleAndLayoutStart?: number;
  scripts?: { duration: number; invoker?: string; sourceURL?: string; sourceFunctionName?: string; sourceCharPosition?: number; forcedStyleAndLayoutDuration?: number }[];
}

function watchPerformance(): Stop {
  const supported = typeof PerformanceObserver === "undefined" ? [] : PerformanceObserver.supportedEntryTypes ?? [];
  const observers: PerformanceObserver[] = [];
  const observe = (type: string, options: PerformanceObserverInit, each: (entry: PerformanceEntry) => void) => {
    if (!supported.includes(type)) return;
    const observer = new PerformanceObserver((list) => list.getEntries().forEach(each));
    observer.observe({ type, buffered: true, ...options });
    observers.push(observer);
  };

  const shifted = limited(30);
  observe("layout-shift", {}, (entry) => {
    const { value, hadRecentInput, sources = [], startTime } = entry as LayoutShift;
    if (value < 0.01) return tally("smallShifts");
    shifted("shift", {
      score: Math.round(value * 1000) / 1000,
      afterInput: hadRecentInput || undefined,
      moved: sources.slice(0, 3).map(({ node, previousRect: was, currentRect: is }) =>
      ({
        el: describe(node),
        holds: node instanceof Element ? node.querySelector("[data-testid]")?.getAttribute("data-testid") ?? undefined : undefined,
        by: Math.round(is.top - was.top),
        grew: Math.round(is.height - was.height),
      })),
    }, wallClock(startTime));
  });

  const froze = limited(30);
  const frames = supported.includes("long-animation-frame") ? "long-animation-frame" : "longtask";
  observe(frames, {}, (entry) => {
    const { duration, startTime, blockingDuration, styleAndLayoutStart, scripts = [] } = entry as LongFrame;
    // A page no one saw freezing did not freeze for anyone.
    if (duration < 100 || document.hidden) return tally("longFrames");
    froze("freeze", {
      ms: Math.round(duration),
      blockedMs: blockingDuration === undefined ? undefined : Math.round(blockingDuration),
      layoutMs: styleAndLayoutStart ? Math.round(startTime + duration - styleAndLayoutStart) : undefined,
      by: scripts.toSorted((a, b) => b.duration - a.duration).slice(0, 3).map((script) => ({
        ms: Math.round(script.duration),
        what: scriptName(script.invoker),
        fn: scriptName(script.sourceFunctionName),
        at: scriptLocation(script.sourceURL, script.sourceCharPosition),
        layoutMs: Math.round(script.forcedStyleAndLayoutDuration ?? 0) || undefined,
      })),
    }, wallClock(startTime));
  });

  const slow = limited(30);
  observe("event", { durationThreshold: 104 } as PerformanceObserverInit, (entry) => {
    const event = entry as PerformanceEventTiming;
    if (!/^(click|pointerup|keydown|input|beforeinput)$/.test(event.name)) return;
    slow("slow.input", {
      event: event.name,
      el: describe(event.target),
      ms: Math.round(event.duration),
      waitedMs: Math.round(event.processingStart - event.startTime),
      ranMs: Math.round(event.processingEnd - event.processingStart),
    }, wallClock(event.startTime));
  });
  return () => { for (const observer of observers) observer.disconnect(); };
}

// ---- what the open chat shows ------------------------------------------------------

const isEcho = (message: UiMessage) => message.id.startsWith("local:");

/** Things a transcript must never show, judged once it has stood still. Exported for its tests. */
export function transcriptFaults(messages: readonly UiMessage[]): { kind: string; fields: Fields }[] {
  const faults: { kind: string; fields: Fields }[] = [];
  const ids = new Set<string>();
  const twice = messages.filter((message) => ids.size === ids.add(message.id).size);
  if (twice.length) faults.push({ kind: "bug.duplicate", fields: { rows: twice.length, id: twice[0].id } });
  messages.forEach((message, at) => {
    const before = messages[at - 1];
    if (!before || before.role !== message.role || !message.text || before.text !== message.text || before.id === message.id) return;
    // A sent message and the copy shown while it travelled, side by side.
    if (message.role === "user" && isEcho(before) !== isEcho(message)) faults.push({ kind: "bug.echo", fields: { id: message.id } });
    // Two equal short answers happen; two equal long ones are one answer twice.
    if (message.role === "assistant" && message.text.length > 60) faults.push({ kind: "bug.repeat", fields: { id: message.id, chars: message.text.length } });
  });
  return faults;
}

/** Whether `after` lost the newest message `before` ended with, under any of the names a row can carry over. */
export function lostNewest(before: readonly UiMessage[], after: readonly UiMessage[]): UiMessage | null {
  const newest = before.findLast((message) => !isEcho(message));
  if (!newest) return null;
  const kept = after.some((message) => message.id === newest.id || slotOf(message) === slotOf(newest)
    || message.responseKey !== undefined && message.responseKey === newest.responseKey);
  return kept ? null : newest;
}

function watchChat(getState: () => OmpSessionState, subscribe: (listener: (state: OmpSessionState, previous: OmpSessionState) => void) => () => void): Stop {
  const facts = (state: OmpSessionState): Fields => ({
    connection: state.connection,
    offline: state.offline,
    opening: state.isOpening,
    error: state.error === null ? null : errorText(state.error),
    working: state.agentWorking,
    streaming: state.streamingMessage !== null,
    queued: state.queuedCount,
    oldCopy: state.staleHistory !== null,
    compacting: state.compacting !== null,
    retrying: state.autoRetry !== null,
    refused: state.authRejected,
    loadingEarlier: state.loadingEarlier,
    newerDropped: state.evictedBottom > 0,
  });
  let known = facts(getState());
  track("chat", { ...known, held: getState().messages.length, end: getState().endOffset });

  let openedAt = Date.now();
  let reply: { at: number; last: number; updates: number; gap: number; chars: number } | null = null;
  const said = new Set<string>();
  let faults: number | undefined;
  const lookForFaults = () => {
    faults = undefined;
    const { messages, isOpening } = getState();
    if (isOpening) return;
    for (const { kind, fields } of transcriptFaults(messages)) {
      // Once per fault, not once per message that arrives under it.
      const key = `${kind} ${String(fields.id)}`;
      if (said.has(key)) continue;
      said.add(key);
      track(kind, fields);
    }
  };

  const stopStore = subscribe((state, previous) => {
    if (state.openGeneration !== previous.openGeneration) { openedAt = Date.now(); said.clear(); }
    const next = facts(state);
    const changed: Fields = {};
    for (const key in next) if (next[key] !== known[key]) changed[key] = next[key];
    known = next;
    if (Object.keys(changed).length) track("chat", { ...changed, held: state.messages.length, end: state.endOffset });

    const live = state.streamingMessage;
    if (live !== previous.streamingMessage) {
      const now = performance.now();
      if (live) {
        reply ??= { at: now, last: now, updates: 0, gap: 0, chars: 0 };
        reply.updates++;
        reply.gap = Math.max(reply.gap, now - reply.last);
        reply.last = now;
        reply.chars = live.text.length;
      } else if (reply) {
        track("reply", { ms: Math.round(reply.last - reply.at), updates: reply.updates, longestGapMs: Math.round(reply.gap), chars: reply.chars, drawn: streamSmoothness() });
        reply = null;
      }
    }

    if (state.messages !== previous.messages) {
      if (faults === undefined && !document.hidden) faults = window.setTimeout(lookForFaults, 1_500);
      // Back clears the rows and the path, but only the next open changes the generation.
      const sameView = state.sessionPath !== null && state.sessionPath === previous.sessionPath
        && state.openGeneration === previous.openGeneration && state.evictedBottom === 0 && previous.evictedBottom === 0;
      // The copy kept on the phone gives way to the real page in the first seconds.
      if (sameView && Date.now() - openedAt > 10_000) {
        const lost = lostNewest(previous.messages, state.messages);
        if (lost) track("bug.vanished", { id: lost.id, role: lost.role, had: previous.messages.length, held: state.messages.length });
      }
    }
  });

  // Messages held but none drawn: a blank chat. Twice running, so a screen on its way in is not one.
  let blank = 0;
  const look = startVisibleInterval(() => {
    const { messages, isOpening } = getState();
    const scroller = document.querySelector(".chat-scroll");
    const nothing = scroller !== null && !isOpening && messages.length > 0
      && scroller.querySelector("[data-testid=chat-message],[data-entry-id]") === null;
    blank = nothing ? blank + 1 : 0;
    if (blank === 2) track("bug.blank", { held: messages.length });
  }, 5_000);
  return () => {
    stopStore();
    look();
    window.clearTimeout(faults);
  };
}
