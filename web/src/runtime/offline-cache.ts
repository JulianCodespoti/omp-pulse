import { getPerformance } from "../platform/performance";
import { withoutLocalSendOwner } from "../domain/local-send-provenance";
import type { UiContextBoundary, UiMessage, UiPart, UiToolResult } from "../domain/messages";
import { withoutRawAssistantText } from "../domain/message-provenance";
import { isJsonObject } from "../domain/protocol";
import type { OmpProjectSummary, OmpSessionSummary } from "../domain/protocol";
import type { TimelineMarkerInput } from "../domain/timeline";
import { offlineQueueNamespaceForCredential } from "./offline-queue";
import { safeReply } from "../domain/reply-offer";
import { replyReceipt, runFrom, type TranscriptLine, type TranscriptPage, type TranscriptRecord } from "./transcript-record";

const DB_NAME = "omp-pulse-offline";
const STORE_NAME = "history";
const SESSION_STORE_NAME = "sessions";
const DB_VERSION = 3;
/** Rows a saved tail holds at least, when the chat has them: a few screens to paint at once on reopening. */
const MAX_TAIL = 50;
/** A tail starts where a page did, so it can hold more; past this many rows it starts at the next page. */
const MAX_TAIL_ROWS = 200;
/** Tails kept in memory for a synchronous paint on reopening; what is kept on disk follows Settings → Performance. */
const MAX_SESSIONS = 8;
const MAX_SESSION_LIST_ROWS = 200;
const MAX_SESSION_LIST_BYTES = 512 * 1024;
export const TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_CACHED_TOOL_TEXT = 16 * 1024;
const SESSION_LIST_REWRITE_MS = 60 * 1000;
// Not 1500: cold-link-boot-routing finds the controller's 1500 ms history
// fallback timer by its delay.
const TAIL_WRITE_INTERVAL_MS = 2000;

/**
 * Where a tail's messages sit in the session file. With it the page read on
 * reopening joins the painted rows; without it the page could only replace
 * them, and the chat reloaded under a reader who had already started.
 */
export interface TailPlace {
  from: number | null;
  to: number;
  /** Every line of the run in file order; `draws` is the index of its message. */
  lines: readonly (Omit<TranscriptLine, "row"> & { draws?: number })[];
  /** The lines between the messages (a model change, a compaction): nothing on this stretch is read again. */
  markers?: readonly TimelineMarkerInput[];
}
export interface CachedTail {
  /** A page kept for an interrupted read may end well before the newest answer. Never written to disk. */
  more?: boolean;
  messages: UiMessage[];
  savedAt: number;
  stale: boolean;
  /** Native-clock context reset; omitted on older cache records, null when cleared. */
  contextBoundary?: UiContextBoundary | null;
  /** Omitted on records saved before tails kept one. */
  place?: TailPlace;
}
interface StoredRecord {
  key: string;
  namespace: string;
  sessionPath: string;
  messages: UiMessage[];
  contextBoundary?: UiContextBoundary | null;
  place?: TailPlace;
  savedAt: number;
  bytes: number;
  revision?: string;
}
// Everything retention and eviction decide on. Pruning reads this much and
// leaves the retained message bodies in place instead of rewriting them.
interface RecordMeta {
  lastId?: string;
  revision?: string;
  key: string;
  namespace: string;
  savedAt: number;
  bytes: number;
}
// The history store's own index of every tail's RecordMeta, kept in key order
// and rewritten by each save inside the same transaction, so it cannot drift
// from the rows across views or reloads. Every other path that deletes rows
// drops it instead; the next save rebuilds it with one full scan. The key sorts
// after every `${namespace}:${path}` record key and is never a recordKey().
const META_KEY = "\uffffmeta";
interface StoredMetaIndex {
  key: typeof META_KEY;
  records: RecordMeta[];
}

// No ETag on purpose. The snapshot keeps at most MAX_SESSION_LIST_ROWS rows,
// so pairing it with the full listing's ETag let a reload revalidate to a 304
// and keep the truncated (or an empty, boot-time) list on screen for as long
// as the listing did not change. The snapshot is paint-only: the first
// network fetch after a cold start is always a full 200.
export interface CachedSessionList {
  deviceCanSend?: boolean;
  sessions: OmpSessionSummary[];
  projects?: OmpProjectSummary[];
  savedAt: number;
}
interface StoredSessionList extends CachedSessionList {
  key: string;
  namespace: string;
  bytes: number;
}
let cacheNamespace = "anonymous";
let dbPromise: Promise<IDBDatabase | null> | null = null;
export function setOfflineCacheNamespace(credentialOrNamespace: string): void {
  cacheNamespace =
    !credentialOrNamespace || credentialOrNamespace === "anonymous"
      ? "anonymous"
      : credentialOrNamespace.startsWith("cred-")
        ? credentialOrNamespace
        : offlineQueueNamespaceForCredential(credentialOrNamespace);
}
export function offlineCacheNamespaceForCredential(credential: string): string {
  return offlineQueueNamespaceForCredential(credential);
}
function scopeOf(namespace?: string): string {
  return namespace || cacheNamespace;
}
function recordKey(sessionPath: string, namespace = cacheNamespace): string {
  return `${namespace}:${sessionPath}`;
}
function sessionListKey(namespace = cacheNamespace): string {
  return `${namespace}:sessions`;
}

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      if (typeof indexedDB === "undefined") {
        resolve(null);
        return;
      }
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (
          db.objectStoreNames.contains(STORE_NAME) &&
          request.transaction?.objectStore(STORE_NAME).keyPath !== "key"
        ) {
          // Old caches were keyed only by sessionPath and had no credential
          // provenance. Rebuild this disposable cache; never assign it to a device.
          db.deleteObjectStore(STORE_NAME);
        }
        if (!db.objectStoreNames.contains(STORE_NAME))
          db.createObjectStore(STORE_NAME, { keyPath: "key" });
        if (!db.objectStoreNames.contains(SESSION_STORE_NAME))
          db.createObjectStore(SESSION_STORE_NAME, { keyPath: "key" });
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => db.close();
        resolve(db);
      };
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}
const STORAGE_UNAVAILABLE = "Offline history storage is unavailable";
const WRITE_FAILED = "offline cache write failed";
const WRITE_ABORTED = "offline cache write aborted";
async function getRecord(key: string): Promise<StoredRecord | null> {
  const db = await openDb();
  if (!db) throw new Error(STORAGE_UNAVAILABLE);
  return new Promise((resolve, reject) => {
    try {
      const request = db
        .transaction(STORE_NAME, "readonly")
        .objectStore(STORE_NAME)
        .get(key);
      request.onsuccess = () =>
        resolve((request.result as StoredRecord | undefined) ?? null);
      request.onerror = () => reject(new Error(STORAGE_UNAVAILABLE));
    } catch {
      reject(new Error(STORAGE_UNAVAILABLE));
    }
  });
}
async function deleteRecord(key: string): Promise<void> {
  const db = await openDb();
  if (!db) throw new Error(STORAGE_UNAVAILABLE);
  await new Promise<void>((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      store.delete(key);
      store.delete(META_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(new Error(WRITE_FAILED));
      tx.onabort = () => reject(new Error(WRITE_ABORTED));
    } catch {
      reject(new Error(WRITE_FAILED));
    }
  });
}
// Drop a record only while it is still the exact one that went stale. A save
// that replaced it inside this transaction (or since the read) keeps its row:
// an expired read must never erase a fresh tail.
async function deleteExpiredRecord(key: string, savedAt: number): Promise<void> {
  const db = await openDb();
  if (!db) throw new Error(STORAGE_UNAVAILABLE);
  await new Promise<void>((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const request = store.get(key);
      request.onsuccess = () => {
        const current = request.result as StoredRecord | undefined;
        if (current && current.savedAt === savedAt) {
          store.delete(key);
          store.delete(META_KEY);
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(new Error(WRITE_FAILED));
      tx.onabort = () => reject(new Error(WRITE_ABORTED));
    } catch {
      reject(new Error(WRITE_FAILED));
    }
  });
}
async function deleteNamespaceRecords(namespace: string): Promise<void> {
  const db = await openDb();
  if (!db) throw new Error(STORAGE_UNAVAILABLE);
  await new Promise<void>((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      store.delete(META_KEY);
      const request = store.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const record = cursor.value as StoredRecord | undefined;
        if (record && record.namespace === namespace) cursor.delete();
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(new Error(WRITE_FAILED));
      tx.onabort = () => reject(new Error(WRITE_ABORTED));
    } catch {
      reject(new Error(WRITE_FAILED));
    }
  });
}
async function getSessionListRecord(
  namespace: string,
): Promise<StoredSessionList | null> {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve, reject) => {
    try {
      const request = db
        .transaction(SESSION_STORE_NAME, "readonly")
        .objectStore(SESSION_STORE_NAME)
        .get(sessionListKey(namespace));
      request.onsuccess = () =>
        resolve((request.result as StoredSessionList | undefined) ?? null);
      request.onerror = () =>
        reject(new Error("Offline session storage is unavailable"));
    } catch {
      reject(new Error("Offline session storage is unavailable"));
    }
  });
}
async function putSessionListRecord(record: StoredSessionList): Promise<void> {
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve, reject) => {
    try {
      const tx = db.transaction(SESSION_STORE_NAME, "readwrite");
      tx.objectStore(SESSION_STORE_NAME).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(new Error("offline session cache write failed"));
      tx.onabort = () => reject(new Error("offline session cache write aborted"));
    } catch {
      reject(new Error("offline session cache write failed"));
    }
  });
}
/** The newest part of the record, or null while its window stops short of the newest rows or has no place in the file. */
export function tailOf(held: TranscriptRecord, replyId: string | null = replyReceipt(held)?.id ?? null): { messages: UiMessage[]; place: TailPlace } | null {
  if (held.below > 0 || held.behind || held.to === 0 || held.saved.length === 0) return null;
  let start = 0, rows = 0;
  for (let i = held.lines.length - 1; i >= 0 && rows <= MAX_TAIL_ROWS; i--) {
    const { at, row, id } = held.lines[i]!;
    if (row && !held.abandoned.has(id ?? "")) rows++;
    if (at === undefined && i > 0) continue;
    start = i;
    if (rows >= MAX_TAIL) break;
  }
  return copyOf(held, start, held.lines.length, replyId);
}

/** Cut only at known page boundaries: a gesture in either direction must still have a cursor. */
function copyOf(held: TranscriptRecord, start: number, end: number, replyId: string | null = null) {
  const to = end === held.lines.length ? held.to : held.lines[end]!.at!;
  const messages: UiMessage[] = [];
  // Keep only the current suggestion, within this pairing's existing cache.
  const lines = runFrom(end === held.lines.length ? held.lines : held.lines.slice(0, end), start).map(({ row, replyChoices, ...line }) => ({
    ...line,
    ...(replyChoices && line.id === replyId ? { replyChoices } : {}),
    ...(row ? { draws: messages.push(row) - 1 } : {}),
  }));
  return { messages, place: { from: start === 0 ? held.from : held.lines[start]!.at!, to, lines } };
}

/**
 * A tail as the page of the session file it was saved from. One that does not
 * know its place ends at 0, and is shown until a page of the file replaces it:
 * without that, a chat saved by an earlier release opened empty and without a
 * word, as a new one, for as long as the computer was away.
 */
export function pageOfTail({ messages, place, more }: CachedTail): TranscriptPage {
  if (!place) return { from: 0, to: 0, lines: messages.flatMap((row) => row.sourceEntryId ? { id: row.sourceEntryId, type: "message", row } : []) };
  return {
    from: place.from, to: place.to, ...(more ? { more } : {}),
    lines: place.lines.map(({ draws, replyChoices, ...line }) => ({
      ...line,
      ...(Array.isArray(replyChoices) && replyChoices.length <= 4 && replyChoices.every(safeReply) ? { replyChoices } : {}),
      row: draws === undefined ? null : messages[draws] ?? null,
    })),
  };
}

function reviveDates(messages: UiMessage[]): UiMessage[] {
  return messages.map((source) => {
    const { eagerMarkdown: _eagerMarkdown, localAttachmentCount: _localAttachmentCount, ...message } = withoutLocalSendOwner(withoutRawAssistantText(source));
    if (message.createdAt && typeof message.createdAt === "string") {
      const date = new Date(message.createdAt as unknown as string);
      if (!Number.isNaN(date.getTime())) return { ...message, createdAt: date };
    }
    if (message.completedAt && typeof message.completedAt === "string") {
      const date = new Date(message.completedAt as unknown as string);
      if (!Number.isNaN(date.getTime()))
        return { ...message, completedAt: date };
    }
    return message;
  });
}
// The cache is a cold-open preview the authoritative history page replaces,
// yet every save cloned full tool outputs and data: images into IndexedDB and
// loadTail cloned them back into the WebView heap. Keep what the preview
// shows: the output's tail (live output is tail-capped the same way), the
// head of oversized argument strings, and only blob: image references.
function capToolArgs(args: unknown): unknown {
  if (typeof args === "string")
    return args.length > MAX_CACHED_TOOL_TEXT ? args.slice(0, MAX_CACHED_TOOL_TEXT) : args;
  if (!isJsonObject(args)) return args;
  let capped: Record<string, unknown> | null = null;
  for (const [name, value] of Object.entries(args)) {
    if (typeof value !== "string" || value.length <= MAX_CACHED_TOOL_TEXT) continue;
    capped ??= { ...args };
    capped[name] = value.slice(0, MAX_CACHED_TOOL_TEXT);
  }
  return capped ?? args;
}
function sanitizePart(part: UiPart): UiPart {
  if (part.kind === "image") {
    if (part.src && part.src.startsWith("blob:")) return part;
    return { ...part, src: null };
  }
  if (part.kind !== "tool") return part;
  const args = capToolArgs(part.args);
  const outputCapped = part.output !== undefined && part.output.length > MAX_CACHED_TOOL_TEXT;
  const images = part.images?.map((image) => image.src && !image.src.startsWith("blob:") ? { ...image, src: null } : image);
  const imagesCapped = images?.some((image, index) => image !== part.images?.[index]) ?? false;
  if (args === part.args && !outputCapped && !imagesCapped) return part;
  const { images: _images, ...rest } = part;
  return {
    ...rest,
    args,
    ...(outputCapped ? { output: part.output?.slice(-MAX_CACHED_TOOL_TEXT) } : {}),
    ...(images && images.length > 0 ? { images } : {}),
  };
}
function sanitizeResult({ images, ...result }: UiToolResult): UiToolResult {
  return {
    ...result, output: result.output.slice(-MAX_CACHED_TOOL_TEXT),
    ...(images ? { images: images.map((image) => image.src && !image.src.startsWith("blob:") ? { ...image, src: null } : image) } : {}),
  };
}
function sanitizeMessages(messages: readonly UiMessage[]): UiMessage[] {
  return messages.map((source) => {
    const { eagerMarkdown: _eagerMarkdown, localAttachmentCount: _localAttachmentCount, ...message } = withoutLocalSendOwner(withoutRawAssistantText(source));
    return { ...message, parts: message.parts.map(sanitizePart) };
  });
}
function byteSize(record: Omit<StoredRecord, "bytes">): number {
  try {
    return JSON.stringify(record).length * 2;
  } catch {
    return 0;
  }
}
function compact(
  records: readonly RecordMeta[],
  now: number,
  namespace: string,
): RecordMeta[] {
  // The budget is read at each save, so a change in Settings → Performance takes hold at the next one.
  const { cachedChats, cacheBytes } = getPerformance().profile;
  let kept = records
    .filter((record) => now - record.savedAt <= TTL_MS)
    .sort((a, b) => b.savedAt - a.savedAt);
  let retainedSessions = 0;
  kept = kept.filter(
    (record) =>
      record.namespace !== namespace || retainedSessions++ < cachedChats,
  );
  let total = kept.reduce((sum, record) => sum + record.bytes, 0);
  while (total > cacheBytes && kept.length > 0) {
    const removed = kept.pop();
    if (removed) total -= removed.bytes;
  }
  return kept;
}
function metaOf(record: StoredRecord): RecordMeta {
  return {
    lastId: record.messages?.at(-1)?.sourceEntryId,
    revision: record.revision,
    key: record.key,
    namespace: record.namespace,
    savedAt: record.savedAt,
    bytes: record.bytes,
  };
}
function readMetaIndex(value: unknown): RecordMeta[] | null {
  const records = (value as Partial<StoredMetaIndex> | undefined)?.records;
  if (!Array.isArray(records)) return null;
  return records.every(
    (record: RecordMeta | null) =>
      typeof record?.key === "string" && typeof record.namespace === "string",
  )
    ? records
    : null;
}
// A deletion invalidates the index, not every other chat. Reconstruct it on
// the first read too: in flight mode there might not be a next save.
function withIndex(store: IDBObjectStore, use: (known: RecordMeta[]) => void, fail: () => void): void {
  const request = store.get(META_KEY);
  request.onsuccess = () => {
    try {
      const known = readMetaIndex(request.result);
      if (known) return use(known);
      const scanned: RecordMeta[] = [];
      const scan = store.openCursor();
      scan.onsuccess = () => {
        try {
          const cursor = scan.result;
          if (!cursor) return use(scanned);
          const record = cursor.value as StoredRecord | undefined;
          if (record && record.key !== META_KEY) scanned.push(metaOf(record));
          cursor.continue();
        } catch {
          fail();
        }
      };
    } catch {
      fail();
    }
  };
}

// One transaction writes the new tail and prunes. Readwrite transactions over
// this store are serialized by IndexedDB, so two views saving different
// sessions cannot drop each other's rows, and a save never rewrites a retained
// record it did not change.
//
// Pruning reads only the META_KEY index. Walking the store with a value cursor
// structured-cloned every retained tail (up to the byte budget of message
// bodies) on every save just to read four fields. The full scan remains the
// fallback whenever the index is missing: a cache from before it existed, or
// one a delete path invalidated.
async function saveRecord(
  next: StoredRecord,
  now: number,
  namespace: string,
  copy?: BackgroundCopy,
): Promise<void> {
  const db = await openDb();
  if (!db) throw new Error(STORAGE_UNAVAILABLE);
  await new Promise<void>((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const fail = () => {
        // A failed structured clone must also roll back pruning. Otherwise a
        // failed save can delete valid history before the transaction commits.
        tx.abort();
        reject(new Error(WRITE_FAILED));
      };
      // `stored` is in the store's key order (the index is kept sorted).
      const prune = (stored: readonly RecordMeta[]) => {
        // A delayed prefetch must never replace a page the reader has
        // opened since, even when that save came from a different window.
        if (copy && (!copy.current() || tailWriters.has(next.key) ||
          stored.find(row => row.key === next.key)?.savedAt !== copy.previous)) return;
        // Newest first, then the store's own key order. Array#sort is stable, so
        // rows sharing a savedAt keep this retention order.
        const scanned = [metaOf(next), ...stored.filter((record) => record.key !== next.key)];
        const kept = compact(scanned, now, namespace);
        const retained = new Set(kept.map((record) => record.key));
        for (const record of scanned)
          if (!retained.has(record.key)) store.delete(record.key);
        // A tail larger than the whole budget is pruned by the same pass that
        // wrote it: an evicted record is never written back.
        if (retained.has(next.key)) store.put(next);
        const records = kept.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        const index: StoredMetaIndex = { key: META_KEY, records };
        store.put(index);
      };
      withIndex(store, prune, fail);
      tx.oncomplete = () => {
        resolve();
        for (const listener of listeners) listener(namespace, false);
      };
      tx.onerror = () => reject(new Error(WRITE_FAILED));
      tx.onabort = () => reject(new Error(WRITE_ABORTED));
    } catch {
      reject(new Error(WRITE_FAILED));
    }
  });
}
function sanitizeContextBoundary(value: unknown): UiContextBoundary | null | undefined {
  if (value === null) return null;
  if (!isJsonObject(value) || typeof value.entryId !== "string" || !value.entryId || value.entryId.length > 256
    || typeof value.at !== "number" || !Number.isFinite(value.at)) return undefined;
  const tokens = typeof value.tokens === "number" && Number.isSafeInteger(value.tokens) && value.tokens >= 0
    ? value.tokens : undefined;
  return { entryId: value.entryId, at: value.at, ...(tokens !== undefined ? { tokens } : {}) };
}

function sanitizePlace(value: unknown, messages: number): TailPlace | undefined {
  if (!isJsonObject(value) || !Array.isArray(value.lines) || !(value.from === null || Number.isSafeInteger(value.from)) || !Number.isSafeInteger(value.to)) return undefined;
  const lines = value.lines as TailPlace["lines"];
  if (!lines.every((line) => isJsonObject(line) && (line.draws === undefined || (Number.isSafeInteger(line.draws) && line.draws! < messages)))) return undefined;
  const markers = (Array.isArray(value.markers) ? value.markers : []).filter((marker): marker is TimelineMarkerInput =>
    isJsonObject(marker) && typeof marker.key === "string" && typeof marker.label === "string" && Number.isFinite(marker.at));
  return {
    from: value.from as number | null, to: value.to as number,
    lines: lines.map((line) => line.results?.length ? { ...line, results: line.results.map(sanitizeResult) } : line),
    ...(markers.length > 0 ? { markers } : {}),
  };
}

async function writeTail(
  sessionPath: string,
  messages: readonly UiMessage[],
  scope: string,
  savedAt: number,
  contextBoundary?: UiContextBoundary | null,
  place?: TailPlace,
  copy?: BackgroundCopy,
): Promise<void> {
  try {
    const partial: Omit<StoredRecord, "bytes"> = {
      key: recordKey(sessionPath, scope),
      namespace: scope,
      sessionPath,
      messages: sanitizeMessages(messages),
      ...(contextBoundary !== undefined ? { contextBoundary } : {}),
      ...(place ? { place } : {}),
      ...(copy ? { revision: copy.revision } : {}),
      savedAt,
    };
    const bytes = byteSize(partial);
    if (copy) {
      // A single large tool run must not evict the rest of the trip.
      if (!bytes || bytes > getPerformance().profile.cacheBytes / 20) return;
      deleteHotTail(partial.key);
      warmedTails.delete(partial.key);
    }
    await saveRecord({ ...partial, bytes }, Date.now(), scope, copy);
  } catch {
    /* history never blocks a live session */
  }
}
interface BackgroundCopy {
  previous?: number;
  revision?: string;
  current: () => boolean;
}

/** Only the chat being read goes into the in-memory cache. */
export async function keepUnreadTail(scope: string, path: string, messages: UiMessage[], place: TailPlace, copy: BackgroundCopy): Promise<void> {
  await writeTail(path, messages, scope, Date.now(), undefined, sanitizePlace(place, messages.length), copy);
}

type IndexListener = (scope: string, cleared: boolean) => void;
const listeners = new Set<IndexListener>();
export function onTailChange(listener: IndexListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Check what survived pruning without reading twenty conversations into memory. */
export async function keptTails(scope: string): Promise<Map<string, RecordMeta>> {
  const now = Date.now(), prefix = `${scope}:`;
  const db = await openDb();
  if (!db) return new Map();
  const records = await new Promise<RecordMeta[]>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    tx.onabort = tx.onerror = () => reject(new Error(STORAGE_UNAVAILABLE));
    withIndex(tx.objectStore(STORE_NAME), resolve, () => reject(new Error(STORAGE_UNAVAILABLE)));
  });
  const kept = new Map<string, RecordMeta>();
  for (const record of records) {
    if (record.namespace === scope && record.key.startsWith(prefix) && record.lastId && now - record.savedAt <= TTL_MS) {
      kept.set(record.key.slice(prefix.length), record);
    }
  }
  return kept;
}

// The controller saves the tail on every `entries` frame, and each write
// sanitizes 50 messages, stringifies them to size the record and runs a
// readwrite transaction. Per tail, a save with no write in the last
// TAIL_WRITE_INTERVAL_MS writes at once (so a single save, like the one after
// an open, still lands immediately); later saves coalesce into one trailing
// write of the newest messages. The cache only exists for a cold reopen, so a
// pending write lands as soon as the page is hidden or unloaded, and before a
// loadTail of the same tail reads the store.
interface PendingTail {
  // The same timestamp as the RAM copy. A delayed flush is not newer data.
  savedAt: number;
  sessionPath: string;
  messages: readonly UiMessage[];
  contextBoundary?: UiContextBoundary | null;
  place?: TailPlace;
  settled: Array<() => void>;
  timer: ReturnType<typeof setTimeout>;
}
interface TailWriter {
  scope: string;
  startedAt: number;
  pending: PendingTail | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
}
const tailWriters = new Map<string, TailWriter>();
let flushOnHideInstalled = false;
/** Short-lived pointer-down prewarm (`key` -> in-flight/recent `loadTail`), consumed once on `openSession`. */
const warmedTails = new Map<string, { at: number; read: Promise<CachedTail | null> }>();
const WARM_TAIL_TTL_MS = 1_500;
/**
 * In-memory LRU (`MAX_SESSIONS` and `HOT_TAIL_MAX_BYTES`) of recently saved or
 * loaded tails so switching back into a visited conversation paints
 * synchronously inside `openSession` without letting giant tool outputs bloat
 * mobile WebView RAM. Backgrounding for 60s clears the RAM copy (IndexedDB
 * keeps the durable copy intact).
 */
const HOT_TAIL_MAX_BYTES = 2 * 1024 * 1024;
const HOT_TAIL_BACKGROUND_CLEAR_MS = 60_000;
const hotTails = new Map<string, { tail: CachedTail; bytes: number }>();
let hotTailBytes = 0;

function estimateTailBytes(tail: CachedTail): number {
  let bytes = 512;
  for (const msg of tail.messages) {
    bytes += 256 + (msg.text?.length ?? 0) * 2;
    if (msg.parts) {
      for (const part of msg.parts) {
        if (part.kind === "text" || part.kind === "thinking") {
          bytes += (part.text?.length ?? 0) * 2;
        } else if (part.kind === "tool") {
          bytes += 256 + (part.output?.length ?? 0) * 2;
        } else if (part.kind === "image") {
          bytes += 256 + (part.src?.length ?? 0) * 2;
        }
      }
    }
  }
  return bytes;
}

// An interrupted read belongs to one visit, not to the durable copy of the
// newest replies. Keep the page around the reader, never the whole run of
// ids between it and the end (a night's work can be tens of thousands).
export const MAX_READING_PLACES = 24;
const READING_ROWS = 10;
const READING_BYTES = 16 * 1024 * 1024;
const readingPages = new Map<string, { reader: symbol; copy: CachedTail; bytes: number }>();

/** A run of calls can fold into a single line, so aim for a screen or two
 * of words on each side. But ten paragraphs interspersed with screenshots
 * took several MiB and evicted the first of twenty chats. Drop distant pages
 * from the better supplied side first. Only cut where we have a cursor. */
function readingSpan(held: TranscriptRecord, at: number, limit: number) {
  const { lines } = held;
  type Edge = { index: number; offset: number; words: number };
  const before: Edge[] = [], after: Edge[] = [];
  for (let i = at, words = 0; i >= 0; i--) {
    const line = lines[i]!;
    if (line.row?.text) words++;
    if (i && line.at === undefined) continue;
    before.push({ index: i, offset: line.at ?? held.from ?? 0, words });
    if (words >= READING_ROWS || at - i >= MAX_TAIL_ROWS) break;
  }
  for (let i = at + 1, words = 0; i <= limit; i++) {
    const line = lines[i];
    if (i === limit || line?.at !== undefined) {
      after.push({ index: i, offset: line?.at ?? held.to, words });
      if (words >= READING_ROWS || i - at >= MAX_TAIL_ROWS) break;
    }
    if (line?.row?.text) words++;
  }
  // A share is a target, not a reason to drop the page containing the
  // reader or leave the rest of their screen empty. The total cap is hard.
  let left = before.pop()!, right = after.pop()!;
  while (right.offset - left.offset > READING_BYTES / MAX_READING_PLACES) {
    const up = before.at(-1), down = after.at(-1);
    const trimAbove = up && (up.words >= 2 || at - up.index >= MAX_TAIL);
    const trimBelow = down && (down.words >= 2 || down.index - at >= MAX_TAIL);
    if (trimAbove && (!trimBelow || left.words > right.words)) left = before.pop()!;
    else if (trimBelow) right = after.pop()!;
    else break;
  }
  return { start: left.index, end: right.index };
}

export class ReadingPages {
  private readonly reader = Symbol();
  private readonly namespace: string;

  constructor(namespace: string) {
    this.namespace = namespace;
  }

  keep(path: string, held: TranscriptRecord, entryId: string, markers: readonly TimelineMarkerInput[]): void {
    const key = recordKey(path, this.namespace);
    readingPages.delete(key);
    const { lines, gap } = held;
    const at = lines.findIndex(line => line.id === entryId && line.row);
    if (at < 0 || !held.to || held.abandoned.has(entryId)) return;
    const limit = gap < 0 ? lines.length : gap;
    if (at >= limit) return;
    const span = readingSpan(held, at, limit);
    const start = span.start;
    let end = span.end;
    // Only the newest entry decides the branch. Cutting immediately
    // after a discarded reply would bring its whole branch back to life.
    while (end < limit && held.abandoned.has(lines[end - 1]?.id ?? "")) {
      do end++; while (end < limit && lines[end]?.at === undefined);
    }
    if (held.abandoned.has(lines[end - 1]?.id ?? "")) return;
    const { messages, place } = copyOf(held, start, end);
    const ids = new Set(place.lines.map(line => line.id));
    const copy: CachedTail = {
      messages, savedAt: Date.now(), stale: false, more: end < lines.length || held.behind,
      place: { ...place, markers: markers.filter(marker => marker.entryId && ids.has(marker.entryId)) },
    };
    // The file span also accounts for screenshots and arguments. References
    // into the record are immutable; don't serialise it on the way out.
    const bytes = Math.max(estimateTailBytes(copy), place.to - (place.from ?? 0)) + place.lines.length * 256;
    if (bytes > READING_BYTES || place.to <= (place.from ?? 0)) return;
    readingPages.set(key, { reader: this.reader, copy, bytes });
    let size = 0;
    for (const page of readingPages.values()) size += page.bytes;
    for (const [oldest, page] of readingPages) {
      if (size <= READING_BYTES && readingPages.size <= MAX_READING_PLACES) break;
      readingPages.delete(oldest);
      size -= page.bytes;
    }
  }

  take(path: string): CachedTail | undefined {
    const key = recordKey(path, this.namespace), page = readingPages.get(key);
    if (!page || page.reader !== this.reader) return;
    readingPages.delete(key);
    return page.copy;
  }
}

function deleteHotTail(key: string): void {
  const existing = hotTails.get(key);
  if (!existing) return;
  hotTails.delete(key);
  hotTailBytes -= existing.bytes;
}

function clearHotTails(): void {
  hotTails.clear();
  readingPages.clear();
  hotTailBytes = 0;
}

if (typeof document !== "undefined") {
  let bgTimer: ReturnType<typeof setTimeout> | null = null;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      if (bgTimer === null && (hotTails.size > 0 || warmedTails.size > 0 || readingPages.size > 0)) {
        bgTimer = setTimeout(() => {
          bgTimer = null;
          if (document.visibilityState === "hidden") {
            clearHotTails();
            warmedTails.clear();
          }
        }, HOT_TAIL_BACKGROUND_CLEAR_MS);
      }
    } else if (bgTimer !== null) {
      clearTimeout(bgTimer);
      bgTimer = null;
    }
  });
}

function rememberHotTail(key: string, tail: CachedTail): void {
  if (tail.messages.length === 0) {
    deleteHotTail(key);
    return;
  }
  deleteHotTail(key);
  const bytes = estimateTailBytes(tail);
  if (bytes > HOT_TAIL_MAX_BYTES) return;
  hotTails.set(key, { tail, bytes });
  hotTailBytes += bytes;
  while (hotTails.size > MAX_SESSIONS || hotTailBytes > HOT_TAIL_MAX_BYTES) {
    const oldest = hotTails.keys().next().value;
    if (oldest === undefined) break;
    deleteHotTail(oldest);
  }
}
export function peekHotTail(sessionPath: string, namespace?: string): CachedTail | null {
  const scope = scopeOf(namespace);
  if (!sessionPath) return null;
  const key = recordKey(sessionPath, scope);
  const hot = hotTails.get(key);
  if (!hot) return null;
  if (Date.now() - hot.tail.savedAt > TTL_MS) {
    deleteHotTail(key);
    return null;
  }
  return hot.tail;
}
function cancelIdleTailWriter(writer: TailWriter): void {
  if (writer.idleTimer !== null) clearTimeout(writer.idleTimer);
  writer.idleTimer = null;
}
// Retain only the current coalescing window, not every session ever visited.
// The identity and timer checks fence clearing/replacement and a newer window.
function scheduleIdleTailWriter(key: string, writer: TailWriter): void {
  cancelIdleTailWriter(writer);
  const timer = setTimeout(() => {
    if (writer.idleTimer !== timer) return;
    writer.idleTimer = null;
    if (tailWriters.get(key) === writer && !writer.pending) tailWriters.delete(key);
  }, TAIL_WRITE_INTERVAL_MS);
  writer.idleTimer = timer;
}
function startPendingTail(writer: TailWriter): Promise<void> | null {
  const write = writer.pending;
  if (!write) return null;
  clearTimeout(write.timer);
  writer.pending = null;
  writer.startedAt = Date.now();
  scheduleIdleTailWriter(recordKey(write.sessionPath, writer.scope), writer);
  const done = writeTail(write.sessionPath, write.messages, writer.scope, write.savedAt, write.contextBoundary, write.place);
  void done.then(() => {
    for (const settle of write.settled) settle();
  });
  return done;
}
function flushPendingTails(): void {
  for (const writer of tailWriters.values()) void startPendingTail(writer);
}
// A cleared tail must not be resurrected by a write still waiting to land.
function cancelPendingTail(key: string): void {
  const writer = tailWriters.get(key);
  if (!writer) return;
  cancelIdleTailWriter(writer);
  if (writer.pending) {
    clearTimeout(writer.pending.timer);
    for (const settle of writer.pending.settled) settle();
  }
  tailWriters.delete(key);
}
function flushPendingTailsOnHide(): void {
  if (flushOnHideInstalled || typeof document === "undefined" || typeof window === "undefined")
    return;
  flushOnHideInstalled = true;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushPendingTails();
  });
  window.addEventListener("pagehide", flushPendingTails);
}
// Resolves once the write carrying these messages (or a newer save of the
// same tail) has landed or failed, or the tail was cleared. Never rejects.
export async function saveTail(
  sessionPath: string,
  messages: readonly UiMessage[],
  namespace?: string,
  contextBoundary?: UiContextBoundary | null,
  place?: TailPlace,
): Promise<void> {
  const scope = scopeOf(namespace);
  const boundary = sanitizeContextBoundary(contextBoundary);
  const where = sanitizePlace(place, messages.length);
  if (!sessionPath) return;
  const key = recordKey(sessionPath, scope);
  const now = Date.now();
  warmedTails.delete(key);
  rememberHotTail(key, {
    messages: reviveDates(sanitizeMessages(messages)),
    savedAt: now,
    stale: false,
    ...(boundary !== undefined ? { contextBoundary: boundary } : {}),
    ...(where ? { place: where } : {}),
  });
  const writer = tailWriters.get(key);
  if (!writer) {
    const next: TailWriter = { scope, startedAt: now, pending: null, idleTimer: null };
    tailWriters.set(key, next);
    scheduleIdleTailWriter(key, next);
    return writeTail(sessionPath, messages, scope, now, boundary, where);
  }
  if (!writer.pending && now - writer.startedAt >= TAIL_WRITE_INTERVAL_MS) {
    writer.startedAt = now;
    scheduleIdleTailWriter(key, writer);
    return writeTail(sessionPath, messages, scope, now, boundary, where);
  }
  return new Promise<void>((resolve) => {
    if (writer.pending) {
      writer.pending.savedAt = now;
      writer.pending.messages = messages;
      writer.pending.contextBoundary = boundary;
      writer.pending.place = where;
      writer.pending.settled.push(resolve);
      return;
    }
    cancelIdleTailWriter(writer);
    writer.pending = {
      savedAt: now,
      sessionPath,
      messages,
      contextBoundary: boundary,
      place: where,
      settled: [resolve],
      timer: setTimeout(() => void startPendingTail(writer), TAIL_WRITE_INTERVAL_MS),
    };
    flushPendingTailsOnHide();
  });
}
/**
 * Start reading a session's cached tail on `pointerdown` (~60–100 ms before
 * `click` calls `openSession`), so IndexedDB is already settled in memory when
 * `ChatScreen` mounts. Bounded to 6 entries and consumed on the first `loadTail`.
 */
export function warmTail(sessionPath: string, namespace?: string, activeAt?: number): void {
  const scope = scopeOf(namespace);
  if (!sessionPath) return;
  const hot = peekHotTail(sessionPath, scope);
  if (hot && typeof activeAt === "number" && hot.savedAt >= activeAt) return;
  const key = recordKey(sessionPath, scope);
  const now = Date.now();
  const existing = warmedTails.get(key);
  if (existing && now - existing.at < WARM_TAIL_TTL_MS) return;
  while (warmedTails.size >= 6) {
    const oldest = warmedTails.keys().next().value;
    if (oldest === undefined) break;
    warmedTails.delete(oldest);
  }
  const read = readTailFromStore(sessionPath, scope);
  warmedTails.set(key, { at: now, read });
}

async function readTailFromStore(sessionPath: string, scope: string): Promise<CachedTail | null> {
  if (!sessionPath) return null;
  const key = recordKey(sessionPath, scope);
  try {
    const writer = tailWriters.get(key);
    const flushed = writer ? startPendingTail(writer) : null;
    if (flushed) await flushed;
    const record = await getRecord(key);
    if (!record || !Array.isArray(record.messages)) return null;
    const age = Date.now() - record.savedAt;
    if (age > TTL_MS) {
      await deleteExpiredRecord(record.key, record.savedAt);
      return null;
    }
    const contextBoundary = sanitizeContextBoundary(record.contextBoundary);
    const place = sanitizePlace(record.place, record.messages.length);
    const tail: CachedTail = {
      messages: reviveDates(record.messages),
      savedAt: record.savedAt,
      stale: age > 0,
      ...(contextBoundary !== undefined ? { contextBoundary } : {}),
      ...(place ? { place } : {}),
    };
    // An in-memory save can overtake this read before the writer reaches disk.
    const current = peekHotTail(sessionPath, scope);
    if (!current || current.savedAt < tail.savedAt) rememberHotTail(key, tail);
    return tail;
  } catch {
    return null;
  }
}
export async function loadTail(
  sessionPath: string,
  namespace?: string,
): Promise<CachedTail | null> {
  const scope = scopeOf(namespace);
  if (!sessionPath) return null;
  const key = recordKey(sessionPath, scope);
  const warmed = warmedTails.get(key);
  if (warmed) {
    warmedTails.delete(key);
    if (Date.now() - warmed.at < WARM_TAIL_TTL_MS) return warmed.read;
  }
  return readTailFromStore(sessionPath, scope);
}
// The listing polls every few seconds and a 304 hands back the very same page
// arrays, so this skips rewriting an unchanged snapshot. Length is part of the
// identity because the controller may append older rows to its page array.
// A periodic rewrite keeps savedAt (the "refreshed" age shown after a cold
// open) and the TTL honest while the listing stays unchanged.
interface SessionListWrite {
  deviceCanSend?: boolean;
  sessions: readonly OmpSessionSummary[];
  sessionCount: number;
  projects: readonly OmpProjectSummary[] | undefined;
  projectCount: number | undefined;
  savedAt: number;
}
const lastSessionListWrite = new Map<string, SessionListWrite>();
export async function saveSessionList(
  sessions: readonly OmpSessionSummary[],
  namespace?: string,
  projects?: readonly OmpProjectSummary[],
  deviceCanSend?: boolean,
): Promise<void> {
  const scope = scopeOf(namespace);
  const savedAt = Date.now();
  const last = lastSessionListWrite.get(scope);
  if (
    last &&
    last.deviceCanSend === deviceCanSend &&
    last.sessions === sessions &&
    last.sessionCount === sessions.length &&
    last.projects === projects &&
    last.projectCount === projects?.length &&
    savedAt - last.savedAt < SESSION_LIST_REWRITE_MS
  )
    return;
  const remember = () =>
    lastSessionListWrite.set(scope, {
      deviceCanSend,
      sessions,
      sessionCount: sessions.length,
      projects,
      projectCount: projects?.length,
      ...(copy ? { revision: copy.revision } : {}),
      savedAt,
    });
  try {
    const bounded = sessions.slice(0, MAX_SESSION_LIST_ROWS);
    const partial: Omit<StoredSessionList, "bytes"> = {
      key: sessionListKey(scope),
      deviceCanSend,
      namespace: scope,
      sessions: [],
      projects: projects ? [...projects] : undefined,
      ...(copy ? { revision: copy.revision } : {}),
      savedAt,
    };
    // Size the record once: the serialized list is the empty record plus each
    // row and the commas between them. Re-stringifying all rows per dropped row
    // was quadratic. A row that cannot serialize ends the list there, exactly
    // where dropping rows from the end used to reach a serializable record.
    let chars: number;
    try {
      chars = JSON.stringify({ ...partial, bytes: MAX_SESSION_LIST_BYTES }).length;
    } catch {
      remember();
      return;
    }
    const rowChars: number[] = [];
    for (const row of bounded) {
      try {
        rowChars.push((JSON.stringify(row) ?? "null").length);
      } catch {
        break;
      }
    }
    let count = rowChars.length;
    for (const size of rowChars) chars += size;
    if (count > 1) chars += count - 1;
    while (chars * 2 >= MAX_SESSION_LIST_BYTES && count > 0) {
      count--;
      chars -= rowChars[count] + (count > 0 ? 1 : 0);
    }
    const bytes = chars * 2;
    // Do not replace a useful snapshot with an empty one just because a row is
    // too large to fit inside the on-device cache budget.
    if ((sessions.length > 0 && count === 0) || bytes >= MAX_SESSION_LIST_BYTES) {
      remember();
      return;
    }
    await putSessionListRecord({ ...partial, sessions: bounded.slice(0, count), bytes });
    remember();
  } catch {
    /* The session list remains usable when its small offline cache cannot be written. */
  }
}
export async function loadSessionList(
  namespace?: string,
): Promise<CachedSessionList | null> {
  const scope = scopeOf(namespace);
  try {
    const record = await getSessionListRecord(scope);
    if (
      !record ||
      record.key !== sessionListKey(scope) ||
      record.namespace !== scope ||
      !Array.isArray(record.sessions) ||
      !Number.isFinite(record.savedAt)
    )
      return null;
    if (Date.now() - record.savedAt > TTL_MS) {
      await clearSessionList(scope);
      return null;
    }
    return {
      sessions: record.sessions.slice(0, MAX_SESSION_LIST_ROWS),
      ...(typeof record.deviceCanSend === "boolean" ? { deviceCanSend: record.deviceCanSend } : {}),
      projects: Array.isArray(record.projects) ? record.projects : undefined,
      savedAt: record.savedAt,
    };
  } catch {
    return null;
  }
}
export async function clearSessionList(namespace?: string): Promise<void> {
  const scope = scopeOf(namespace);
  lastSessionListWrite.delete(scope);
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve, reject) => {
    try {
      const tx = db.transaction(SESSION_STORE_NAME, "readwrite");
      tx.objectStore(SESSION_STORE_NAME).delete(sessionListKey(scope));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(new Error("offline session cache clear failed"));
      tx.onabort = () => reject(new Error("offline session cache clear aborted"));
    } catch {
      reject(new Error("offline session cache clear failed"));
    }
  });
}
export async function clearTail(
  sessionPath: string,
  namespace?: string,
): Promise<void> {
  const scope = scopeOf(namespace);
  if (!sessionPath) return;
  const key = recordKey(sessionPath, scope);
  cancelPendingTail(key);
  warmedTails.delete(key);
  deleteHotTail(key);
  readingPages.delete(key);
  await deleteRecord(key);
  for (const listener of listeners) listener(scope, false);
}
export async function clearAllCachedHistory(namespace?: string): Promise<void> {
  const scope = scopeOf(namespace);
  for (const listener of listeners) listener(scope, true);
  for (const [key, writer] of tailWriters)
    if (writer.scope === scope) cancelPendingTail(key);
  const prefix = `${scope}:`;
  for (const key of readingPages.keys()) if (key.startsWith(prefix)) readingPages.delete(key);
  for (const key of warmedTails.keys()) if (key.startsWith(prefix)) warmedTails.delete(key);
  for (const key of [...hotTails.keys()]) if (key.startsWith(prefix)) deleteHotTail(key);
  await Promise.all([deleteNamespaceRecords(scope), clearSessionList(scope)]);
}
export async function clearOfflineHistory(namespace?: string): Promise<void> {
  await clearAllCachedHistory(namespace);
}
export const clearCachedHistory = clearAllCachedHistory;

/**
 * Hydrate the top recent chats from IndexedDB into the bounded in-memory
 * `hotTails` LRU while the phone is idle, so tapping any recent conversation
 * paints synchronously on frame 0 without waiting for an IndexedDB read.
 */
export async function prewarmRecentTails(
  sessionPaths: readonly string[],
  namespace?: string,
  limit = MAX_SESSIONS,
): Promise<void> {
  const scope = scopeOf(namespace);
  const targets = sessionPaths.slice(0, Math.min(limit, MAX_SESSIONS));
  for (const path of targets) {
    if (!path || peekHotTail(path, scope)) continue;
    if (hotTailBytes >= HOT_TAIL_MAX_BYTES * 0.8) break;
    await readTailFromStore(path, scope);
  }
}
