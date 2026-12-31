import { getPinnedSet } from "../app/session-format";
import { entriesToTranscript } from "../domain/messages";
import type { OmpHistoryPage, OmpSessionSummary } from "../domain/protocol";
import { shareCopies } from "../platform/chat-directory";
import { getOmpLocal, isPhoneMode, type OmpLocalBridge } from "../platform/local-mode";
import { getPerformance } from "../platform/performance";
import type { DaemonRequests } from "./daemon-requests";
import { HISTORY_PAGE, normalizeOffset } from "./history-window";
import { usesNativeOutbox } from "./native-outbox";
import { keptTails, keepUnreadTail, onTailChange, tailOf, TTL_MS } from "./offline-cache";
import { getSnapshot, subscribeQueue } from "./offline-queue";
import type { OmpStoreApi } from "./omp-store";
import { collectMarkers } from "./session-markers";
import { applyChange, EMPTY_TRANSCRIPT, pageOf } from "./transcript-record";

const RECENT = 20;
const REFRESH_MS = 30_000;

/** The Android app has one document per computer. Each saves its own pages
 * before the connection goes away. Only a small directory goes across the
 * bridge. Reading on a user's behalf must not visit a chat, mark it seen or
 * adopt its owner, model, tool state or clock in the chat on screen. */
export class OfflineReading {
  private bridge?: OmpLocalBridge;
  private stopWatching?: () => void;
  private stopQueue?: () => void;
  private stopAuth?: () => void;
  private stopped = false;
  private rows: readonly OmpSessionSummary[] = [];
  private refresh?: ReturnType<typeof setTimeout>;
  private copying?: Promise<void>;
  private again = false;
  private last = 0;
  private revision = 0;
  private published = "";
  private readonly stop = new AbortController();

  constructor(private readonly scope: string, private readonly http: DaemonRequests, private readonly store: OmpStoreApi) {}

  retire(clear = false): void {
    this.stopped = true;
    this.stop.abort();
    this.stopWatching?.();
    this.stopAuth?.();
    this.stopQueue?.();
    clearTimeout(this.refresh);
    if (clear) this.tell([], 0);
  }

  /** Also called on a cold open with just the list from disk. */
  keep(rows: readonly OmpSessionSummary[], online: boolean): Promise<void> | undefined {
    if (this.stopped || this.scope === "anonymous" || !usesNativeOutbox()) return;
    if (!this.bridge) {
      const bridge = getOmpLocal();
      if (!bridge || isPhoneMode()) return;
      // An installed shell is required to open a different computer's page
      // on a phone with no signal. Never call a list of titles a download.
      if (!navigator.serviceWorker) return;
      this.bridge = bridge;
      if (!navigator.serviceWorker.controller) {
        navigator.serviceWorker.addEventListener("controllerchange", () => void this.publish(), { once: true, signal: this.stop.signal });
      }
      this.stopAuth = this.store?.subscribe(state => { if (state.authRejected) this.retire(true); });
      this.stopWatching = onTailChange((scope, cleared) => {
        if (scope !== this.scope) return;
        if (cleared) this.retire(true);
        else if (!this.copying) void this.publish();
      });
    }
    const changed = rows !== this.rows;
    this.rows = rows;
    if (!online || !this.canRead()) return this.publish();
    if (this.copying) {
      this.again ||= changed;
      return this.copying;
    }
    if (!changed && Date.now() - this.last < REFRESH_MS) return;
    this.last = Date.now();
    this.copying = this.copy().finally(() => {
      this.copying = undefined;
      if (this.again && !this.stopped) this.schedule(this.rows);
      this.again = false;
    });
    return this.copying;
  }

  /** A burst of tools changes the listing every few hundred milliseconds. */
  schedule(rows: readonly OmpSessionSummary[]): void {
    if (this.stopped || !this.bridge) return;
    this.rows = rows;
    if (this.refresh !== undefined) return;
    this.refresh = setTimeout(() => {
      this.refresh = undefined;
      this.last = 0;
      void this.keep(this.rows, true);
    }, REFRESH_MS);
  }

  private canRead(): boolean {
    return !this.stopped && navigator.onLine !== false && getPerformance().profile.prefetchEarlier;
  }

  private async copy(): Promise<void> {
    const saved = await keptTails(this.scope).catch(() => null);
    if (!saved || this.stopped) return;
    const pins = getPinnedSet();
    const recent = this.rows.filter(row => row.latestEntryId && !row.continuedIn)
      .sort((a, b) => Number(pins.has(b.path)) - Number(pins.has(a.path))).slice(0, RECENT);
    // One page in memory at a time, with at most one newer listing pending.
    for (const row of recent) {
      if (!this.canRead()) break;
      const prior = saved.get(row.path);
      if (prior && prior.lastId === row.latestEntryId && (!prior.revision || prior.revision === row.revision)
        && Date.now() - prior.savedAt < TTL_MS / 2) continue;
      try {
        const params = new URLSearchParams({ session: row.path, fill: "true", limit: String(HISTORY_PAGE) });
        const data = await this.http.request<OmpHistoryPage>(`/api/history?${params}`, { signal: this.stop.signal });
        if (!this.canRead() || !Array.isArray(data.entries)) continue;
        const entries = data.entries;
        const page = pageOf(entries, entriesToTranscript(entries), {
          from: normalizeOffset(data.nextBefore), to: normalizeOffset(data.endOffset) ?? 0,
        });
        const held = applyChange(EMPTY_TRANSCRIPT, { type: "page", page, alone: true });
        const tail = tailOf(held);
        if (!tail || tail.messages.at(-1)?.sourceEntryId !== row.latestEntryId) continue;
        const markers = collectMarkers(entries.filter(entry => !entry.id || !held.abandoned.has(entry.id)));
        await keepUnreadTail(this.scope, row.path, tail.messages, { ...tail.place, markers }, {
          previous: prior?.savedAt, revision: row.revision, current: () => !this.stopped,
        });
      } catch {
        // A deleted chat should not cost the reader the other nineteen.
      }
    }
    await this.publish();
  }

  private async publish(): Promise<void> {
    if (!navigator.serviceWorker?.controller) return;
    const revision = ++this.revision;
    const saved = await keptTails(this.scope).catch(() => null);
    if (!saved || this.stopped || this.revision !== revision) return;
    let expires = Infinity;
    const rows = this.rows.filter(row => {
      const copy = saved.get(row.path);
      if (!copy) return false;
      expires = Math.min(expires, copy.savedAt + TTL_MS);
      return true;
    });
    this.tell(rows, rows.length ? expires : 0);
  }

  private tell(rows: readonly OmpSessionSummary[], expires: number): void {
    const list = JSON.stringify(rows.map(({ path, title, activeAt }) => ({ path, title, activeAt })));
    const key = `${Math.floor(expires / 60_000)}:${list}`;
    if (this.published === key) return;
    this.published = key;
    this.store?.setState({ offlineChats: new Set(rows.map(row => row.path)) });
    this.stopQueue?.();
    const bridge = this.bridge;
    if (!bridge) return;
    // The phone may be on the other computer's page when the answer arrives.
    // A queue change updates only the directory, never the history cache.
    const share = () => shareCopies(bridge, rows, expires, getSnapshot(this.scope));
    share();
    if (rows.length) this.stopQueue = subscribeQueue(share);
  }
}
