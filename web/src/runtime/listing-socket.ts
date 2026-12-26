import type { JsonObject } from "../domain/protocol";
import { getPerformance } from "../platform/performance";
import { STALE_SOCKET_MS } from "./chat-socket";
import type { DaemonRequests } from "./daemon-requests";
import { DAEMON_SWAP, probeLink, reportLinkOk } from "./link-state";
import type { NotificationInbox } from "./notification-inbox";
import type { OpenChat } from "./open-chat";
import { invalidatePromptConfig } from "./prompt-config";
import { invalidateResourceScopes } from "./resource-cache";
import { CLIENT_PROTOCOL_VERSION, LOADED_RELEASE_ID, type ServerVersion } from "./server-version";
import type { ListingFeed, SessionListing } from "./session-listing";
import type { StateIngress } from "./state-ingress";

/** With `/ws/sessions` down and no list of chats on screen, the listing is polled this many times less often. */
const GLANCE_POLL_SCALE = 3;

export interface ListingSocketOptions {
  chat: OpenChat;
  http: DaemonRequests;
  state: StateIngress;
  version: ServerVersion;
  listing: SessionListing;
  inbox: Pick<NotificationInbox, "changed">;
}

/**
 * The app's one `/ws/sessions` connection, for as long as the app is on screen,
 * and the poll that stands in for it while it is down. It brings changes to the
 * listing, the activity of every chat, and word of what else changed on the
 * computer: omp's settings, resources, the notification inbox.
 */
export class ListingSocket implements ListingFeed {
  private readonly chat: OpenChat;
  private readonly http: DaemonRequests;
  private readonly state: StateIngress;
  private readonly version: ServerVersion;
  private readonly listing: SessionListing;
  private readonly inbox: Pick<NotificationInbox, "changed">;
  private sessionsTimer: number | null = null;
  /** The pending wake-up only checks on a healthy socket; it is not the poll of a missing one. */
  private sessionsPollRelaxed = false;
  /** Lists of chats on screen (see `browseSessions`). */
  private listsOnScreen = 0;
  private sessionsSocket: WebSocket | null = null;
  private sessionsLastFrameAt = 0;
  /** The app was on screen and without a listing socket for a while, so missed what one tells. */
  private sessionsSocketLost = false;
  private sessionsLive = false;
  private sessionsReconnectTimer: number | null = null;
  /** Consecutive sessions-socket closes without a frame; drives the backoff. */
  private sessionsReconnectAttempt = 0;
  private sessionsPollIntervalMs = 3_000;

  constructor({ chat, http, state, version, listing, inbox }: ListingSocketOptions) {
    this.chat = chat;
    this.http = http;
    this.state = state;
    this.version = version;
    this.listing = listing;
    this.inbox = inbox;
  }

  /**
   * Keep the listing current for as long as the app is on screen: the daemon
   * pushes what changes over one socket, and it is polled for only while that
   * socket is down. Every screen uses this one; a list calls `browseSessions`.
   */
  startSessionsPolling(intervalMs: number): void {
    this.stopSessionsPolling();
    this.sessionsPollIntervalMs = intervalMs;
    this.startSessionsLive();
    this.scheduleSessionsPoll();
  }
  stopSessionsPolling(): void {
    this.listing.forgetRefreshes();
    this.pauseSessionsPoll();
    this.stopSessionsLive();
  }

  /** The page is hidden. Nothing dials or polls until `resume`. */
  pause(): void {
    this.pauseSessionsPoll();
    if (this.sessionsReconnectTimer !== null) window.clearTimeout(this.sessionsReconnectTimer);
    this.sessionsReconnectTimer = null;
    // Nobody sees the list now, and each row pushed would wake the phone.
    this.closeSessionsSocket();
  }

  /** The page is shown again, or was focused. */
  resume(forceReconnect: boolean): void {
    if (this.sessionsLive)
      this.connectSessionsSocket(forceReconnect || Date.now() - this.sessionsLastFrameAt >= STALE_SOCKET_MS);
    this.scheduleSessionsPoll();
  }

  /** Tell the daemon which page this phone holds, so it sends the rows that change (src/sessions/index/feed.rs). */
  holdListing(): void {
    const held = this.listing.heldPage(), socket = this.sessionsSocket;
    if (!held || !socket || socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({ ...held, browsing: this.listsOnScreen > 0 }));
  }

  /** A read failed while the socket is well: its wake-up is too far off to try again at. */
  pollSooner(): void {
    if (this.sessionsPollRelaxed) this.scheduleSessionsPoll();
  }

  /**
   * A list of chats is on screen: previews follow each message, where beside
   * an open chat they trail by two seconds to spare the phone that runs the
   * daemon itself. Returns the end of it.
   */
  browseSessions(): () => void {
    if (++this.listsOnScreen === 1) this.browsingChanged();
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      if (--this.listsOnScreen === 0) this.browsingChanged();
    };
  }

  private browsingChanged(): void {
    this.holdListing();
    if (this.sessionsTimer !== null && !this.sessionsPollRelaxed) this.scheduleSessionsPoll();
  }

  scheduleSessionsPoll(): void {
    // The socket pushes every change, and the daemon looks for what has no
    // event with each of its heartbeats, so a healthy one leaves nothing to
    // poll for. A mobile socket can die silently, though: the wake-up is then
    // set for the moment that shows. A fixed poll also kept rescheduling while
    // the page was hidden, so a backgrounded phone listed sessions every 3 s
    // for nobody; the visible resume reschedules.
    if (!this.sessionsLive || this.chat.disposed) return;
    this.pauseSessionsPoll();
    if (document.visibilityState === "hidden") return;
    const delay = this.sessionsPollDelay();
    this.sessionsPollRelaxed = delay > this.sessionsPollInterval();
    const timer = window.setTimeout(() => {
      if (this.sessionsTimer !== timer) return;
      this.sessionsTimer = null;
      if (this.chat.disposed || !this.sessionsLive || document.visibilityState === "hidden") return;
      if (this.listing.listingOwed || !this.isSessionsSocketOpen()) void this.listing.refreshSessions();
      // An existing backoff owns the next dial; polling must not defeat it.
      if (this.sessionsReconnectTimer === null)
        this.connectSessionsSocket(Date.now() - this.sessionsLastFrameAt >= STALE_SOCKET_MS);
      this.scheduleSessionsPoll();
    }, delay);
    this.sessionsTimer = timer;
  }

  /** True when `/ws/sessions` is open and has received a frame recently. */
  public isSessionsSocketOpen(): boolean {
    const socket = this.sessionsSocket;
    return (
      socket !== null &&
      socket.readyState === WebSocket.OPEN &&
      Date.now() - this.sessionsLastFrameAt < STALE_SOCKET_MS
    );
  }

  private sessionsPollDelay(): number {
    const socket = this.sessionsSocket;
    if (this.listing.listingOwed || !socket || socket.readyState !== WebSocket.OPEN) return this.sessionsPollInterval();
    return Math.max(this.sessionsPollInterval(), STALE_SOCKET_MS - (Date.now() - this.sessionsLastFrameAt));
  }

  /** The cadence of a missing socket, stretched on Data saver and beside a chat. */
  private sessionsPollInterval(): number {
    return this.sessionsPollIntervalMs * getPerformance().profile.pollScale * (this.listsOnScreen > 0 ? 1 : GLANCE_POLL_SCALE);
  }

  private pauseSessionsPoll(): void {
    if (this.sessionsTimer !== null) window.clearTimeout(this.sessionsTimer);
    this.sessionsTimer = null;
    this.sessionsPollRelaxed = false;
  }
  private startSessionsLive(): void {
    if (this.sessionsLive) return;
    this.sessionsLive = true;
    this.connectSessionsSocket();
  }
  private stopSessionsLive(): void {
    this.sessionsLive = false;
    this.closeSessionsSocket();
    if (this.sessionsReconnectTimer !== null) {
      window.clearTimeout(this.sessionsReconnectTimer);
      this.sessionsReconnectTimer = null;
    }
    this.sessionsReconnectAttempt = 0;
  }
  private sessionsWsUrl(): string {
    const url = new URL("/ws/sessions", `${this.http.baseUrl}/`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("token", this.http.token);
    url.searchParams.set("releaseId", LOADED_RELEASE_ID);
    url.searchParams.set("protocolVersion", String(CLIENT_PROTOCOL_VERSION));
    return url.toString();
  }

  /** Director looks up a setting that is kept on this device, or changes it, because somebody has asked it to. */
  private async tellSettings(asked: Record<string, unknown>): Promise<void> {
    const { answerAppSettings } = await import("../platform/app-settings");
    const answer = await answerAppSettings(asked);
    if (!answer) return;
    await this.http.fetchAuthed("/api/director/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(answer),
    }).catch(() => undefined);
  }

  connectSessionsSocket(forceReconnect = false): void {
    if (!this.sessionsLive || this.chat.disposed || document.visibilityState === "hidden") return;
    if (forceReconnect && this.sessionsSocket) {
      this.closeSessionsSocket();
      this.sessionsSocketLost = true;
    }
    if (this.sessionsSocket && this.sessionsSocket.readyState <= WebSocket.OPEN)
      return;
    try {
      const socket = new WebSocket(this.sessionsWsUrl());
      socket.binaryType = "arraybuffer";
      this.sessionsSocket = socket;
      this.sessionsLastFrameAt = Date.now();
      // Silence is not an idle snapshot. The daemon's answer to the page named
      // here and stamped activity frames reconcile only state it observed.
      socket.onopen = () => {
        if (this.sessionsSocket !== socket) return;
        this.sessionsLastFrameAt = Date.now();
        this.holdListing();
        // A change of omp's settings can have gone by while there was none.
        if (this.sessionsSocketLost) invalidatePromptConfig();
        this.sessionsSocketLost = false;
      };
      socket.onmessage = (event) => {
        if (this.sessionsSocket !== socket) return;
        reportLinkOk();
        this.sessionsLastFrameAt = Date.now();
        this.sessionsReconnectAttempt = 0;
        try {
          const data = typeof event.data === "string" ? event.data : "";
          const obj = data
            ? (JSON.parse(data) as Record<string, unknown>)
            : null;
          if (obj && obj.type === "hb") {
            this.version.heartbeat(obj as JsonObject);
            this.listing.confirm();
          } else if (obj && obj.type === "listing") {
            this.listing.applyListingFrame(obj as JsonObject);
          } else if (obj && obj.type === "activity" && typeof obj.path === "string") {
            this.state.applyActivity(obj.path, obj.now, obj.at, obj.sessionState);
          } else if (obj && obj.type === "resync") {
            // The daemon cleared this socket's queue, idle `activity` frames
            // included, so a finished turn kept its "Writing…" card in Now.
            // Reconnect requests authoritative state; silence never proves idle.
            void this.listing.refreshSessions();
            this.closeSessionsSocket();
            this.connectSessionsSocket();
          } else if (obj && obj.type === "invalidate" && Array.isArray(obj.scopes)) {
            const scopes = obj.scopes.filter((s): s is string => typeof s === "string");
            if (scopes.length > 0) invalidateResourceScopes(this.http.token, scopes);
            if (scopes.includes("omp:config")) invalidatePromptConfig();
          } else if (obj && obj.type === "app_settings") {
            void this.tellSettings(obj);
          } else if (obj && obj.type === "notification_inbox_changed") {
            // The daemon's inbox changed on this or another device; the
            // snapshot, not the frame, is what the inbox believes.
            this.inbox.changed(obj.daemonId, obj.cursor);
          } else if (obj && obj.type === "sessions") {
            this.listing.readListingNews(obj.etag);
          }
        } catch {
          this.listing.readListingNews();
        }
      };
      socket.onclose = (event) => {
        if (this.sessionsSocket !== socket) return;
        this.sessionsSocket = null;
        if (event.code === DAEMON_SWAP && this.sessionsLive && !this.chat.disposed) {
          this.connectSessionsSocket();
          return;
        }
        this.sessionsSocketLost = true;
        if (this.sessionsLive && !this.chat.disposed) {
          void probeLink();
          this.scheduleSessionsReconnect(1000);
          // The pending wake-up assumed this socket; poll until there is another.
          // Only then: a socket failing every second must not keep resetting it.
          if (this.sessionsPollRelaxed) this.scheduleSessionsPoll();
        }
      };
      socket.onerror = () => {
        try {
          socket.close();
        } catch { }
      };
    } catch {
      this.scheduleSessionsReconnect(2000);
    }
  }
  // A fixed 1 s retry, also while hidden, opened a WebSocket per second for as
  // long as the daemon stayed unreachable. Back off exponentially (reset by
  // any received frame) and leave hidden pages to `onVisible`, which reconnects
  // the listing socket on resume.
  private scheduleSessionsReconnect(baseDelayMs: number): void {
    if (!this.sessionsLive || this.chat.disposed) return;
    if (this.sessionsReconnectTimer !== null) return;
    if (document.visibilityState === "hidden") return;
    const attempt = Math.min(this.sessionsReconnectAttempt++, 5);
    const delayMs = Math.min(30_000, baseDelayMs * 2 ** attempt);
    this.sessionsReconnectTimer = window.setTimeout(() => {
      this.sessionsReconnectTimer = null;
      this.connectSessionsSocket();
    }, delayMs);
  }
  private closeSessionsSocket(): void {
    if (this.sessionsSocket) {
      try {
        this.sessionsSocket.close();
      } catch { }
      this.sessionsSocket = null;
    }
  }
}
