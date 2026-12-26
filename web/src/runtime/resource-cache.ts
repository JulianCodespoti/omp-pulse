/**
 * Credential-namespaced Stale-While-Revalidate (SWR) resource cache with:
 * - Synchronous L1 RAM LRU for frame-0 paint via `useSyncExternalStore`
 * - Durable L2 IndexedDB persistence for cold-launch instant hydration
 * - ETag (`If-None-Match` -> `304 Not Modified`) conditional revalidation
 * - Per-key single-flight request deduplication
 * - Per-key mutation epochs for race-free optimistic UI updates & rollbacks
 * - WebSocket `invalidate` scope handling + `/api/bootstrap` single-RTT hydration
 */

import { useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { ScreenActivityContext } from "../app/nav/screen-activity";
import { getPerformance } from "../platform/performance";
import type { ModelInfo } from "./api-types";
import { offlineQueueNamespaceForCredential } from "./offline-queue";
import type { OmpAgent, OmpPlugin, OmpRole, OmpSetting, OmpSkill } from "./omp-admin";
import { rememberContextWindows } from "./omp-store";
import { DaemonApi, type ProviderInfo } from "./rpc-client";

const DB_NAME = "omp-pulse-resources";
const STORE_NAME = "entries";
const DB_VERSION = 1;
const MAX_RAM_ENTRIES = 128;
const MAX_PERSIST_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Canonical resource keys shared across bootstrap, pages, prefetches and WS invalidations. */
export const resourceKeys = {
  version: () => "version",
  device: () => "device",
  devices: () => "devices",
  providers: () => "providers",
  recentModels: () => "models:recent",
  models: (cwd?: string) => (cwd ? `models:cwd:${cwd}` : "models:global"),
  /** The last unfiltered `get_model_picker` answer, whichever chat asked. */
  modelPicker: () => "models:picker",
  ompConfig: (cwd?: string) => (cwd ? `omp:config:cwd:${cwd}` : "omp:config:global"),
  ompAgents: (cwd?: string) => (cwd ? `omp:agents:cwd:${cwd}` : "omp:agents:global"),
  ompSkills: (cwd?: string) => (cwd ? `omp:skills:cwd:${cwd}` : "omp:skills:global"),
  ompPlugins: (cwd?: string) => (cwd ? `omp:plugins:cwd:${cwd}` : "omp:plugins:global"),
  ompSkillDetail: (name: string, cwd?: string) =>
    cwd ? `omp:skills:detail:${name}:cwd:${cwd}` : `omp:skills:detail:${name}:global`,
  files: (sessionPath: string, rel: string) => `files:${sessionPath}:${rel}`,
  changes: (sessionPath: string, summary = false) =>
    summary ? `changes:summary:${sessionPath}` : `changes:full:${sessionPath}`,
  directorMemory: () => "director:memory",
  directorDrafts: () => "director:drafts",
  directorComputers: () => "director:computers",
  directorJobs: () => "director:jobs",
  directorLibrary: (id?: number) => id === undefined ? "director:library" : `director:library:${id}`,
} as const;

export interface ResourceDevice {
  id: string;
  name: string;
  role: "admin" | "control" | "read";
  createdAt?: number;
  lastSeenAt?: number;
  revokedAt?: number | null;
}

export interface BootstrapPayload {
  /** Which computers' chats Director looks after, or where it lives (app/director/computers.ts). */
  computers?: unknown;
  ok: true;
  releaseId: string;
  protocolVersion: number;
  minClientProtocolVersion: number;
  device: ResourceDevice;
  recentModels?: string[];
  models?: ModelInfo[];
  ompConfig?: OmpSetting[];
  ompAgents?: { agents: OmpAgent[]; roles: OmpRole[] };
  ompSkills?: OmpSkill[];
  ompPlugins?: OmpPlugin[];
  providers?: ProviderInfo[];
  devices?: ResourceDevice[];
}

export interface CacheEntry<T = unknown> {
  readonly data: T;
  readonly etag?: string;
  readonly updatedAt: number;
  readonly stale: boolean;
  readonly epoch: number;
}

export type FetchOutcome<T> =
  | { status: "not-modified"; etag?: string }
  | { status: "ok"; data: T; etag?: string };

export type ResourceFetcher<T> = (
  signal: AbortSignal,
  etag: string | undefined,
) => Promise<FetchOutcome<T>>;

interface StoredEntry {
  key: string;
  namespace: string;
  resourceKey: string;
  data: unknown;
  etag?: string;
  updatedAt: number;
}

interface KeySlot {
  entry?: CacheEntry;
  error?: unknown;
  epoch: number;
  /** `readClock` when the read behind `entry` started, or the last mutation. */
  readAt: number;
  inflight?: Promise<void>;
  listeners: Set<() => void>;
  revalidators: Set<() => void>;
}

const slots = new Map<string, KeySlot>();
const hydratedNamespaces = new Set<string>();
const hydratingNamespaces = new Map<string, Promise<void>>();
let dbPromise: Promise<IDBDatabase | null> | null = null;
/** Orders reads by when they started: a slow old one must not replace a newer answer. */
let readClock = 0;
/** `readClock` when a namespace (or, under "", every one) was last cleared. */
const clearedAt = new Map<string, number>();

function readIsCleared(namespace: string, startedAt: number): boolean {
  return startedAt <= Math.max(clearedAt.get(namespace) ?? 0, clearedAt.get("") ?? 0);
}
let bootstrapEtagByNamespace = new Map<string, string>();
let bootstrapInflight = new Map<string, Promise<void>>();

export function resourceNamespaceForToken(token: string | null | undefined): string {
  if (!token) return "anonymous";
  return token.startsWith("cred-") ? token : offlineQueueNamespaceForCredential(token);
}

function fullKey(namespace: string, resourceKey: string): string {
  return `${namespace}\u0000${resourceKey}`;
}

function getSlot(namespace: string, resourceKey: string): KeySlot {
  const fk = fullKey(namespace, resourceKey);
  let slot = slots.get(fk);
  if (!slot) {
    slot = { epoch: 0, readAt: 0, listeners: new Set(), revalidators: new Set() };
    slots.set(fk, slot);
    evictOverflow();
  }
  return slot;
}

function evictOverflow(): void {
  if (slots.size <= MAX_RAM_ENTRIES) return;
  for (const [key, slot] of slots) {
    if (slots.size <= MAX_RAM_ENTRIES) break;
    if (slot.listeners.size === 0 && !slot.inflight) {
      slots.delete(key);
    }
  }
}

function notify(slot: KeySlot): void {
  for (const listener of slot.listeners) {
    listener();
  }
}

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      if (typeof indexedDB === "undefined") {
        resolve(null);
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "key" });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => db.close();
        resolve(db);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

async function persistEntry(
  namespace: string,
  resourceKey: string,
  entry: CacheEntry,
): Promise<void> {
  const db = await openDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const record: StoredEntry = {
        key: fullKey(namespace, resourceKey),
        namespace,
        resourceKey,
        data: entry.data,
        etag: entry.etag,
        updatedAt: entry.updatedAt,
      };
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    // Disposable cache: storage errors never block live UI.
  }
}

/** Hydrate L1 RAM from IndexedDB for `token`'s credential namespace. Safe to call repeatedly. */
export function hydrateResourceCacheFromDisk(token: string | null | undefined): Promise<void> {
  const namespace = resourceNamespaceForToken(token);
  if (namespace === "anonymous" || hydratedNamespaces.has(namespace)) {
    return Promise.resolve();
  }
  const existing = hydratingNamespaces.get(namespace);
  if (existing) return existing;
  const startedAt = ++readClock;

  const job = (async () => {
    const db = await openDb();
    if (!db) {
      hydratedNamespaces.add(namespace);
      return;
    }
    try {
      const now = Date.now();
      const loaded = await new Promise<StoredEntry[]>((resolve) => {
        const results: StoredEntry[] = [];
        const tx = db.transaction(STORE_NAME, "readonly");
        const cursorReq = tx.objectStore(STORE_NAME).openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor) {
            resolve(results);
            return;
          }
          const rec = cursor.value as StoredEntry | undefined;
          if (rec && rec.namespace === namespace && now - rec.updatedAt <= MAX_PERSIST_TTL_MS) {
            results.push(rec);
          }
          cursor.continue();
        };
        cursorReq.onerror = () => resolve(results);
      });
      if (readIsCleared(namespace, startedAt)) return;
      for (const rec of loaded) {
        const slot = getSlot(namespace, rec.resourceKey);
        // Never overwrite fresher live RAM data or an optimistic mutation.
        if (slot.entry || slot.epoch > 0) continue;
        slot.entry = {
          data: rec.data,
          etag: rec.etag,
          updatedAt: rec.updatedAt,
          stale: true,
          epoch: slot.epoch,
        };
        if (rec.resourceKey === resourceKeys.models() && Array.isArray(rec.data)) {
          rememberContextWindows(rec.data as ModelInfo[]);
        }
        notify(slot);
      }
      hydratedNamespaces.add(namespace);
    } catch {
      hydratedNamespaces.add(namespace);
    } finally {
      hydratingNamespaces.delete(namespace);
    }
  })();

  hydratingNamespaces.set(namespace, job);
  return job;
}

/** Synchronously read L1 RAM cache for a resource key. Returns undefined on cold miss. */
export function peekResource<T>(token: string | null | undefined, resourceKey: string): CacheEntry<T> | undefined {
  const namespace = resourceNamespaceForToken(token);
  return slots.get(fullKey(namespace, resourceKey))?.entry as CacheEntry<T> | undefined;
}

/** Write a fresh value into L1 (and optionally L2 IndexedDB) and notify subscribers. */
export function seedResource<T>(
  token: string | null | undefined,
  resourceKey: string,
  data: T,
  options: { etag?: string; persist?: boolean; stale?: boolean; startedAt?: number } = {},
): void {
  const namespace = resourceNamespaceForToken(token);
  const startedAt = options.startedAt ?? ++readClock;
  if (readIsCleared(namespace, startedAt)) return;
  const slot = getSlot(namespace, resourceKey);
  if (startedAt < slot.readAt) return;
  slot.readAt = startedAt;
  const entry: CacheEntry<T> = {
    data,
    etag: options.etag,
    updatedAt: Date.now(),
    stale: options.stale ?? false,
    epoch: slot.epoch,
  };
  slot.entry = entry;
  slot.error = undefined;
  notify(slot);
  if (options.persist) {
    void persistEntry(namespace, resourceKey, entry);
  }
}

/**
 * Single-flight conditional revalidation. Coalesces concurrent callers on the
 * same key, honours ETag `304 Not Modified`, and never overwrites a newer read
 * or optimistic mutation (`slot.readAt`).
 */
export function revalidateResource<T>(
  token: string | null | undefined,
  resourceKey: string,
  fetcher: ResourceFetcher<T>,
  options: { persist?: boolean; force?: boolean } = {},
): Promise<T | undefined> {
  const namespace = resourceNamespaceForToken(token);
  const slot = getSlot(namespace, resourceKey);
  if (slot.inflight && !options.force) {
    return slot.inflight.then(() => slot.entry?.data as T | undefined);
  }

  const startedAt = ++readClock;
  const superseded = () => startedAt < slot.readAt || readIsCleared(namespace, startedAt);
  const etag = options.force ? undefined : slot.entry?.etag;
  const controller = new AbortController();

  const run = (async () => {
    try {
      const outcome = await fetcher(controller.signal, etag);
      if (superseded()) return;
      slot.readAt = startedAt;
      if (outcome.status === "not-modified") {
        if (slot.entry) {
          slot.entry = {
            ...slot.entry,
            etag: outcome.etag ?? slot.entry.etag,
            updatedAt: Date.now(),
            stale: false,
          };
          slot.error = undefined;
          // No data change -> skip unnecessary subscriber re-renders.
        }
        return;
      }
      const next: CacheEntry<T> = {
        data: outcome.data,
        etag: outcome.etag,
        updatedAt: Date.now(),
        stale: false,
        epoch: slot.epoch,
      };
      slot.entry = next;
      slot.error = undefined;
      notify(slot);
      if (options.persist) {
        void persistEntry(namespace, resourceKey, next);
      }
    } catch (cause) {
      if (superseded()) return;
      slot.error = cause;
      notify(slot);
      throw cause;
    }
  })();

  const tracked = run.then(
    () => undefined,
    () => undefined,
  );
  slot.inflight = tracked;
  void tracked.finally(() => {
    if (slot.inflight === tracked) slot.inflight = undefined;
  });

  return run.then(() => slot.entry?.data as T | undefined);
}

/**
 * Optimistically apply `updater` synchronously to L1 RAM, execute `write`, and
 * roll back cleanly to the pre-mutation value if `write` fails (unless a newer
 * mutation has already superseded this one).
 */
export async function mutateResourceOptimistic<T, R = void>(
  token: string | null | undefined,
  resourceKey: string,
  updater: (current: T) => T,
  write: () => Promise<R>,
  options: { persist?: boolean; onSuccess?: (current: T, result: R) => T } = {},
): Promise<R> {
  const namespace = resourceNamespaceForToken(token);
  const slot = getSlot(namespace, resourceKey);
  const previous = slot.entry as CacheEntry<T> | undefined;
  const mutationEpoch = ++slot.epoch;
  slot.readAt = ++readClock;
  let optimistic: CacheEntry<T> | undefined;

  if (previous) {
    optimistic = {
      data: updater(previous.data),
      etag: undefined,
      updatedAt: Date.now(),
      stale: false,
      epoch: mutationEpoch,
    };
    slot.entry = optimistic;
    slot.error = undefined;
    notify(slot);
  }

  try {
    const result = await write();
    if (slot.epoch === mutationEpoch && slot.entry) {
      const committedData = options.onSuccess
        ? options.onSuccess(slot.entry.data as T, result)
        : (slot.entry.data as T);
      const committed: CacheEntry<T> = {
        data: committedData,
        etag: undefined,
        updatedAt: Date.now(),
        stale: false,
        epoch: mutationEpoch,
      };
      // A read started before the write finished may predate it.
      slot.readAt = ++readClock;
      slot.entry = committed;
      notify(slot);
      if (options.persist) {
        void persistEntry(namespace, resourceKey, committed);
      }
    }
    return result;
  } catch (cause) {
    // A read that landed meanwhile is the server's own word: keep it.
    if (slot.epoch === mutationEpoch && slot.entry === optimistic) {
      slot.entry = previous;
      notify(slot);
    }
    throw cause;
  }
}

function keyMatchesScope(resourceKey: string, scope: string): boolean {
  if (scope === "models") return resourceKey.startsWith("models:");
  if (scope === "providers") return resourceKey === "providers";
  if (scope === "devices") return resourceKey === "devices" || resourceKey === "device";
  if (scope === "changes") return resourceKey.startsWith("changes:");
  return resourceKey === scope || resourceKey.startsWith(`${scope}:`);
}

/**
 * Handle server-pushed `{ type: "invalidate", scopes: [...] }` frames arriving
 * over `/ws/sessions`. Marks matching entries stale and immediately revalidates
 * any mounted subscribers (and refreshes bootstrap in `max`/`balanced` modes).
 */
export function invalidateResourceScopes(
  token: string | null | undefined,
  scopes: readonly string[],
): void {
  if (!scopes.length) return;
  const namespace = resourceNamespaceForToken(token);
  const prefix = `${namespace}\u0000`;
  bootstrapEtagByNamespace.delete(namespace);

  for (const [fk, slot] of slots) {
    if (!fk.startsWith(prefix)) continue;
    const rk = fk.slice(prefix.length);
    if (!scopes.some((scope) => keyMatchesScope(rk, scope))) continue;
    if (slot.entry) {
      slot.entry = { ...slot.entry, etag: undefined, stale: true };
    }
    // A read already on its way may have been answered before the change. Joined
    // instead of repeated, it left a draft that had just been replaced on offer.
    slot.inflight = undefined;
    if (slot.listeners.size > 0) slot.revalidators.forEach((revalidate) => revalidate());
  }

  // In non-saver modes, quietly re-bootstrap core settings/models in background
  // so the next tap is already fresh even when Settings is currently closed.
  if (
    token &&
    getPerformance().level !== "saver" &&
    scopes.some((s) =>
      s === "models" ||
      s === "providers" ||
      s === "devices" ||
      s.startsWith("omp:"),
    )
  ) {
    void hydrateFromBootstrap(token, { force: true }).catch(() => undefined);
  }
}

/**
 * Single-RTT hydration via `GET /api/bootstrap`. Seeds L1 RAM + L2 IndexedDB
 * for version, device role, where Director lives, devices, models, recent models, omp config/agents/
 * skills/plugins, and providers without blocking on any cold server CLI.
 */
export function hydrateFromBootstrap(
  token: string | null | undefined,
  options: { force?: boolean } = {},
): Promise<void> {
  if (!token) return Promise.resolve();
  const namespace = resourceNamespaceForToken(token);
  const inflight = bootstrapInflight.get(namespace);
  if (inflight && !options.force) return inflight;

  const job = (async () => {
    await hydrateResourceCacheFromDisk(token);
    const api = new DaemonApi(token);
    const etag = options.force ? undefined : bootstrapEtagByNamespace.get(namespace);
    const startedAt = ++readClock;
    const outcome = await api.fetchConditionalJson<BootstrapPayload>("/api/bootstrap", {
      etag,
    });
    if (readIsCleared(namespace, startedAt)) return;
    if (outcome.etag) bootstrapEtagByNamespace.set(namespace, outcome.etag);
    if (outcome.status === "not-modified") return;

    const payload = outcome.data;
    if (typeof payload.releaseId === "string") {
      seedResource(token, resourceKeys.version(), { releaseId: payload.releaseId }, { persist: true, startedAt });
    }
    if (payload.device) {
      seedResource(token, resourceKeys.device(), payload.device, { persist: true, startedAt });
    }
    if (payload.computers) {
      seedResource(token, resourceKeys.directorComputers(), payload.computers, { persist: true, startedAt });
    }
    if (Array.isArray(payload.devices)) {
      seedResource(token, resourceKeys.devices(), payload.devices, { persist: true, startedAt });
    }
    if (Array.isArray(payload.recentModels)) {
      seedResource(token, resourceKeys.recentModels(), payload.recentModels, { persist: true, startedAt });
    }
    if (Array.isArray(payload.models)) {
      rememberContextWindows(payload.models);
      seedResource(token, resourceKeys.models(), payload.models, { persist: true, startedAt });
    }
    if (Array.isArray(payload.ompConfig)) {
      seedResource(
        token,
        resourceKeys.ompConfig(),
        { ok: true as const, settings: payload.ompConfig },
        { persist: true, startedAt },
      );
    }
    if (payload.ompAgents) {
      seedResource(
        token,
        resourceKeys.ompAgents(),
        { ok: true as const, agents: payload.ompAgents.agents, roles: payload.ompAgents.roles },
        { persist: true, startedAt },
      );
    }
    if (Array.isArray(payload.ompSkills)) {
      seedResource(
        token,
        resourceKeys.ompSkills(),
        { ok: true as const, skills: payload.ompSkills },
        { persist: true, startedAt },
      );
    }
    if (Array.isArray(payload.ompPlugins)) {
      seedResource(
        token,
        resourceKeys.ompPlugins(),
        { ok: true as const, plugins: payload.ompPlugins },
        { persist: true, startedAt },
      );
    }
    if (Array.isArray(payload.providers)) {
      seedResource(token, resourceKeys.providers(), payload.providers, { persist: true, startedAt });
    }
  })().finally(() => {
    if (bootstrapInflight.get(namespace) === job) {
      bootstrapInflight.delete(namespace);
    }
  });

  bootstrapInflight.set(namespace, job);
  return job;
}

/** Clear all cached resources for one credential namespace (on unpair / clearOfflineData). */
export async function clearResourceCache(namespaceOrToken?: string): Promise<void> {
  const namespace = namespaceOrToken ? resourceNamespaceForToken(namespaceOrToken) : null;
  // Reads already in flight must not bring back what is being cleared.
  clearedAt.set(namespace ?? "", readClock);
  if (namespace) {
    const prefix = `${namespace}\u0000`;
    for (const key of [...slots.keys()]) {
      if (key.startsWith(prefix)) slots.delete(key);
    }
    hydratedNamespaces.delete(namespace);
    bootstrapEtagByNamespace.delete(namespace);
    bootstrapInflight.delete(namespace);
  } else {
    slots.clear();
    bootstrapInflight.clear();
    hydratedNamespaces.clear();
    bootstrapEtagByNamespace.clear();
  }

  const db = await openDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      if (!namespace) {
        store.clear();
      } else {
        const req = store.openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          const rec = cursor.value as StoredEntry | undefined;
          if (rec && rec.namespace === namespace) cursor.delete();
          cursor.continue();
        };
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    // ignore
  }
}

/** Test-only reset for isolated unit tests. */
export function resetResourceCacheForTests(): void {
  slots.clear();
  hydratedNamespaces.clear();
  hydratingNamespaces.clear();
  bootstrapEtagByNamespace = new Map();
  bootstrapInflight = new Map();
}

export interface UseCachedResourceResult<T> {
  readonly data: T | undefined;
  readonly error: unknown;
  /** True only when there is NO cached data yet and the initial load is still running. */
  readonly loading: boolean;
  /** True when cached data is on screen while a silent background revalidation is in flight. */
  readonly refreshing: boolean;
  readonly reload: () => void;
}

const ORIGINAL_FETCH_JSON = DaemonApi.prototype.fetchJson;

/**
 * Call `api.fetchConditionalJson` for ETag `304 Not Modified` support, while
 * transparently falling back to `api.fetchJson` when a unit test stubs `fetchJson`
 * or provides a minimal mock `DaemonApi`.
 */
export async function conditionalFetchJson<T>(
  api: Pick<DaemonApi, "fetchJson"> & Partial<Pick<DaemonApi, "fetchConditionalJson">>,
  path: string,
  options: { etag?: string; signal?: AbortSignal | null; readTimeoutMs?: number } = {},
): Promise<FetchOutcome<T>> {
  if (
    typeof api.fetchConditionalJson === "function" &&
    api.fetchJson === ORIGINAL_FETCH_JSON &&
    DaemonApi.prototype.fetchJson === ORIGINAL_FETCH_JSON
  ) {
    return api.fetchConditionalJson<T>(path, options);
  }
  const data = await api.fetchJson<T>(
    path,
    options.signal ? { signal: options.signal } : {},
    options.readTimeoutMs,
  );
  return { status: "ok", data };
}

/**
 * Subscribe synchronously to an SWR resource key.
 * - Frame-0 paint whenever L1 cache holds data (never flashes a skeleton).
 * - Silently revalidates in the background (with ETag 304) when mounted, stale,
 *   or invalidated via WS.
 * - Respects `ScreenActivityContext` so hidden stack entries never fetch.
 */
export function useCachedResource<T>(
  token: string | null | undefined,
  resourceKey: string | null,
  fetcher: ResourceFetcher<T>,
  options: {
    enabled?: boolean;
    persist?: boolean;
    staleMs?: number;
  } = {},
): UseCachedResourceResult<T> {
  const active = useContext(ScreenActivityContext);
  const enabled = (options.enabled ?? true) && active && resourceKey !== null;
  const persist = options.persist ?? false;
  const staleMs = options.staleMs ?? 0;
  const namespace = resourceNamespaceForToken(token);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  const [refreshing, setRefreshing] = useState(false);

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!resourceKey) return () => {};
      const slot = getSlot(namespace, resourceKey);
      slot.listeners.add(onStoreChange);
      return () => {
        slot.listeners.delete(onStoreChange);
      };
    },
    [namespace, resourceKey],
  );

  const getSnapshot = useCallback(() => {
    if (!resourceKey) return undefined;
    return slots.get(fullKey(namespace, resourceKey))?.entry as CacheEntry<T> | undefined;
  }, [namespace, resourceKey]);

  const getErrorSnapshot = useCallback(() => {
    if (!resourceKey) return undefined;
    return slots.get(fullKey(namespace, resourceKey))?.error;
  }, [namespace, resourceKey]);

  const entry = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const error = useSyncExternalStore(subscribe, getErrorSnapshot, getErrorSnapshot);

  const runFetch = useCallback(
    (force: boolean) => {
      if (!resourceKey) return;
      setRefreshing(true);
      void revalidateResource<T>(
        token,
        resourceKey,
        (signal, etag) => fetcherRef.current(signal, etag),
        { persist, force },
      )
        .catch(() => undefined)
        .finally(() => setRefreshing(false));
    },
    [token, resourceKey, persist],
  );

  useEffect(() => {
    if (!enabled || !resourceKey) return;
    const slot = getSlot(namespace, resourceKey);
    const revalidate = () => runFetch(false);
    slot.revalidators.add(revalidate);
    const current = slot.entry;
    const needsFetch =
      !current ||
      current.stale ||
      staleMs === 0 ||
      Date.now() - current.updatedAt >= staleMs;
    if (needsFetch) {
      runFetch(false);
    }
    return () => { slot.revalidators.delete(revalidate); };
  }, [enabled, namespace, resourceKey, staleMs, runFetch]);

  const reload = useCallback(() => {
    runFetch(true);
  }, [runFetch]);

  const hasData = entry !== undefined;
  return {
    data: entry?.data,
    error: hasData ? undefined : error,
    loading: enabled && !hasData && error === undefined,
    refreshing: hasData && refreshing,
    reload,
  };
}

/**
 * Delay showing a cold-miss loading skeleton so fast local/LAN reads (<150ms)
 * paint directly without flashing a skeleton frame.
 */
export function useDelayedLoading(loading: boolean, delayMs = 150): boolean {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!loading) {
      setVisible(false);
      return;
    }
    const timer = window.setTimeout(() => setVisible(true), delayMs);
    return () => window.clearTimeout(timer);
  }, [loading, delayMs]);
  return loading && visible;
}
