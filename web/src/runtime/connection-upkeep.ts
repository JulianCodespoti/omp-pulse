import { getPerformance, subscribePerformance } from "../platform/performance";
import { STALE_SOCKET_MS, type ChatSocket } from "./chat-socket";
import type { DurableSends } from "./durable-sends";
import type { HistoryOpening } from "./history-opening";
import type { HistoryRecovery } from "./history-recovery";
import { getLinkState, subscribeLink } from "./link-state";
import type { ListingSocket } from "./listing-socket";
import type { LiveReply } from "./live-reply";
import type { OmpStoreApi } from "./omp-store";
import type { OpenChat } from "./open-chat";
import type { OwnerState } from "./owner-state";
import type { PromptTiming } from "./prompt-timing";
import type { SessionListing } from "./session-listing";
import { startVisibleInterval } from "./visible-interval";

/** A real background suspend can leave Android's OPEN socket half-alive. */
const FOREGROUND_REVALIDATE_MS = 3_000;

export interface ConnectionUpkeepOptions {
  store: OmpStoreApi;
  chat: OpenChat;
  timing: PromptTiming;
  owner: OwnerState;
  sends: DurableSends;
  live: LiveReply;
  opening: HistoryOpening;
  recovery: HistoryRecovery;
  socket: ChatSocket;
  listing: SessionListing;
  feed: ListingSocket;
}

/**
 * What the page and the network do to the connections: the app hidden and shown
 * again, the network gone and back, the computer answering again, the data
 * setting changed, and a one-second ticker for what none of these announces.
 * It decides when; each unit knows what it has to do then.
 */
export class ConnectionUpkeep {
  private readonly store: OmpStoreApi;
  private readonly chat: OpenChat;
  private readonly timing: PromptTiming;
  private readonly owner: OwnerState;
  private readonly sends: DurableSends;
  private readonly live: LiveReply;
  private readonly opening: HistoryOpening;
  private readonly recovery: HistoryRecovery;
  private readonly socket: ChatSocket;
  private readonly listing: SessionListing;
  private readonly feed: ListingSocket;
  private unsubscribeLink: (() => void) | null = null;
  private unsubscribePerformance: (() => void) | null = null;
  private performanceTimer: ReturnType<typeof setTimeout> | null = null;
  private offlineTicker: (() => void) | null = null;
  private visibilityBound = false;
  private hiddenAt: number | null = null;
  private networkChangedWhileHidden = false;
  private revalidatedWhileHidden = false;
  private stopTiming?: () => void;

  constructor(options: ConnectionUpkeepOptions) {
    this.store = options.store;
    this.chat = options.chat;
    this.timing = options.timing;
    this.owner = options.owner;
    this.sends = options.sends;
    this.live = options.live;
    this.opening = options.opening;
    this.recovery = options.recovery;
    this.socket = options.socket;
    this.listing = options.listing;
    this.feed = options.feed;
  }

  private readonly onVisible = () => {
    this.timing.view(this.chat.path);
    if (document.visibilityState === "hidden") {
      if (this.hiddenAt === null) {
        this.hiddenAt = Date.now();
        this.networkChangedWhileHidden = false;
        this.revalidatedWhileHidden = false;
      }
      this.live.hide();
      this.socket.reportVisibility();
      if (this.chat.path) this.recovery.owe();
      this.feed.pause();
      void this.listing.saveFirstPage(false);
      this.recovery.pause();
      return;
    }
    this.recovery.allowRetry();
    void this.sends.maintainLocalPendingSends();
    const hiddenAt = this.hiddenAt;
    const hiddenForMs = hiddenAt === null ? 0 : Date.now() - hiddenAt;
    const networkChanged = this.networkChangedWhileHidden;
    const revalidatedWhileHidden = this.revalidatedWhileHidden;
    this.hiddenAt = null;
    this.networkChangedWhileHidden = false;
    this.revalidatedWhileHidden = false;

    this.socket.syncOffline();
    this.live.flushHiddenStreamNow();
    void this.sends.flushQueue();
    // Turns of other chats can have ended since.
    void this.sends.reconcileReceipts();
    // Focus alone also comes here, with the socket still up.
    if (this.listing.listingOwed || !this.feed.isSessionsSocketOpen()) void this.listing.refreshSessions();

    const stale =
      this.chat.path !== null &&
      Date.now() - this.socket.lastFrameAt >= STALE_SOCKET_MS;
    const forceReconnect =
      stale ||
      (!revalidatedWhileHidden &&
        (hiddenForMs >= FOREGROUND_REVALIDATE_MS || networkChanged));
    this.feed.resume(forceReconnect);
    if (forceReconnect) {
      this.socket.cancelReconnect();
      this.recovery.skipCooldown();
    }
    // A short app switch is harmless; longer hides and network changes can
    // leave a readyState-OPEN socket that will never deliver another frame.
    // Foreground recovery gets one attempt even after the five-failure gate.
    this.socket.reviveSocket(forceReconnect, true);
    // WHY after: said on a socket that was about to be replaced, the daemon
    // brought it all that the page had missed, and ordered it to fetch the rest,
    // for nobody to read. The daemon counts the new one as visible already.
    this.socket.reportVisibility();
    this.recovery.recover(
      this.recovery.resyncPending ? "resync" : forceReconnect ? "visible-resume" : "visible",
    );
  };
  private readonly onOnline = () => {
    this.recovery.allowRetry();
    if (document.visibilityState === "hidden")
      this.revalidatedWhileHidden = true;
    this.socket.syncOffline();
    void this.sends.flushQueue();
    this.socket.cancelReconnect();
    this.recovery.skipCooldown();
    this.socket.reviveSocket(true, true);
    this.recovery.recover("online");
    void this.listing.refreshSessions();
    this.feed.connectSessionsSocket(true);
  };
  private readonly onOffline = () => {
    if (document.visibilityState === "hidden")
      this.networkChangedWhileHidden = true;
    this.socket.syncOffline();
    this.opening.fallBack();
  };

  bindVisibility(): void {
    if (this.visibilityBound) return;
    this.visibilityBound = true;
    this.stopTiming = this.sends.watchTiming();
    document.addEventListener("visibilitychange", this.onVisible);
    window.addEventListener("focus", this.onVisible);
    window.addEventListener("online", this.onOnline);
    window.addEventListener("offline", this.onOffline);
    window.addEventListener("omp-network-changed", this.onOnline);
    // The computer answering again is the moment to dial, not the end of a
    // backoff that can run to 30 s. Only the turn to `live` counts:
    // `reportChatSocket` notifies listeners too.
    let previousKind = getLinkState().kind;
    this.unsubscribeLink = subscribeLink(() => {
      const kind = getLinkState().kind;
      const was = previousKind;
      previousKind = kind;
      if (was === "live" || kind !== "live") return;
      if (this.chat.path && !this.socket.socketOpen()) this.socket.reviveSocket(false, true);
      this.feed.connectSessionsSocket();
    });
    // A change in Settings → Performance reaches the open chat now, not at its next reconnect.
    // An automatic link change (2g ↔ 3g flapping on a marginal cellular edge) is debounced so
    // transient signal drops do not trigger WebSocket reconnect + catch-up storms.
    this.unsubscribePerformance = subscribePerformance(() => {
      if (this.performanceTimer !== null) {
        clearTimeout(this.performanceTimer);
        this.performanceTimer = null;
      }
      const perf = getPerformance();
      if (!this.chat.path || perf.profile.lean === this.socket.socketLean) return;
      const apply = () => {
        this.performanceTimer = null;
        if (!this.chat.path || getPerformance().profile.lean === this.socket.socketLean) return;
        this.recovery.skipCooldown();
        this.socket.reviveSocket(true, true);
        void this.recovery.catchUpWithResult("performance");
      };
      if (perf.source === "connection") {
        this.performanceTimer = setTimeout(apply, 10_000);
      } else {
        apply();
      }
    });
  }

  unbindVisibility(): void {
    if (!this.visibilityBound) return;
    this.visibilityBound = false;
    this.stopTiming?.();
    this.stopTiming = undefined;
    this.unsubscribeLink?.();
    this.unsubscribeLink = null;
    this.unsubscribePerformance?.();
    this.unsubscribePerformance = null;
    if (this.performanceTimer !== null) {
      clearTimeout(this.performanceTimer);
      this.performanceTimer = null;
    }
    document.removeEventListener("visibilitychange", this.onVisible);
    window.removeEventListener("focus", this.onVisible);
    window.removeEventListener("online", this.onOnline);
    window.removeEventListener("offline", this.onOffline);
    window.removeEventListener("omp-network-changed", this.onOnline);
  }

  startOfflineTicker(): void {
    if (this.offlineTicker) return;
    let tick = 0;
    this.offlineTicker = startVisibleInterval(() => {
      tick += 1;
      this.timing.expire();
      void this.sends.maintainLocalPendingSends();
      const offline = this.socket.platformOffline() && !this.socket.socketOpen();
      if (!offline) this.sends.checkReceipts(tick);
      // A prompt whose dispatch hit a transient failure goes back to `saved`
      // and nothing retried it while the socket stayed open: it sat queued
      // until an unrelated resume or the next send. Retry on a slow cadence.
      if (tick % 5 === 0) this.sends.flushSaved();
      if (!this.chat.path) return;
      // Continue the daemon's bounded fold even in a quiet chat; the listing
      // is not polled here. Reuse catch-up's single-flight and generation fences.
      if (this.owner.configurationPending && !offline && tick % 5 === 0) void this.recovery.catchUp("metadata");
      const conn = this.store.getState().connection;
      if (offline && conn !== "offline") {
        this.store.getState().setConnection("offline");
        this.store.getState().setOffline(true);
      } else if (!offline && conn === "offline") {
        this.store.getState().setOffline(false);
        this.store.getState().setConnection(this.socket.socketOpen() ? "open" : "reconnecting");
        this.socket.reviveSocket();
      }
    }, 1000);
  }

  stopOfflineTicker(): void {
    this.offlineTicker?.();
    this.offlineTicker = null;
  }
}
