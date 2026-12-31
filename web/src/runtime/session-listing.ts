import { isJsonObject, type JsonObject, type OmpSessionListingPage, type OmpSessionSummary } from "../domain/protocol";
import { errorMessage, type DaemonRequests } from "./daemon-requests";
import { applyListingChange } from "./listing-change";
import { loadSessionList, saveSessionList } from "./offline-cache";
import { OfflineReading } from "./offline-reading";
import type { OmpStoreApi, SessionStateEvidence } from "./omp-store";
import type { OpenChat } from "./open-chat";
import type { OwnerState } from "./owner-state";
import { readJsonResponse } from "./request";
import type { StateIngress } from "./state-ingress";

export interface SessionListingOptions {
  query?: string;
  pinned?: readonly string[];
  includeLive?: boolean;
  project?: string | null;
}

interface SessionListingScope {
  query: string;
  pinned: string[];
  includeLive: boolean;
  project: string | null;
  key: string;
}

interface CachedSessionListingPage {
  deviceCanSend?: boolean;
  etag: string | null;
  page: OmpSessionListingPage;
}

/** The first page on screen, and what it was asked for with. */
interface HeldListingPage {
  /** The scope the store shows; `asked` can name more rows than it. */
  scope: SessionListingScope;
  asked: SessionListingScope;
  result: CachedSessionListingPage;
}

const SESSION_PAGE_SIZE = 50;
const MAX_CACHED_SESSION_PAGES = 8;

function normalizeSessionListingScope(options: SessionListingOptions): SessionListingScope {
  const query = (options.query ?? "").trim().toLowerCase();
  const pinned = [...new Set(options.pinned ?? [])]
    .filter((path) => path.length > 0 && path.length <= 4096)
    .sort()
    .slice(0, 50);
  const includeLive = options.includeLive !== false;
  const project = typeof options.project === "string" && options.project.length > 0 ? options.project : null;
  return { query, pinned, includeLive, project, key: JSON.stringify([query, pinned, includeLive, project]) };
}

function sessionListingPageKey(scope: SessionListingScope, cursor: string | null, limit = SESSION_PAGE_SIZE): string {
  return JSON.stringify([scope.key, cursor, limit]);
}

/** The socket that tells of changes to the listing (listing-socket.ts), as far as reading it goes. */
export interface ListingFeed {
  holdListing(): void;
  scheduleSessionsPoll(): void;
  pollSooner(): void;
}

export interface SessionListingDeps {
  store: OmpStoreApi;
  chat: OpenChat;
  http: DaemonRequests;
  state: StateIngress;
  owner: OwnerState;
  feed: ListingFeed;
  cacheNamespace: string;
}

/**
 * The list of chats: its first page as the computer last gave it, the older
 * pages loaded below that, and the drawer's own searches. One scope (search,
 * project, pins) is on screen at a time.
 *
 * A read counts only in the lifetime and generation it was made in, and rows
 * are taken in whole pages: see docs/internals/web-client.md, "One listing for
 * the whole app".
 */
export class SessionListing {
  private readonly store: OmpStoreApi;
  private readonly chat: OpenChat;
  private readonly http: DaemonRequests;
  private readonly state: StateIngress;
  private readonly owner: OwnerState;
  private readonly feed: ListingFeed;
  private readonly cacheNamespace: string;
  private sessionsListingScope = normalizeSessionListingScope({});
  private sessionsListingGeneration = 0;
  private sessionsListingLifetime = 0;
  private readonly sessionsPageCache = new Map<string, CachedSessionListingPage>();
  // Drawer searches must not evict the main list's page/cursor retention proof.
  private readonly switcherPageCache = new Map<string, CachedSessionListingPage>();
  private firstPage: HeldListingPage | null = null;
  /** The computer has a newer listing than `firstPage` and reading it has not worked yet. */
  listingOwed = false;
  /** The page the daemon last said it could not start from. */
  private refusedEtag: string | null = null;
  /** Chats shown outside a list, and what to do when the computer no longer has one. */
  private readonly keptRows = new Map<string, () => void>();
  /** Chats asked for by name because the first page does not reach them. */
  private pinnedRows: string[] = [];
  private sessionsRefreshGeneration = 0;
  private readonly sessionsInFlight = new Map<string, { generation: number; promise: Promise<void> }>();
  private copies: OfflineReading;
  private sessionsCacheHydrated = false;

  constructor(options: SessionListingDeps) {
    this.store = options.store;
    this.chat = options.chat;
    this.http = options.http;
    this.state = options.state;
    this.owner = options.owner;
    this.feed = options.feed;
    this.cacheNamespace = options.cacheNamespace;
    this.copies = new OfflineReading(this.cacheNamespace, this.http, this.store);
  }

  retire(): void {
    // The shared store outlives credential-dependent controllers. A later
    // start/open can resume this instance, but must never revive its old reads.
    ++this.sessionsListingLifetime;
    ++this.sessionsListingGeneration;
    this.sessionsCacheHydrated = false;
    this.copies.retire();
    this.copies = new OfflineReading(this.cacheNamespace, this.http, this.store);
  }

  /** Nobody follows the listing now: a read that fails from here on is not worth an error on screen. */
  forgetRefreshes(): void {
    ++this.sessionsRefreshGeneration;
  }

  /** The computer is there: with nothing owed the list is as current as this. */
  confirm(): void {
    if (this.firstPage && !this.listingOwed && !this.readingListing()) this.store.getState().touchSessionsUpdatedAt();
  }

  /**
   * Read one credential-scoped snapshot before the first network revalidation,
   * so a cold sessions screen can paint rows while the daemon is still in flight.
   */
  private async hydrateSessionListFromCache(): Promise<void> {
    if (this.sessionsCacheHydrated) return;
    this.sessionsCacheHydrated = true;
    const lifetime = this.sessionsListingLifetime;
    const snapshot = await loadSessionList(this.cacheNamespace);
    if (!snapshot || !this.isSessionListingLifetimeCurrent(lifetime)) return;
    const state = this.store.getState();
    if (state.sessionsUpdatedAt !== null) return;
    void this.copies.keep(snapshot.sessions, false);
    this.store.setState({
      sessions: snapshot.sessions,
      deviceCanSend: snapshot.deviceCanSend === true,
      sessionProjects: snapshot.projects ?? [],
      sessionsUpdatedAt: snapshot.savedAt,
    });
  }

  /**
   * A drawer read has its own scope and never installs a main-list page.
   * Disable live overlays to bound the response to one page plus the current
   * conversation; search still runs against the server's entire catalogue.
   */
  async querySwitcherSessions({
    query,
    project = null,
    currentPath,
    signal,
    isCurrent,
  }: {
    query: string;
    project?: string | null;
    currentPath: string | null;
    signal: AbortSignal;
    isCurrent: () => boolean;
  }): Promise<OmpSessionSummary[]> {
    const page = await this.querySwitcherSessionsPage({ query, project, cursor: null, currentPath, signal, isCurrent });
    return page.sessions;
  }

  async querySwitcherSessionsPage({
    query,
    project = null,
    cursor = null,
    currentPath,
    signal,
    isCurrent,
  }: {
    query: string;
    project?: string | null;
    cursor?: string | null;
    currentPath: string | null;
    signal: AbortSignal;
    isCurrent: () => boolean;
  }): Promise<OmpSessionListingPage> {
    const lifetime = this.sessionsListingLifetime;
    const current = () => this.isSessionListingLifetimeCurrent(lifetime)
      && !signal.aborted && isCurrent();
    if (!current()) throw new Error("Session listing request is no longer active");
    const scope = normalizeSessionListingScope({
      query,
      project,
      pinned: !query.trim() && !cursor && currentPath ? [currentPath] : [],
      includeLive: false,
    });
    const result = await this.fetchSessionListingPage(scope, cursor, {
      limit: scope.query || scope.project || cursor ? 30 : 12,
      cache: this.switcherPageCache,
      signal,
      isCurrent: current,
    });
    if (!current()) throw new Error("Session listing request is no longer active");
    return result.page;
  }

  /**
   * Fetch and install the first bounded page for a listing scope. ETags and
   * cached bodies are paired per exact query/pins/cursor key; an old search
   * response can never replace a newer scope.
   */
  async loadSessions(options?: SessionListingOptions): Promise<void> {
    const lifetime = this.sessionsListingLifetime;
    if (!this.isSessionListingLifetimeCurrent(lifetime)) return;
    const requested = options === undefined
      ? this.sessionsListingScope
      : normalizeSessionListingScope(options);
    if (requested.key !== this.sessionsListingScope.key) {
      this.sessionsListingScope = requested;
    }
    const scope = this.sessionsListingScope;
    this.store.getState().setSessionScope(scope.key);
    if (!this.isSessionListingLifetimeCurrent(lifetime)) return;

    const asked = this.pinnedRows.length === 0 ? scope : normalizeSessionListingScope({
      ...scope, pinned: [...scope.pinned, ...this.pinnedRows],
    });
    const pageKey = sessionListingPageKey(asked, null);
    const existing = this.sessionsInFlight.get(pageKey);
    if (existing && existing.generation === this.sessionsListingGeneration) {
      return existing.promise;
    }
    const state = this.store.getState();
    if (state.sessionsLoadingMore && state.sessionsScope === scope.key && state.sessionsNextCursor) {
      const older = this.sessionsInFlight.get(sessionListingPageKey(scope, state.sessionsNextCursor));
      if (older?.generation === this.sessionsListingGeneration) return older.promise;
    }

    const generation = ++this.sessionsListingGeneration;
    const isCurrent = () => this.isSessionListingLifetimeCurrent(lifetime)
      && this.sessionsListingGeneration === generation && this.sessionsListingScope.key === scope.key;
    const run = (async () => {
      if (!scope.query) await this.hydrateSessionListFromCache();
      if (!isCurrent()) return;

      const modelBefore = this.store.getState().sessionModel;
      const modelGeneration = this.chat.generation;
      let result: CachedSessionListingPage;
      try {
        result = await this.fetchSessionListingPage(asked, null);
      } catch (error) {
        if (isCurrent()) this.listingOwed = true;
        throw error;
      }
      if (!isCurrent()) return;
      const changed = result !== this.firstPage?.result;
      this.installFirstPage({ scope, asked, result });
      if (!isCurrent()) return;
      if (changed && modelGeneration === this.chat.generation
        && this.store.getState().sessionModel === modelBefore) {
        this.owner.adoptSessionConfiguration(result.page.sessions.find(row => row.path === this.chat.path)?.sessionModel);
      }
      if (result.page.projects) this.store.getState().setSessionProjects(result.page.projects);
      if (!isCurrent()) return;
      this.store.getState().setError(null);
      if (!isCurrent()) return;
      void this.saveFirstPage();
    })();
    await this.trackListingRead(pageKey, generation, run);
  }

  private async trackListingRead(pageKey: string, generation: number, run: Promise<void>): Promise<void> {
    this.sessionsInFlight.set(pageKey, { generation, promise: run });
    try {
      await run;
    } finally {
      if (this.sessionsInFlight.get(pageKey)?.promise === run) this.sessionsInFlight.delete(pageKey);
      this.listingSettled();
    }
  }

  private installFirstPage(held: HeldListingPage): void {
    const { scope, result } = held;
    const previous = this.firstPage?.scope.key === scope.key ? this.firstPage.result : null;
    this.firstPage = held;
    this.listingOwed = false;
    if (this.store.getState().deviceCanSend !== result.deviceCanSend) {
      this.store.setState({ deviceCanSend: result.deviceCanSend });
    }
    const current = this.store.getState();
    if (result === previous && current.sessionsUpdatedAt !== null && current.sessions.length > 0) {
      current.touchSessionsUpdatedAt();
      return;
    }
    // A copy, never the page itself: `result` is the page the next change
    // starts from. Appending the loaded archive to it made every older row
    // count as "on the previous first page", so the second changed first page
    // after a "Load more" dropped them all while keeping the deeper cursor —
    // those rows were unreachable until reload.
    const sessions = [...result.page.sessions];
    const hasOlder = previous !== null && current.sessions.length > 0
      && current.sessionsNextCursor !== previous.page.nextCursor;
    if (hasOlder) {
      const replaced = new Set([...previous.page.sessions, ...sessions].map((row) => row.path));
      sessions.push(...current.sessions.filter((row) => !replaced.has(row.path)));
    }
    current.setSessionPage(sessions, hasOlder ? current.sessionsNextCursor : result.page.nextCursor, scope.key);
  }

  /** What the next start of the app paints before the computer has answered. */
  async saveFirstPage(preload = true): Promise<void> {
    if (!this.firstPage) return;
    const { scope, result: { page } } = this.firstPage;
    if (scope.query || scope.pinned.length > 0 || !scope.includeLive || scope.project) return;
    void saveSessionList(page.sessions, this.cacheNamespace, page.projects, this.firstPage.result.deviceCanSend);
    if (preload) await this.copies.keep(page.sessions, true);
  }

  /** A read that can still change the list on screen is under way. */
  private readingListing(): boolean {
    for (const read of this.sessionsInFlight.values()) if (read.generation === this.sessionsListingGeneration) return true;
    return false;
  }

  /**
   * What the daemon said of the listing during a read was not applied, so say
   * now which page this phone holds: the daemon answers when that is not the
   * current one.
   */
  private listingSettled(): void {
    if (this.chat.disposed || this.readingListing()) return;
    if (!this.listingOwed) {
      if (!this.pinKeptRows()) this.feed.holdListing();
    } else {
      this.feed.pollSooner();
    }
  }

  /**
   * Ask by name for the chats on screen that the first page does not reach: an
   * old one opened from search, or a watched one that dropped off the end.
   * Each used to be read on its own, again with every change to the list.
   */
  pinKeptRows(): boolean {
    const held = this.firstPage;
    if (!held || held.scope !== this.sessionsListingScope || held.scope.query || this.readingListing()) return false;
    const listed = new Set(this.store.getState().sessions.map((row) => row.path));
    const kept = new Set(this.keptRows.keys());
    if (this.chat.path) kept.add(this.chat.path);
    const missing = [...kept].filter((path) => !listed.has(path));
    const unasked = missing.filter((path) => !this.pinnedRows.includes(path));
    for (const path of missing) if (held.asked.pinned.includes(path)) this.keptRows.get(path)?.();
    if (unasked.length === 0) return false;
    this.pinnedRows = [...this.pinnedRows.filter((path) => kept.has(path)), ...unasked];
    void this.refreshSessions();
    return true;
  }

  /** Hold one chat's row in the listing while it is on screen, however old it is. `onGone`: the computer no longer has it. */
  keepRow(path: string, onGone: () => void): () => void {
    this.keptRows.set(path, onGone);
    this.pinKeptRows();
    return () => {
      if (this.keptRows.get(path) === onGone) this.keptRows.delete(path);
    };
  }

  /** The page held here, as the daemon is told of it; null while it is not the list on screen. */
  heldPage(): JsonObject | null {
    const held = this.firstPage;
    if (!held?.result.etag || held.scope.key !== this.sessionsListingScope.key || this.readingListing()) return null;
    const { query, project, pinned, includeLive } = held.asked;
    return { type: "listing", q: query, project, pinned, live: includeLive, limit: SESSION_PAGE_SIZE, etag: held.result.etag };
  }

  /** The computer sent the rows that differ from the page held here. */
  applyListingFrame(frame: JsonObject): void {
    // The end of a read asks again; this frame may start from either page.
    if (this.readingListing()) return;
    const held = this.firstPage;
    const change = held && held.scope.key === this.sessionsListingScope.key && held.result.etag === frame.base
      ? applyListingChange(held.result.page, frame) : null;
    if (!held || !change || typeof frame.etag !== "string") {
      this.readListingNews();
      return;
    }
    const result = { etag: frame.etag, page: change.page, deviceCanSend: held.result.deviceCanSend };
    this.ingestSessionSummaries(change.rows, this.state.nextStateIngressSequence());
    this.rememberSessionPage(sessionListingPageKey(held.asked, null), result);
    this.installFirstPage({ ...held, result });
    if (!held.scope.query && !held.scope.project && !held.scope.pinned.length && held.scope.includeLive) {
      this.copies.schedule(change.page.sessions);
    }
    this.owner.adoptSessionConfiguration(change.rows.find((row) => row.path === this.chat.path)?.sessionModel);
    const { projects } = change.page;
    if (projects && projects !== held.result.page.projects) this.store.getState().setSessionProjects(projects);
    this.pinKeptRows();
  }

  /** The listing changed and the daemon cannot say how. */
  readListingNews(etag?: unknown): void {
    if (this.readingListing()) return;
    const held = this.firstPage?.result.etag ?? null;
    if (held !== null && held === etag) return;
    if (held !== null && held === this.refusedEtag) {
      // Reading it brought the same page again. Something between here and the
      // daemon alters its name, and asking at once would never end.
      this.listingOwed = true;
      this.feed.scheduleSessionsPoll();
      return;
    }
    this.refusedEtag = held;
    void this.refreshSessions();
  }

  /** Load one older page, appending by path to avoid repeats from pinned/live inclusions. */
  async loadMoreSessions(): Promise<void> {
    const lifetime = this.sessionsListingLifetime;
    if (!this.isSessionListingLifetimeCurrent(lifetime)) return;
    const scope = this.sessionsListingScope;
    const state = this.store.getState();
    const cursor = state.sessionsNextCursor;
    if (!cursor || state.sessionsScope !== scope.key || state.sessionsLoadingMore) return;

    const pageKey = sessionListingPageKey(scope, cursor);
    const generation = this.sessionsListingGeneration;
    const isCurrent = () => this.isSessionListingLifetimeCurrent(lifetime)
      && this.sessionsListingGeneration === generation && this.sessionsListingScope.key === scope.key;
    this.store.getState().setSessionsLoadingMore(true);
    if (!isCurrent()) return;
    const run = (async () => {
      try {
        const modelBefore = this.store.getState().sessionModel;
        const modelGeneration = this.chat.generation;
        const result = await this.fetchSessionListingPage(scope, cursor);
        const current = this.store.getState();
        if (!isCurrent()
          || current.sessionsScope !== scope.key
          || current.sessionsNextCursor !== cursor) return;
        const sessions = result.page.sessions;
        current.appendSessionPage(sessions, result.page.nextCursor, scope.key);
        if (!isCurrent()) return;
        if (modelGeneration === this.chat.generation && current.sessionModel === modelBefore) {
          this.owner.adoptSessionConfiguration(sessions.find(row => row.path === this.chat.path)?.sessionModel);
        }
        if (result.page.projects) current.setSessionProjects(result.page.projects);
        if (!isCurrent()) return;
        this.store.getState().setError(null);
      } finally {
        const current = this.store.getState();
        if (isCurrent() && current.sessionsScope === scope.key
          && current.sessionsNextCursor === cursor
          && current.sessionsLoadingMore) {
          current.setSessionsLoadingMore(false);
        }
      }
    })();
    await this.trackListingRead(pageKey, generation, run);
  }

  private async fetchSessionListingPage(
    scope: SessionListingScope,
    cursor: string | null,
    options: {
      limit?: number;
      signal?: AbortSignal;
      isCurrent?: () => boolean;
      cache?: Map<string, CachedSessionListingPage>;
    } = {},
  ): Promise<CachedSessionListingPage> {
    const lifetime = this.sessionsListingLifetime;
    const isCurrent = () => this.isSessionListingLifetimeCurrent(lifetime)
      && !options.signal?.aborted && (options.isCurrent?.() ?? true);
    const limit = options.limit ?? SESSION_PAGE_SIZE;
    const key = sessionListingPageKey(scope, cursor, limit);
    const cache = options.cache ?? this.sessionsPageCache;
    const cached = cache.get(key);
    const ingressSequence = this.state.nextStateIngressSequence();
    const query = new URLSearchParams({ limit: String(limit), live: String(scope.includeLive) });
    if (scope.query) query.set("q", scope.query);
    if (scope.project) query.set("project", scope.project);
    for (const path of scope.pinned) query.append("pinned", path);
    if (cursor) query.set("cursor", cursor);
    const headers = new Headers();
    if (cached?.etag) headers.set("If-None-Match", cached.etag);
    const response = await this.http.fetchAuthed("/api/sessions?" + query.toString(), { headers, signal: options.signal });
    const allowed = response.headers.get("X-Pulse-Can-Send");
    const deviceCanSend = allowed === null ? undefined : allowed === "true";
    if (response.status === 304) {
      if (!cached) throw new Error("Session listing returned 304 without a cached page");
      const result = cached.deviceCanSend === deviceCanSend ? cached : { ...cached, deviceCanSend };
      if (isCurrent()) this.rememberSessionPage(key, result, cache);
      return result;
    }
    const body = await readJsonResponse(response);
    if (!response.ok) {
      const message = isJsonObject(body) && typeof body.error === "string" ? body.error : "HTTP " + response.status;
      throw new Error(message);
    }
    if (isJsonObject(body) && body.ok === false) {
      throw new Error(typeof body.error === "string" ? body.error : "Session listing failed");
    }
    // A malformed successful response is not evidence of an empty archive or
    // the last page. Check every row identity before any authority ingestion:
    // a bad later row must not leave earlier rows partially reconciled.
    if (!isJsonObject(body) || !Array.isArray(body.sessions)
      || !body.sessions.every((row) => isJsonObject(row) && typeof row.path === "string")
      || (body.nextCursor !== undefined && body.nextCursor !== null
        && typeof body.nextCursor !== "string")) {
      throw new Error("Invalid session listing response");
    }
    const data = body;
    const page: OmpSessionListingPage = {
      sessions: Array.isArray(data.sessions) ? data.sessions as OmpSessionSummary[] : [],
      nextCursor: typeof data.nextCursor === "string" ? data.nextCursor : null,
      projects: Array.isArray(data.projects) ? data.projects as OmpSessionListingPage["projects"] : undefined,
    };
    const result = { etag: response.headers.get("ETag"), page, deviceCanSend };
    if (isCurrent()) {
      this.ingestSessionSummaries(page.sessions, ingressSequence, lifetime, isCurrent);
      if (isCurrent()) this.rememberSessionPage(key, result, cache);
    }
    return result;
  }

  private isSessionListingLifetimeCurrent(lifetime: number): boolean {
    return !this.chat.disposed && this.sessionsListingLifetime === lifetime;
  }

  private ingestSessionSummaries(
    sessions: readonly OmpSessionSummary[],
    ingressSequence: number,
    lifetime = this.sessionsListingLifetime,
    requestIsCurrent: () => boolean = () => true,
  ): void {
    const isCurrent = () => this.isSessionListingLifetimeCurrent(lifetime) && requestIsCurrent();
    let pending: OmpSessionSummary[] = [];
    const prepare = (session: OmpSessionSummary): SessionStateEvidence => ({
      path: session.path, evidence: this.state.sessionStateEvidence(session),
    });
    const flush = () => {
      if (pending.length === 0 || !isCurrent()) return;
      // Normalize immediately before each reducer step, preserving the order of
      // receipt/authority clock reads even when this passive run is large.
      const entries = function*() { for (const session of pending) yield prepare(session); };
      this.store.getState().reconcileSessionStates(entries(), ingressSequence);
      pending = [];
    };
    for (const session of sessions) {
      if (!isCurrent()) return;
      // Active idle rows commit streaming output immediately. Keep that boundary
      // observable to imperative store subscribers; only passive rows batch.
      if (session.path === this.chat.path || session.path === this.store.getState().sessionPath) {
        flush();
        if (!isCurrent()) return;
        this.state.reconcileSessionState(session.path, session, ingressSequence, isCurrent);
      } else {
        pending.push(session);
      }
    }
    flush();
  }

  private rememberSessionPage(
    key: string,
    page: CachedSessionListingPage,
    cache = this.sessionsPageCache,
  ): void {
    cache.delete(key);
    cache.set(key, page);
    while (cache.size > MAX_CACHED_SESSION_PAGES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  /** Listing refresh that reports failures without throwing at every caller. */
  async refreshSessions(): Promise<void> {
    const sessionGeneration = this.chat.generation;
    const refreshGeneration = this.sessionsRefreshGeneration;
    const request = this.loadSessions();
    // loadSessions advances its generation synchronously, or reuses the current
    // request. Capture after invoking it so both observers share the same owner.
    const listingGeneration = this.sessionsListingGeneration;
    try {
      await request;
    } catch (error) {
      // Polling/reconnect reads can reject after navigation, disposal or a
      // newer listing has succeeded. Retiring their observer must not turn that
      // old failure into the new screen's error. Direct callers still reject.
      if (this.chat.disposed || this.chat.generation !== sessionGeneration
        || this.sessionsRefreshGeneration !== refreshGeneration
        || this.sessionsListingGeneration !== listingGeneration) return;
      this.store
        .getState()
        .setError(errorMessage(error, "Couldn’t load chats"));
    }
  }
}
