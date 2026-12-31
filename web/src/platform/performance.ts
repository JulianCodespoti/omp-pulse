/**
 * Performance: how much of the phone's data and memory the app spends to feel
 * quicker, chosen per device in Settings → Performance.
 *
 * A mode picks a profile, a handful of knobs that other modules read at the moment they act:
 *
 * - `lean`: the daemon withholds what a phone does not need to read live (the
 *   model's thinking text while its section is folded, and the running output of
 *   a tool while it works). The canonical text always arrives with the message
 *   itself, so nothing is lost, only shown later. Sent as the `lean` socket
 *   capability.
 * - `prefetchEarlier`: when the main thread is idle, fetch the page above the
 *   first one so scrolling up finds history already there.
 * - `cachedChats` / `cacheBytes`: how many chats, and how many bytes of them, the
 *   offline cache keeps on the device for instant opens.
 * - `pollScale`: multiplies the sessions-list poll interval.
 * - `preloadChunks`: fetch the app's other screens while the phone is idle.
 *
 * "Auto" resolves from the connection the browser reports, and re-resolves when
 * that changes. The resolved level is what the knobs read; the stored choice is
 * only the mode.
 */
import { useSyncExternalStore } from "react";

export type PerformanceMode = "auto" | "saver" | "balanced" | "max";
export type PerformanceLevel = Exclude<PerformanceMode, "auto">;

export interface PerformanceProfile {
  readonly lean: boolean;
  readonly prefetchEarlier: boolean;
  readonly cachedChats: number;
  readonly cacheBytes: number;
  readonly pollScale: number;
  readonly preloadChunks: boolean;
}

const MIB = 1024 * 1024;

/** Balanced is the app as it behaved before this setting existed. */
export const PROFILES: Readonly<Record<PerformanceLevel, PerformanceProfile>> = {
  saver: { lean: true, prefetchEarlier: false, cachedChats: 4, cacheBytes: 1 * MIB, pollScale: 2, preloadChunks: false },
  balanced: { lean: false, prefetchEarlier: true, cachedChats: 24, cacheBytes: 24 * MIB, pollScale: 1, preloadChunks: true },
  max: { lean: false, prefetchEarlier: true, cachedChats: 48, cacheBytes: 48 * MIB, pollScale: 1, preloadChunks: true },
};

export interface PerformanceChoice {
  readonly value: PerformanceMode;
  readonly label: string;
  readonly hint: string;
}

export const PERFORMANCE_MODES: readonly PerformanceChoice[] = [
  { value: "auto", label: "Auto", hint: "Follows your connection: Data saver on a slow or metered link, Maximum on fast Wi-Fi." },
  { value: "saver", label: "Saver", hint: "Data saver: skips thinking text and live tool output while they stream, prefetches nothing, keeps fewer chats on this device and checks for new chats less often." },
  { value: "balanced", label: "Balanced", hint: "Streams everything. The Android app also saves recent messages from up to 20 chats per computer for offline reading." },
  { value: "max", label: "Max", hint: "Maximum: Balanced, plus a much larger on-device cache so more chats open instantly. Uses the most storage." },
];

/** What the browser reports about the link; every field is optional because most browsers report none. */
export interface ConnectionHint {
  readonly saveData?: boolean;
  readonly effectiveType?: string;
  readonly type?: string;
}

/**
 * The level Auto resolves to. Cautious by default: only a link that reports a
 * fast, unmetered connection gets Maximum, and a browser that says nothing gets Balanced.
 */
export function resolveLevel(hint: ConnectionHint | null): PerformanceLevel {
  if (!hint) return "balanced";
  if (hint.saveData === true || hint.effectiveType === "slow-2g" || hint.effectiveType === "2g") return "saver";
  if (hint.type === "cellular" || hint.effectiveType === "3g") return "balanced";
  if (hint.effectiveType === "4g") return "max";
  return "balanced";
}

export const PERFORMANCE_KEY = "omp-performance";

export function parsePerformanceMode(raw: string | null): PerformanceMode {
  return PERFORMANCE_MODES.find((choice) => choice.value === raw)?.value ?? "auto";
}

export type PerformanceSource = "init" | "user" | "connection";

export interface PerformanceState {
  readonly mode: PerformanceMode;
  /** The level the knobs follow: the mode itself, or what Auto resolved to. */
  readonly level: PerformanceLevel;
  readonly profile: PerformanceProfile;
  /** What triggered the current state: initial load, an explicit Settings choice, or a link change in Auto. */
  readonly source: PerformanceSource;
}

function readConnection(): ConnectionHint | null {
  const connection: unknown = typeof navigator === "undefined" ? null : Reflect.get(navigator, "connection");
  if (typeof connection !== "object" || connection === null) return null;
  const read = (key: string): unknown => Reflect.get(connection, key);
  const saveData = read("saveData");
  const effectiveType = read("effectiveType");
  const type = read("type");
  return {
    saveData: typeof saveData === "boolean" ? saveData : undefined,
    effectiveType: typeof effectiveType === "string" ? effectiveType : undefined,
    type: typeof type === "string" ? type : undefined,
  };
}

function readStoredMode(): PerformanceMode {
  try { return parsePerformanceMode(localStorage.getItem(PERFORMANCE_KEY)); } catch { return "auto"; }
}

function stateFor(mode: PerformanceMode, source: PerformanceSource): PerformanceState {
  const level = mode === "auto" ? resolveLevel(readConnection()) : mode;
  return { mode, level, profile: PROFILES[level], source };
}

let current: PerformanceState | null = null;
let watching = false;
const listeners = new Set<() => void>();

function refresh(mode: PerformanceMode, source: PerformanceSource): void {
  const next = stateFor(mode, source);
  // The same snapshot object while nothing changed: useSyncExternalStore compares by identity.
  if (current && current.mode === next.mode && current.level === next.level) return;
  current = next;
  for (const listener of listeners) listener();
}

/** The current performance state. Safe outside React (the controller, the cache, the pollers). */
export function getPerformance(): PerformanceState {
  if (!current) current = stateFor(readStoredMode(), "init");
  return current;
}

export function setPerformanceMode(mode: PerformanceMode): void {
  try {
    // Auto is the default; storing nothing lets a better default reach every device that never chose.
    if (mode === "auto") localStorage.removeItem(PERFORMANCE_KEY);
    else localStorage.setItem(PERFORMANCE_KEY, mode);
  } catch { /* private mode: the choice lasts until reload */ }
  refresh(mode, "user");
}

function subscribe(listener: () => void): () => void {
  getPerformance();
  listeners.add(listener);
  // Auto follows the link: listen for it changing only while somebody is listening to us.
  if (!watching) {
    const connection: unknown = typeof navigator === "undefined" ? null : Reflect.get(navigator, "connection");
    if (typeof connection === "object" && connection !== null && "addEventListener" in connection && typeof connection.addEventListener === "function") {
      connection.addEventListener("change", () => refresh(getPerformance().mode, "connection"));
      watching = true;
    }
  }
  return () => { listeners.delete(listener); };
}

/** Outside React: call `listener` whenever the mode or the resolved level changes. Returns the unsubscribe. */
export const subscribePerformance = subscribe;

export function usePerformance(): PerformanceState {
  return useSyncExternalStore(subscribe, getPerformance, getPerformance);
}

/** For tests: forget the cached state so the next read goes back to storage and the connection. */
export function resetPerformanceForTests(): void {
  current = null;
}
