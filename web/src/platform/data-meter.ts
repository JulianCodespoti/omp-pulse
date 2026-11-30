/**
 * The data meter: how many bytes this device has received from the computer, so
 * the Performance setting can show what its choices cost.
 *
 * Two sources are counted at the two places every byte already passes through:
 * the live socket (`noteLive`, the size of each frame as it arrived, so a
 * compressed frame counts compressed) and daemon requests (`noteHttp`, the
 * response's `Content-Length` when it states one). Both are received bytes only;
 * what the phone uploads is small next to it and is not counted. A text frame is
 * counted in characters, which undercounts the rare non-ASCII byte.
 *
 * Totals are kept per calendar day for two weeks (local storage, so they survive
 * a restart) and per run of the app (memory). Nothing here leaves the device.
 */
import { useSyncExternalStore } from "react";

export const METER_KEY = "omp-data-meter";
export const METER_DAYS = 14;
const FLUSH_MS = 5_000;
const NOTIFY_MS = 1_000;
const DAY_MS = 86_400_000;

export interface Totals {
  readonly live: number;
  readonly http: number;
}

export interface MeterDay {
  readonly day: string;
  readonly bytes: number;
}

export interface MeterSnapshot {
  /** Since the app started. */
  readonly session: Totals;
  readonly today: Totals;
  /** The last seven days including today. */
  readonly week: Totals;
  /** Oldest first, one entry per day that has any bytes, at most `METER_DAYS`. */
  readonly days: readonly MeterDay[];
}

const ZERO: Totals = { live: 0, http: 0 };
const add = (a: Totals, b: Totals): Totals => ({ live: a.live + b.live, http: a.http + b.http });

/** Local calendar day, `2026-11-29`. */
export function dayKey(at: number): string {
  const date = new Date(at);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

function whole(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** Stored days, with anything malformed or older than the window dropped. Never throws. */
export function parseMeter(raw: string | null, now: number): Map<string, Totals> {
  const days = new Map<string, Totals>();
  if (!raw) return days;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return days;
    const oldest = dayKey(now - (METER_DAYS - 1) * DAY_MS);
    for (const [day, value] of Object.entries(parsed)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < oldest || typeof value !== "object" || value === null) continue;
      days.set(day, { live: whole(Reflect.get(value, "live")), http: whole(Reflect.get(value, "http")) });
    }
  } catch { /* a damaged record starts the meter again */ }
  return days;
}

let days: Map<string, Totals> | null = null;
let session: Totals = ZERO;
let snapshot: MeterSnapshot | null = null;
let flushTimer: ReturnType<typeof setTimeout> | undefined;
let notifyTimer: ReturnType<typeof setTimeout> | undefined;
let lifecycleBound = false;
const listeners = new Set<() => void>();

function flushIfDirty(): void {
  if (flushTimer === undefined) return;
  clearTimeout(flushTimer);
  flush();
}

function bindLifecycleFlush(): void {
  if (lifecycleBound) return;
  lifecycleBound = true;
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flushIfDirty();
    });
  }
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", flushIfDirty);
  }
}

function load(): Map<string, Totals> {
  if (!days) {
    let raw: string | null = null;
    try { raw = localStorage.getItem(METER_KEY); } catch { /* unavailable */ }
    days = parseMeter(raw, Date.now());
  }
  return days;
}

function build(now: number): MeterSnapshot {
  const all = load();
  const today = dayKey(now);
  const weekStart = dayKey(now - 6 * DAY_MS);
  let week = ZERO;
  for (const [day, totals] of all) if (day >= weekStart && day <= today) week = add(week, totals);
  return {
    session,
    today: all.get(today) ?? ZERO,
    week,
    days: [...all].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, totals]) => ({ day, bytes: totals.live + totals.http })),
  };
}

function flush(): void {
  flushTimer = undefined;
  try { localStorage.setItem(METER_KEY, JSON.stringify(Object.fromEntries(load()))); } catch { /* the in-memory total stays right */ }
}

function changed(): void {
  snapshot = null;
  bindLifecycleFlush();
  flushTimer ??= setTimeout(flush, FLUSH_MS);
  // A busy stream is many frames a second; the screen showing the total needs one repaint a second.
  notifyTimer ??= setTimeout(() => {
    notifyTimer = undefined;
    for (const listener of listeners) listener();
  }, NOTIFY_MS);
}

function note(kind: keyof Totals, bytes: number): void {
  const size = whole(bytes);
  if (size === 0) return;
  const delta: Totals = { live: 0, http: 0, [kind]: size };
  session = add(session, delta);
  const all = load();
  const key = dayKey(Date.now());
  all.set(key, add(all.get(key) ?? ZERO, delta));
  // Prune on write so a long-running app does not keep every day it has ever seen.
  if (all.size > METER_DAYS) for (const day of [...all.keys()].sort().slice(0, all.size - METER_DAYS)) all.delete(day);
  changed();
}

/** Bytes of one frame received on the live socket. */
export const noteLive = (bytes: number): void => note("live", bytes);
/** Bytes of one daemon response. */
export const noteHttp = (bytes: number): void => note("http", bytes);

export function getMeter(): MeterSnapshot {
  snapshot ??= build(Date.now());
  return snapshot;
}

/** Forget every total, here and in storage. */
export function resetMeter(): void {
  days = new Map();
  session = ZERO;
  clearTimeout(flushTimer);
  flushTimer = undefined;
  try { localStorage.removeItem(METER_KEY); } catch { /* unavailable */ }
  snapshot = null;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useDataMeter(): MeterSnapshot {
  return useSyncExternalStore(subscribe, getMeter, getMeter);
}

/** For tests: drop the in-memory state and cancel timers without touching storage. */
export function resetMeterForTests(): void {
  days = null;
  session = ZERO;
  snapshot = null;
  clearTimeout(flushTimer);
  clearTimeout(notifyTimer);
  flushTimer = undefined;
  notifyTimer = undefined;
}

/** `0 B`, `812 B`, `3.4 KB`, `1.20 MB`: for the meter's rows. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes < 100 * 1024 * 1024 ? 2 : 1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
