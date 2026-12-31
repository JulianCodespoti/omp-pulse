import type { OmpHistoryPage } from "../domain/protocol";
import { noticeText, track } from "../platform/telemetry";
import type { ChatSocket } from "./chat-socket";
import { errorMessage } from "./daemon-requests";
import type { DurableSends } from "./durable-sends";
import type { HistoryWindow } from "./history-window";
import { loadTail, pageOfTail, peekHotTail, type CachedTail } from "./offline-cache";
import type { OmpStoreApi } from "./omp-store";
import type { OpenChat } from "./open-chat";
import { addMarkers } from "./session-markers";

/** One latch arbitrates the cache paint, first bundle, and HTTP fallback. */
export interface OpeningHistoryPage {
  generation: number;
  path: string;
  cachedTail: Promise<CachedTail | null>;
  /** The rows kept on this device are on screen. */
  painted: boolean;
  pageApplied: boolean;
  bundleSeen: boolean;
  fallbackStarted: boolean;
  fallbackAbort?: AbortController;
  startedAt: number;
  settled: boolean;
  warmTimer: number | null;
  fallbackTimer: number | null;
  ready: Promise<void>;
  resolve: () => void;
}

/**
 * Target entries in the first page (socket or HTTP). A page of tool results
 * alone can grow to include their call. Every row costs a render and parse under
 * `content-visibility: auto`, and only the last 6-10 are on screen: profiled
 * at 306 ms of JS for a 50-row open on the phone. The page above can load
 * while idle but stays off the screen until the reader scrolls towards it.
 */
export const FIRST_HISTORY_PAGE = 20;
/**
 * How long to let the history request run before painting the cached tail.
 *
 * Chosen to be longer than a healthy round trip (measured ~28ms on loopback,
 * and the daemon does no child spawn on this path) and shorter than the point
 * at which an empty screen reads as broken. Under it the authoritative page
 * wins and the transcript is written exactly once; over it the user sees the
 * conversation they were just in instead of nothing.
 *
 * The timer is a HINT, never the guard: `openSession` clears it the instant
 * the fetch settles and latches WHAT is on screen, so a throttled, starved or
 * already-fired timer can never write over fresh data.
 */
const OPTIMISTIC_TAIL_DELAY_MS = 180;
/** Give the initial bundle one cellular RTT before falling back to HTTP. */
const BUNDLE_HISTORY_FALLBACK_MS = 1_500;

export interface HistoryOpeningOptions {
  store: OmpStoreApi;
  chat: OpenChat;
  pages: HistoryWindow;
  sends: DurableSends;
  socket: ChatSocket;
  cacheNamespace: string;
  /** The first page is on screen. `isJoined`: it follows the rows that were kept on this device. */
  onFirstPage: (opening: OpeningHistoryPage, page: OmpHistoryPage, isJoined: boolean) => void;
}

/**
 * How a chat gets its first page. Three routes race: the rows kept on this
 * device, the socket's first bundle, and an HTTP read when the bundle does not
 * come. `OpeningHistoryPage` is the one latch between them, so the transcript is
 * written by whichever is first and never by a later one that knows less.
 */
export class HistoryOpening {
  private readonly store: OmpStoreApi;
  private readonly chat: OpenChat;
  private readonly pages: HistoryWindow;
  private readonly sends: DurableSends;
  private readonly socket: ChatSocket;
  private readonly cacheNamespace: string;
  private readonly onFirstPage: HistoryOpeningOptions["onFirstPage"];
  /** The opening under way; null once its bundle has come or the chat is left. */
  openingHistory: OpeningHistoryPage | null = null;

  constructor(options: HistoryOpeningOptions) {
    this.store = options.store;
    this.chat = options.chat;
    this.pages = options.pages;
    this.sends = options.sends;
    this.socket = options.socket;
    this.cacheNamespace = options.cacheNamespace;
    this.onFirstPage = options.onFirstPage;
  }

  /** Resolves when the chat has its first page, or is known not to get one. */
  begin(generation: number, path: string, reading?: CachedTail): Promise<void> {
    // ONE cached-tail read for the whole open. The warm paint and offline
    // fallback await THIS promise: two independent `loadTail` calls raced the
    // same IndexedDB record, and which one the fallback observed decided
    // whether the store was written once or twice.
    const hot = reading ?? peekHotTail(path, this.cacheNamespace);
    const activeAt = this.store.getState().sessions.find((row) => row.path === path)?.activeAt ?? Infinity;
    const cachedTail = reading || (hot && hot.savedAt >= activeAt)
      ? Promise.resolve(hot)
      : loadTail(path, this.cacheNamespace).catch(() => null).then((disk) =>
          hot && (!disk?.messages.length || disk.savedAt <= hot.savedAt) ? hot : disk);
    // Paint the cached tail WHILE the first bundle is in flight, rather than
    // only after the network fails.
    //
    // The IndexedDB tail was already being written on every load; it was just
    // reserved for the offline path. Locally the bundle has no child-spawn
    // work, but the phone reaches the daemon over Tailscale, where that round
    // trip is the difference between the conversation being there and an
    // empty screen. Reopening a session the user was just in is the common
    // case, and for that case the correct content is already on the device.
    //
    // The page that follows joins these rows by their place in the session
    // file (transcript-record.ts), so nothing painted here is taken away again.
    // The paint deliberately does NOT set staleHistory: the banner means "we
    // could not reach the daemon", which is not the case yet.
    let resolveFirstPage = () => { };
    const firstPageReady = new Promise<void>((resolve) => {
      resolveFirstPage = resolve;
    });
    const opening: OpeningHistoryPage = {
      generation,
      path,
      cachedTail,
      painted: false,
      pageApplied: false,
      bundleSeen: false,
      fallbackStarted: false,
      startedAt: performance.now(),
      settled: false,
      warmTimer: null,
      fallbackTimer: null,
      ready: firstPageReady,
      resolve: resolveFirstPage,
    };
    this.openingHistory = opening;
    const applyCachedTail = (cached: CachedTail) => {
      if (!opening.pageApplied && this.chat.isCurrent(generation, path)) this.paintCachedTail(opening, cached);
    };
    // Synchronous hot-memory hit: switching back into a conversation visited
    // earlier in this app lifetime (including active desktop sessions!) paints
    // the cached window at 0 ms before `openSession` yields to React; `/ws`
    // seamlessly appends any new delta/turn that arrived since `savedAt`.
    if (hot) applyCachedTail(hot);
    const openStartedAt = Date.now();
    void cachedTail.then((cached) => {
      // A pointer-down can finish warming the same object just before the tap.
      // A slower disk read may also predate an in-memory save.
      if (!cached?.messages.length || cached === hot || opening.pageApplied || opening.settled ||
          !this.chat.isCurrent(generation, path)) return;
      if (opening.painted && hot && cached.savedAt <= hot.savedAt) return;
      if (opening.painted || cached.savedAt >= activeAt) {
        applyCachedTail(cached);
        return;
      }
      const remaining = Math.max(0, OPTIMISTIC_TAIL_DELAY_MS - (Date.now() - openStartedAt));
      if (remaining === 0) {
        applyCachedTail(cached);
        return;
      }
      opening.warmTimer = window.setTimeout(() => {
        opening.warmTimer = null;
        applyCachedTail(cached);
      }, remaining);
    });
    opening.fallbackTimer = window.setTimeout(() => {
      opening.fallbackTimer = null;
      this.startInitialHistoryFallback(opening);
    }, BUNDLE_HISTORY_FALLBACK_MS);

    // /ws sends the same tail page as /api/history, saving a round trip.
    try {
      this.socket.connectSocket(generation, path);
    } catch {
      this.startInitialHistoryFallback(opening);
    }
    if (this.socket.platformOffline())
      this.startInitialHistoryFallback(opening);
    return firstPageReady;
  }

  /** This visit still waits for its first page. */
  isAwaited(generation: number, path: string): boolean {
    const opening = this.openingHistory;
    return opening?.generation === generation && opening.path === path && !opening.pageApplied;
  }

  /** The socket cannot bring the page now: read it over HTTP. */
  fallBack(): void {
    const opening = this.openingHistory;
    if (opening && !opening.pageApplied) this.startInitialHistoryFallback(opening);
  }

  /** The bundle has come: later ones are for a chat already on screen. */
  forget(): void {
    this.openingHistory = null;
  }

  paintCachedTail(opening: OpeningHistoryPage, cached: CachedTail): void {
    const page = pageOfTail(cached);
    if (!page) return;
    const state = this.store.getState();
    if (cached.contextBoundary !== undefined) state.setContextBoundary(cached.contextBoundary);
    state.apply({ type: "page", page });
    addMarkers(this.store, cached.place?.markers ?? []);
    state.setOpening(false);
    track("open.copy", { ms: Math.round(performance.now() - opening.startedAt), held: cached.messages.length, savedMs: Date.now() - cached.savedAt });
    opening.painted = true;
  }

  finishOpeningHistoryPage(opening: OpeningHistoryPage): void {
    opening.fallbackAbort?.abort();
    if (opening.warmTimer !== null) {
      window.clearTimeout(opening.warmTimer);
      opening.warmTimer = null;
    }
    if (opening.fallbackTimer !== null) {
      window.clearTimeout(opening.fallbackTimer);
      opening.fallbackTimer = null;
    }
    if (opening.settled) return;
    opening.settled = true;
    opening.resolve();
  }

  cancelOpeningHistoryPage(): void {
    const opening = this.openingHistory;
    if (!opening) return;
    this.openingHistory = null;
    this.finishOpeningHistoryPage(opening);
  }

  applyOpeningHistoryPage(
    opening: OpeningHistoryPage,
    page: OmpHistoryPage,
  ): boolean {
    if (
      opening.pageApplied ||
      !this.chat.isCurrent(opening.generation, opening.path) ||
      this.store.getState().authRejected
    )
      return false;
    opening.pageApplied = true;
    const joined = this.pages.takeTail(page);
    this.store.getState().setOpening(false);
    this.store.getState().setStaleHistory(null);
    this.store.getState().setError(null);
    if (this.socket.socketOpen())
      this.store.getState().setConnection("open");
    this.socket.recordSuccess();
    this.pages.persistCurrentTail(opening.path);
    this.sends.reconcileOpened(opening.path);
    void this.sends.flushQueue();
    this.finishOpeningHistoryPage(opening);
    track("open.ready", () => ({
      via: opening.bundleSeen ? "socket" : "http",
      ms: Math.round(performance.now() - opening.startedAt),
      hadCopy: opening.painted,
      // Set against `held`: a page full of messages that shows none looks like a new chat.
      messages: page.entries?.filter((entry) => entry.type === "message").length,
      held: this.store.getState().messages.length,
    }));
    this.onFirstPage(opening, page, joined);
    return true;
  }

  startInitialHistoryFallback(opening: OpeningHistoryPage): void {
    if (
      opening.fallbackStarted ||
      opening.pageApplied ||
      !this.chat.isCurrent(opening.generation, opening.path)
    )
      return;
    opening.fallbackStarted = true;
    // Cancel just this race, not pagination or recovery reads for the same chat.
    const abort = new AbortController();
    opening.fallbackAbort = abort;
    if (opening.fallbackTimer !== null) {
      window.clearTimeout(opening.fallbackTimer);
      opening.fallbackTimer = null;
    }
    void (async () => {
      let error: unknown;
      try {
        const page = await this.pages.fetchHistory(opening.path, {
          limit: FIRST_HISTORY_PAGE,
        }, abort.signal);
        opening.fallbackAbort = undefined;
        if (
          abort.signal.aborted ||
          !this.chat.isCurrent(opening.generation, opening.path) ||
          opening.pageApplied
        )
          return;
        const applied = this.applyOpeningHistoryPage(opening, page);
        if (!applied && !opening.pageApplied) {
          if (this.store.getState().authRejected) {
            this.socket.cancelReconnect();
            this.socket.closeSocket();
            this.store.getState().setOpening(false);
            this.store
              .getState()
              .setConnection(
                this.socket.platformOffline()
                  ? "offline"
                  : "error",
              );
            this.store.getState().setError("Authentication failed");
          }
          this.finishOpeningHistoryPage(opening);
        }
        return;
      } catch (cause) {
        if (abort.signal.aborted) return;
        opening.fallbackAbort = undefined;
        error = cause;
      }
      if (
        !this.chat.isCurrent(opening.generation, opening.path) ||
        opening.pageApplied
      )
        return;

      let cached: CachedTail | null = null;
      if (!this.store.getState().authRejected) {
        // The same read the warm paint used, so this can never race it: the
        // latch, not a settle-wait, is what keeps the store written once.
        cached = await opening.cachedTail;
        if (
          !this.chat.isCurrent(opening.generation, opening.path) ||
          opening.pageApplied
        )
          return;
      }
      if (this.store.getState().authRejected) {
        this.socket.cancelReconnect();
        this.socket.closeSocket();
        this.store.getState().setOpening(false);
        this.store
          .getState()
          .setConnection(
            this.socket.platformOffline()
              ? "offline"
              : "error",
          );
        this.store
          .getState()
          .setError(errorMessage(error, "Couldn’t open this chat"));
        this.finishOpeningHistoryPage(opening);
        return;
      }
      track("open.failed", { ms: Math.round(performance.now() - opening.startedAt), hadCopy: !!cached?.messages.length, error: noticeText(errorMessage(error, "")) });
      if (cached && cached.messages.length > 0) {
        if (!opening.painted) this.paintCachedTail(opening, cached);
        // The warm paint deliberately leaves the banner and connection alone:
        // only this failed network path knows the cached tail is stale.
        this.store.getState().setStaleHistory({ savedAt: cached.savedAt });
        this.store.getState().setOpening(false);
        this.store.getState().setError(null);
        // Try the socket even when the platform claims offline: that claim is
        // routinely wrong on Android while the tailnet path works.
        this.socket.reviveSocket(false, true);
        this.finishOpeningHistoryPage(opening);
        return;
      }
      this.store.getState().setOpening(false);
      this.store
        .getState()
        .setConnection(
          this.socket.platformOffline()
            ? "offline"
            : "error",
        );
      this.store
        .getState()
        .setError(errorMessage(error, "Couldn’t open this chat"));
      this.finishOpeningHistoryPage(opening);
    })();
  }
}
