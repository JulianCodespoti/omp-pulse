import type { OmpHistoryPage } from "../domain/protocol";
import { clearTimelineMarkers, timelineMarkers } from "../domain/timeline";
import { noticeText, track, type Fields } from "../platform/telemetry";
import type { ChatSocket } from "./chat-socket";
import { errorMessage } from "./daemon-requests";
import type { ExtensionSurfaces } from "./extension-surfaces";
import type { HistoryOpening, OpeningHistoryPage } from "./history-opening";
import { HISTORY_PAGE, normalizeOffset, type HistoryWindow } from "./history-window";
import type { OmpStoreApi } from "./omp-store";
import type { OpenChat } from "./open-chat";
import type { OwnerState } from "./owner-state";
import { addMarkers } from "./session-markers";

/** Floor between forward catch-ups, so bursts of poll frames cost one fetch. */
const CATCH_UP_COOLDOWN_MS = 1_500;
/** Forward pages (200 entries each) read to close a gap; past them the tail is seeded afresh. */
const CATCH_UP_PAGES = 5;

export interface HistoryRecoveryOptions {
  store: OmpStoreApi;
  chat: OpenChat;
  pages: HistoryWindow;
  opening: HistoryOpening;
  owner: OwnerState;
  extensions: ExtensionSurfaces;
  socket: ChatSocket;
}

/**
 * Reading what the open chat's socket may have missed: after a reconnect, a
 * `resync` or `poll`, a return to the app, or a move to another branch.
 *
 * What is missing is a debt that only a successful read settles. A frame that
 * tells of a loss is put off, never dropped, and a hidden page owes until it is
 * shown again.
 */
export class HistoryRecovery {
  private readonly store: OmpStoreApi;
  private readonly chat: OpenChat;
  private readonly pages: HistoryWindow;
  private readonly opening: HistoryOpening;
  private readonly owner: OwnerState;
  private readonly extensions: ExtensionSurfaces;
  private readonly socket: ChatSocket;
  private catchUpInFlight: AbortController | null = null;
  private lastCatchUpAt = 0;
  /**
   * A `resync` or `poll` that could not run yet: another catch-up was in
   * flight (its page may predate what the frame reports) or the cooldown was
   * on. Both frames mean the socket lost something only a fetch restores, and
   * refusing one used to DROP it: a resync that met an in-flight catch-up left
   * that older page's "running" standing after the turn had ended, and a poll
   * inside the cooldown left the jumped-over entries missing until some
   * unrelated catch-up happened to run. Deferred now, never dropped.
   */
  private catchUpOwed: "resync" | "poll" | null = null;
  private catchUpTimer: number | null = null;
  // Missed history remains pending until a successful read covers its version:
  // healthy socket heartbeats do not prove a failed resync recovered anything.
  resyncPending = false;
  private resyncVersion = 0;
  /** One automatic retry per recovery burst; exhaustion keeps the error/debt. */
  private resyncRetryUsed = false;

  constructor({ store, chat, pages, opening, owner, extensions, socket }: HistoryRecoveryOptions) {
    this.store = store;
    this.chat = chat;
    this.pages = pages;
    this.opening = opening;
    this.owner = owner;
    this.extensions = extensions;
    this.socket = socket;
  }

  /** Another chat is opened, or none: what was owed there is not owed here. */
  reset(): void {
    this.cancelOwedCatchUp();
    // Recovery belongs to a conversation, not the lifetime of the controller.
    // A hung request from the previous chat must not block this one.
    this.catchUpInFlight?.abort();
    this.catchUpInFlight = null;
    this.lastCatchUpAt = 0;
  }

  /** A person, the network or the computer gave a new reason to try: one failure may be retried again. */
  allowRetry(): void {
    this.resyncRetryUsed = false;
  }

  /** The next catch-up need not wait out the last one's cooldown. */
  skipCooldown(): void {
    this.lastCatchUpAt = 0;
  }

  /** The page is hidden: it may miss anything from now on, and reads it when it is shown. */
  owe(): void {
    this.resyncPending = true;
    this.resyncVersion++;
  }

  /** Nothing is read for a page nobody sees. What is owed stays owed. */
  pause(): void {
    if (this.catchUpTimer !== null) window.clearTimeout(this.catchUpTimer);
    this.catchUpTimer = null;
  }

  /** Read what was missed, and dial again once the computer has answered: that proves it can be reached. */
  recover(reason: string): void {
    void this.catchUpWithResult(reason).then((recovered) => {
      if (recovered) this.socket.reviveSocket(false, true);
    });
  }

  /** The first page is on screen; what that leaves owed is read now. `isJoined`: it follows the rows kept on this device. */
  afterFirstPage(opening: OpeningHistoryPage, page: OmpHistoryPage, isJoined: boolean): void {
    // A resync/restore can arrive before this older initial snapshot. Defer
    // until the bundle's remaining state/cursors have also been applied.
    void Promise.resolve().then(() => {
      if (!this.chat.isCurrent(opening.generation, opening.path)) return;
      const owed = this.catchUpOwed;
      this.catchUpOwed = null;
      if (!isJoined) void this.closeGap(page);
      else if (owed) void this.catchUp(owed);
    });
  }

  /**
   * The conversation went on from an earlier point, told by a line the socket
   * brought. The rows it left are gone already; the tail says what holds now.
   */
  branchLeft(): void {
    const { generation, path } = this.chat;
    void this.reloadBranch(true).then((isNewest) => {
      // What follows the reader's rows is read from their end.
      if (!isNewest && path && this.chat.isCurrent(generation, path)) void this.catchUp("gap");
    });
  }

  /**
   * Read the tail again after an in-place tree move. Which rows the move left
   * behind follows from the file's newest line, so the page brings that line;
   * what the abandoned turns said of the model, plan and context is forgotten
   * and taken from the tail as well. False when the rows held are not the
   * newest: the read failed or, with `keepsPlace`, the reader is among rows
   * too far up for the new ones to join.
   */
  async reloadBranch(keepsPlace = false, signal?: AbortSignal): Promise<boolean> {
    const sessionPath = this.chat.path;
    if (!sessionPath) return false;
    const gen = this.chat.generation;
    const resyncVersion = this.resyncVersion;
    track("history", { read: "branch" });
    const modelBefore = this.store.getState().sessionModel;
    try {
      let page = await this.pages.fetchHistory(sessionPath, { limit: HISTORY_PAGE }, signal);
      if (signal?.aborted || !this.chat.isCurrent(gen, sessionPath)) return false;
      if (keepsPlace && !this.pages.awaitsNewest() && this.pages.staysWithNewest()) {
        page = await this.pages.pageAtStreamedReply(page, signal);
        if (signal?.aborted || !this.chat.isCurrent(gen, sessionPath)) return false;
      }
      this.owner.leaveBranch(modelBefore);
      const markers = timelineMarkers(0);
      clearTimelineMarkers();
      // Where the reader is now: he can have started to scroll while the page was on its way.
      const isNewest = this.pages.takeTail(page) || (!keepsPlace || this.pages.staysWithNewest()) && this.pages.takeTail(page, true);
      // The page has brought its own. Those above it go with the rows they stand between.
      const { lines, abandoned } = this.store.getState().transcript, held = new Set(lines.map(({ id }) => id));
      addMarkers(this.store, markers.filter(({ entryId }) => entryId !== undefined && held.has(entryId) && !abandoned.has(entryId)));
      this.store.getState().setError(null);
      this.store.getState().setStaleHistory(null);
      if (isNewest && resyncVersion === this.resyncVersion) {
        this.resyncPending = false;
        this.resyncRetryUsed = false;
      }
      this.socket.recordSuccess();
      this.pages.persistCurrentTail(sessionPath);
      void this.owner.seedQueuedMessages(gen, sessionPath, false);
      return isNewest;
    } catch (error) {
      if (!signal?.aborted && this.chat.isCurrent(gen, sessionPath))
        this.store.getState().setError(errorMessage(error, "Couldn’t refresh this chat"));
      return false;
    }
  }

  /**
   * Forward catch-up: ask only for what landed after the bytes we already have
   * (src/server/http.rs:758-803, `after` branch). Used on reconnect, on `poll`, on
   * `resync` and when the tab becomes visible — all the cases where the socket
   * may have missed appends. Refetching the tail instead would re-download
   * what we hold and would clobber pages the user scrolled up to.
   */
  async catchUp(reason: string): Promise<void> {
    await this.catchUpWithResult(reason);
  }

  /**
   * The newest page starts past the rows held. What lies between is read when
   * that takes one page. Otherwise a reader at the end gets the newest page at
   * once, and one who scrolls among the rows above keeps them.
   */
  async closeGap(newest: OmpHistoryPage): Promise<void> {
    const { generation, path } = this.chat;
    const isClosed = await this.catchUpWithResult("gap", newest);
    if (isClosed !== false || !path || !this.chat.isCurrent(generation, path) || this.catchUpInFlight) return;
    // After a failed read we can still show a reconnect's newer tail. A
    // deferred read has not tried yet and must resume from the held id.
    const { heard, to } = this.store.getState().transcript;
    if (heard <= to || (newest.endOffset ?? 0) <= to) return;
    if (!this.pages.staysWithNewest()) return this.store.getState().apply({ type: "behind" });
    if (this.pages.awaitsNewest()) this.useGapTail(path, newest);
  }

  private useGapTail(path: string, page: OmpHistoryPage): void {
    this.pages.takeTail(page, true);
    this.pages.persistCurrentTail(path);
  }

  /** True for a completed read, false if it fell short, null if deferred or superseded. */
  async catchUpWithResult(reason: string, gapTail?: OmpHistoryPage): Promise<boolean | null> {
    const maxPages = gapTail ? 1 : CATCH_UP_PAGES;
    const sessionPath = this.chat.path;
    if (!sessionPath) return null;
    // The old network can deliver headers and no body. Waiting for its
    // deadline left the phone behind even on a healthy new socket when its
    // first bundle missed our last line. Keep the debt, not the old read.
    if (reason === "online" && this.catchUpInFlight) {
      this.catchUpInFlight.abort();
      this.catchUpInFlight = null;
      this.owe();
    }
    const owes = reason === "resync" ? "resync" : reason === "poll" || reason === "gap" ? "poll" : null;
    if (owes) {
      this.resyncPending = true;
      this.resyncVersion++;
    }
    if (document.visibilityState === "hidden") {
      track("sync", { why: reason, skipped: "hidden" });
      return null;
    }
    if (this.catchUpInFlight) {
      // The running fetch may predate what this frame reports: run once more
      // when it lands. A resync outranks a poll.
      if (owes && this.catchUpOwed !== "resync") this.catchUpOwed = owes;
      track("sync", { why: reason, skipped: "one running" });
      return null;
    }
    const opening = this.opening.openingHistory;
    if (opening && opening.generation === this.chat.generation && !opening.pageApplied) {
      if (owes && this.catchUpOwed !== "resync") this.catchUpOwed = owes;
      track("sync", { why: reason, skipped: "still opening" });
      // Retry and Reload are the reader asking for the page that never came;
      // its one automatic read has already failed.
      if (reason === "manual" || reason === "changed") {
        opening.fallbackStarted = false;
        this.opening.startInitialHistoryFallback(opening);
        this.socket.reviveSocket(false, true);
      }
      return null;
    }
    const now = Date.now();
    const cooldown = CATCH_UP_COOLDOWN_MS - (now - this.lastCatchUpAt);
    if (cooldown > 0) {
      // Coalesce a burst into this trailing fetch; never drop it.
      if (owes && this.catchUpTimer === null) {
        const timer = window.setTimeout(() => {
          if (this.catchUpTimer !== timer) return;
          this.catchUpTimer = null;
          void this.catchUpWithResult(owes);
        }, cooldown);
        this.catchUpTimer = timer;
      }
      track("sync", { why: reason, skipped: "too soon", retry: owes !== null });
      return null;
    }
    // Cancel scheduling, not the recovery debt. Only a successful page can
    // settle it, and a hint arriving during this read belongs to a newer version.
    if (this.catchUpTimer !== null) window.clearTimeout(this.catchUpTimer);
    this.catchUpTimer = null;
    this.catchUpOwed = null;
    const recovering = this.resyncPending;
    const resyncVersion = this.resyncVersion;
    const gen = this.chat.generation;
    this.lastCatchUpAt = now;
    const { signal } = this.catchUpInFlight = new AbortController();
    const current = () => !signal.aborted && this.chat.isCurrent(gen, sessionPath);
    const began = performance.now();
    const note: Fields = { why: reason, result: "superseded" };
    const reread = async (keepsPlace = false) => {
      const isNewest = await this.reloadBranch(keepsPlace, signal);
      signal.throwIfAborted();
      if (isNewest || !keepsPlace) note.result = "reloaded";
      return isNewest;
    };
    try {
      const { to: offset, lines } = this.store.getState().transcript;
      const newest = lines.at(-1);
      note.after = offset;
      const takeSurfaces = this.extensions.beginRead(sessionPath);
      let page = await this.pages.fetchHistory(sessionPath, newest ? { after: offset, id: newest.id, feedback: true } : { limit: HISTORY_PAGE, feedback: true }, signal);
      if (!current()) return null;
      // A resync while this read was in flight invalidates the bundle as
      // well. The owed read must start at the last joined id: the skipped
      // pages can include the only evidence of an interrupted send.
      if (gapTail && resyncVersion !== this.resyncVersion) return false;
      if (page.lost) return await reread();
      const from = page.from ?? offset;
      // One full page is not the whole gap. Stopping there left the chat at an
      // old point, looking finished, until the next message was written. Nor is
      // it closed while a line heard of meanwhile lies past what was read. Read
      // it all before merging: the branch is judged from its newest entry.
      const entries = [...(page.entries ?? [])];
      let reached = normalizeOffset(page.endOffset) ?? offset;
      let more = page.more === true;
      for (let pages = 1; newest && pages < maxPages && (more || this.store.getState().transcript.heard > reached); pages++) {
        note.pages = pages + 1;
        page = await this.pages.fetchHistory(sessionPath, { after: reached, id: entries.at(-1)?.id ?? newest.id, feedback: true }, signal);
        if (!current()) return null;
        if (page.lost) return await reread();
        entries.push(...(page.entries ?? []));
        more = page.more === true;
        const end = normalizeOffset(page.endOffset) ?? reached;
        if (end <= reached) break;
        reached = end;
      }
      // Too far to read it all. A reader at the end wants the end; one who is
      // elsewhere keeps his rows, and reads on from them when he gets there.
      // Decide before taking the page: its bottom is not the end of the chat.
      if (more && this.pages.staysWithNewest()) {
        // Compare the tail with the end of the page the daemon read after
        // our last id, not the old offset from before it pruned tool output.
        // If even this page overtook the tail, ask again for the current one.
        if (gapTail && this.pages.awaitsNewest() && (gapTail.endOffset ?? 0) >= reached && this.store.getState().transcript.lines.at(-1) === newest) {
          this.useGapTail(sessionPath, gapTail);
          note.result = "reloaded";
          return true;
        }
        if (await reread(true)) return true;
        if (!current()) return null;
        // A reader who moved to a saved row can read on from the partial
        // page. At the live end it would hide the very reply being read,
        // and report success despite the failed request for the tail.
        if (this.pages.staysWithNewest()) {
          this.resyncPending = true;
          this.retryResync(gen, sessionPath);
          note.result = "failed";
          return false;
        }
      }
      takeSurfaces(page);
      // Set the pending/complete branch contract before inspecting page receipts.
      this.owner.adoptHistoryConfiguration(page);
      const configured = page.sessionModel !== undefined;
      // The page snapshot was reconciled by `fetchHistory` at request time; do
      // not reapply a delayed response as fresh evidence here.
      if (!newest) this.pages.takeTail(page);
      else if (!this.pages.takePage(entries, { from, to: reached, after: newest.id, more }, { configured })) {
        note.result = "reloaded";
        return false;
      }
      this.store.getState().setError(null);
      this.store.getState().setStaleHistory(null);
      if (resyncVersion === this.resyncVersion) this.resyncPending = false;
      this.resyncRetryUsed = false;
      this.socket.recordSuccess();
      if (entries.length > 0) this.pages.persistCurrentTail(sessionPath);
      note.result = "done";
      note.entries = entries.length;
      note.end = reached;
      return true;
    } catch (error) {
      if (!current()) return null;
      note.result = "failed";
      note.error = noticeText(errorMessage(error, ""));
      const ejected = this.socket.recordFailure();
      if (ejected) return false;
      this.store
        .getState()
        .setError(errorMessage(error, "Couldn’t refresh this chat"));
      if (recovering && this.resyncPending) this.retryResync(gen, sessionPath);
      return false;
    } finally {
      note.ms = Math.round(performance.now() - began);
      track("sync", note);
      if (current()) {
        this.catchUpInFlight = null;
        const owed = this.catchUpOwed;
        this.catchUpOwed = null;
        if (owed) void this.catchUpWithResult(owed);
      }
    }
  }

  // A healthy OPEN socket may keep heartbeating forever after this failed
  // read. Retry actual missing-history recovery once, not generic requests.
  // The same timer is canceled on hide/close/dispose, leaving truthful debt
  // for an explicit restore, fresh daemon hint or manual retry after exhaustion.
  private retryResync(gen: number, sessionPath: string): void {
    if (this.resyncRetryUsed || this.store.getState().authRejected || document.visibilityState === "hidden" || this.catchUpTimer !== null) return;
    this.resyncRetryUsed = true;
    const timer = window.setTimeout(() => {
      if (this.catchUpTimer !== timer) return;
      this.catchUpTimer = null;
      if (!this.chat.isCurrent(gen, sessionPath)) return;
      void this.catchUpWithResult("resync");
    }, CATCH_UP_COOLDOWN_MS);
    this.catchUpTimer = timer;
  }

  private cancelOwedCatchUp(): void {
    if (this.catchUpTimer !== null) window.clearTimeout(this.catchUpTimer);
    this.catchUpTimer = null;
    this.catchUpOwed = null;
    this.resyncPending = false;
    this.resyncVersion++;
    this.resyncRetryUsed = false;
  }

  /** At once, whatever was read just before. "changed": something Pulse did to the chat calls for it, and nobody asked. */
  async reloadHistory(why: "manual" | "changed" = "manual"): Promise<void> {
    this.resyncRetryUsed = false;
    this.lastCatchUpAt = 0;
    await this.catchUp(why);
  }
}
