import { decodeBinaryFrame, parseTextFrame, type JsonObject, type OmpFrame } from "../domain/protocol";
import { noteLive } from "../platform/data-meter";
import { getPerformance } from "../platform/performance";
import { track } from "../platform/telemetry";
import { noteDaemonReachable } from "./daemon-reachability";
import { errorMessage, type DaemonRequests } from "./daemon-requests";
import { clearExtensionDialogs } from "./extension-dialogs";
import { FIRST_HISTORY_PAGE } from "./history-opening";
import { DAEMON_SWAP, probeLink, reportChatSocket, reportLinkOk } from "./link-state";
import type { OmpStoreApi } from "./omp-store";
import type { OpenChat } from "./open-chat";
import { CLIENT_PROTOCOL_VERSION, LOADED_RELEASE_ID } from "./server-version";
import { startVisibleInterval } from "./visible-interval";

/** Heartbeat is 20s; treat three missed beats as a dead socket. */
export const STALE_SOCKET_MS = 45_000;
const WATCHDOG_TICK_MS = 15_000;
/**
 * Visible-only liveness probe for a socket stuck in a state the watchdog
 * skips. It used to run while hidden too and reopened sockets from the
 * background every 30 s; visible resume already reconnects, so a hidden page
 * now reconnects nothing.
 */
const LIVENESS_PROBE_MS = 30_000;
/**
 * A socket still CONNECTING after this long is closed and retried. A hung
 * handshake (packets dropped, nothing refused) used to sit in "connecting"
 * for 75 s with no sign of trouble anywhere on screen.
 */
const HANDSHAKE_TIMEOUT_MS = 8_000;
/** The heartbeat is 20 s; a frame later than this is a reason to ask the link. */
const SUSPICIOUS_SILENCE_MS = 25_000;
const SUSPICION_TICK_MS = 5_000;
/** A person acting on a chat that has been silent this long makes the app check the link first. */
const ACTIVITY_SILENCE_MS = 8_000;
/** 5-strike ejection threshold. */
const MAX_CONSECUTIVE_FAILURES = 5;

/** What the rest of the controller does as the socket comes and goes. */
export interface ChatSocketHooks {
  /** This visit still waits for its first page, which the socket is to bring. */
  awaitsFirstPage(generation: number, path: string): boolean;
  opened(generation: number, path: string): void;
  frame(frame: OmpFrame, generation: number, path: string): void;
  /** It failed or closed. The next dial comes after this. */
  down(generation: number, path: string): void;
  /** It had gone silent and was closed: read what it missed. The next dial comes after this. */
  wentSilent(): void;
}

export interface ChatSocketOptions {
  store: OmpStoreApi;
  chat: OpenChat;
  http: DaemonRequests;
  hooks: ChatSocketHooks;
}

/**
 * The open chat's `/ws` connection: dialling, the backoff between dials,
 * noticing that one has died without saying so, and handing its frames on in
 * the order they arrived. What the frames mean is `ChatFrames`'s.
 */
export class ChatSocket {
  private readonly store: OmpStoreApi;
  private readonly chat: OpenChat;
  private readonly http: DaemonRequests;
  private readonly hooks: ChatSocketHooks;
  private socket: WebSocket | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: number | null = null;
  private handshakeTimer: number | null = null;
  dialledAt = 0;
  /**
   * Tail of the in-order inbound frame queue; null when nothing is decoding.
   *
   * INVARIANT: socket frames are handled in ARRIVAL order. Frames at or above
   * the daemon's `ws_deflate_min` (4 KB) arrive as raw-deflate binary and
   * decode asynchronously, while small frames are text and parse at once.
   * Handling each as it became ready meant a text frame always overtook the
   * binary frame before it (measured in Chromium: the decode finishes after
   * the next message task, every time). The open or reconnect bundle, a
   * snapshot saying the turn runs, was applied AFTER the `agent_end` and idle
   * `activity` queued behind it; a lagging client's full message snapshot was
   * applied after the delta built on it, and that text was gone from the live
   * reply. Decodes still run concurrently; only their handling waits its
   * turn, and a text frame with nothing queued ahead keeps the direct path.
   */
  private inbound: Promise<void> | null = null;
  lastFrameAt = 0;
  // Disposers from `startVisibleInterval`: a hidden page arms none of these.
  private watchdogTimer: (() => void) | null = null;
  private livenessProbe: (() => void) | null = null;
  private suspicionTimer: (() => void) | null = null;
  /** The `lastFrameAt` value already probed, so one silence costs one probe. */
  private probedSilenceAt = 0;
  /** Whether the open socket asked for the lean stream (Settings → Performance), to tell when a change needs a new one. */
  socketLean = false;
  private consecutiveFailures = 0;

  constructor({ store, chat, http, hooks }: ChatSocketOptions) {
    this.store = store;
    this.chat = chat;
    this.http = http;
    this.hooks = hooks;
  }

  /** Another chat is opened, or none. */
  reset(): void {
    // A queued frame belongs to the previous conversation; it would be
    // discarded by generation anyway.
    this.inbound = null;
    this.consecutiveFailures = 0;
  }

  /**
   * The platform's connectivity HINT. Never a gate: Android WebView reports
   * `navigator.onLine === false` whenever Android has no validated internet
   * route, which says nothing about a daemon reached over the tailnet or the
   * LAN. Treating it as the truth refused to open any socket, overrode a
   * socket that had just opened, and parked every prompt in the outbox, so
   * every conversation read "offline" while the list and history loaded fine
   * over HTTP (the daemon logged `clients=0` for chats the user was in).
   * Connection state comes from what actually happened on the wire.
   */
  platformOffline(): boolean {
    return typeof navigator !== "undefined" && navigator.onLine === false;
  }

  socketOpen(): boolean {
    return this.socket !== null && this.socket.readyState === WebSocket.OPEN;
  }

  syncOffline(): void {
    // Offline only when the hint says so AND nothing is actually connected.
    const offline = this.platformOffline() && !this.socketOpen();
    const state = this.store.getState();
    state.setOffline(offline);
    if (offline) {
      if (this.chat.path) state.setConnection("offline");
    } else if (state.connection === "offline") {
      state.setConnection(
        this.socketOpen() ? "open" : this.chat.path ? "reconnecting" : "closed",
      );
    }
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
  }

  recordFailure(): boolean {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      this.store
        .getState()
        .setError("This chat is no longer available");
      // An open socket is still delivering frames; only a dead one is an
      // error, and it stays armed (scheduleReconnect slows down past the gate
      // instead of giving up).
      if (!this.socketOpen()) {
        this.store.getState().setConnection("error");
        if (!this.socket && this.chat.path)
          this.scheduleReconnect(this.chat.generation, this.chat.path);
      }
      return true;
    }
    return false;
  }

  /**
   * A person is about to act on this chat (the composer calls it on focus). If
   * the socket is down or has been quiet, ask the link now, so by the time a
   * message is typed the indicator already knows.
   */
  noteUserActivity(): void {
    if (!this.chat.path || this.chat.disposed) return;
    if (!this.socketOpen() || Date.now() - this.lastFrameAt >= ACTIVITY_SILENCE_MS) void probeLink();
  }

  /** Reconnect immediately instead of waiting out the backoff after a resume. */
  reviveSocket(
    forceReconnect = false,
    bypassFailureGate = false,
  ): void {
    const path = this.chat.path;
    if (!path || this.chat.disposed || this.store.getState().authRejected) return;
    if (this.socket?.readyState === WebSocket.CONNECTING && !forceReconnect) return;
    if (this.socket?.readyState === WebSocket.OPEN && !forceReconnect) return;
    if (this.socket) {
      track("socket", { event: "replaced", forced: forceReconnect, state: this.socket.readyState, silentMs: Date.now() - this.lastFrameAt });
      this.closeSocket();
      this.store.getState().setConnection("reconnecting");
    }
    if (
      this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES &&
      !bypassFailureGate
    )
      return;
    this.cancelReconnect();
    this.connectSocket(this.chat.generation, path, bypassFailureGate);
  }

  connectSocket(
    generation: number,
    path: string,
    bypassFailureGate = false,
  ): void {
    if (
      this.chat.disposed ||
      !this.chat.isCurrent(generation, path) ||
      this.store.getState().authRejected
    )
      return;
    if (
      this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES &&
      !bypassFailureGate
    )
      return;
    const url = new URL("/ws", `${this.http.baseUrl}/`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("session", path);
    url.searchParams.set("token", this.http.token);
    url.searchParams.set("releaseId", LOADED_RELEASE_ID);
    url.searchParams.set("protocolVersion", String(CLIENT_PROTOCOL_VERSION));
    const lean = getPerformance().profile.lean;
    this.socketLean = lean;
    const caps = ["delta", "bundle"];
    if ("DecompressionStream" in globalThis) caps.splice(1, 0, "defl");
    if (lean) caps.push("lean");
    url.searchParams.set("caps", caps.join(","));
    url.searchParams.set("fill", "true");
    // Only the opening socket asks for the short first page; a reconnect's
    // bundle is a catch-up merge and keeps the daemon's default depth.
    if (this.hooks.awaitsFirstPage(generation, path))
      url.searchParams.set("limit", String(FIRST_HISTORY_PAGE));

    const socket = new WebSocket(url);
    const dialled = performance.now();
    track("socket", { event: "dial", attempt: this.reconnectAttempt, lean });
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    this.dialledAt = Date.now();
    // A handshake gets its own liveness window, even before onopen. Pending
    // decompression from the retired socket must not hold this queue hostage.
    this.lastFrameAt = Date.now();
    this.inbound = null;
    this.startWatchdog();
    reportChatSocket("down");
    this.store.getState().setConnection("connecting");

    socket.onopen = () => {
      if (this.handshakeTimer !== null) {
        window.clearTimeout(this.handshakeTimer);
        this.handshakeTimer = null;
      }
      if (!this.chat.isCurrent(generation, path) || this.socket !== socket) return;
      track("socket", { event: "open", ms: Math.round(performance.now() - dialled) });
      this.reconnectAttempt = 0;
      this.lastFrameAt = Date.now();
      this.startLivenessProbe();
      // The daemon counts a new socket as visible, so only a hidden page has
      // to say otherwise on (re)open. Unsaid, a reconnect made while
      // backgrounded re-pinned the child, and the daemon kept tailing the
      // session file for a viewer nobody could see.
      if (document.visibilityState === "hidden") this.reportVisibility(socket);
      // The socket opening is proof of connectivity, whatever the hint says.
      reportChatSocket("open");
      this.store.getState().setConnection("open");
      this.store.getState().setOffline(false);
      noteDaemonReachable();
      reportLinkOk();
      this.hooks.opened(generation, path);
    };
    socket.onmessage = (event) => {
      if (!this.chat.isCurrent(generation, path) || this.socket !== socket) return;
      this.lastFrameAt = Date.now();
      noteLive(typeof event.data === "string" ? event.data.length : event.data instanceof ArrayBuffer ? event.data.byteLength : 0);
      reportLinkOk();
      this.receiveSocketData(event.data, generation, path, socket);
    };
    socket.onerror = () => {
      if (this.socket !== socket) return;
      reportChatSocket("down");
      void probeLink();
      this.hooks.down(generation, path);
      if (this.platformOffline()) {
        this.store.getState().setConnection("offline");
      } else {
        this.store.getState().setConnection("reconnecting");
      }
    };
    const handleClose = (event?: CloseEvent) => {
      if (this.handshakeTimer !== null) {
        window.clearTimeout(this.handshakeTimer);
        this.handshakeTimer = null;
      }
      if (!this.chat.isCurrent(generation, path) || this.socket !== socket) return;
      track("socket", {
        event: event ? "closed" : "no answer", code: event?.code, clean: event?.wasClean,
        ms: Math.round(performance.now() - dialled), silentMs: Date.now() - this.lastFrameAt,
      });
      this.socket = null;
      // Another build of the daemon is taking over, and answers already.
      if (event?.code === DAEMON_SWAP) {
        this.hooks.down(generation, path);
        this.store.getState().setExtensionDialogs(clearExtensionDialogs);
        this.connectSocket(generation, path);
        return;
      }
      reportChatSocket("down");
      void probeLink();
      this.hooks.down(generation, path);
      // Child dialogs: the daemon replays every one still open on attach.
      this.store.getState().setExtensionDialogs(clearExtensionDialogs);
      // Keep retrying under an offline hint: the `online` event never fires
      // when the hint is wrong, so waiting for it waited forever.
      this.store
        .getState()
        .setConnection(this.platformOffline() ? "offline" : "reconnecting");
      this.scheduleReconnect(generation, path);
    };
    socket.onclose = handleClose;
    // Closing a CONNECTING socket by hand: its close event can be slow to
    // arrive on a dead link, so run the close path directly.
    if (this.handshakeTimer !== null) window.clearTimeout(this.handshakeTimer);
    this.handshakeTimer = window.setTimeout(() => {
      this.handshakeTimer = null;
      if (this.socket !== socket || socket.readyState !== WebSocket.CONNECTING) return;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try {
        socket.close();
      } catch { }
      handleClose();
    }, HANDSHAKE_TIMEOUT_MS);
  }

  /** Hand one socket message on in arrival order; see `inbound`. */
  private receiveSocketData(data: unknown, generation: number, path: string, socket: WebSocket): void {
    if (typeof data === "string" && this.inbound === null) {
      const frame = parseTextFrame(data);
      if (frame) this.hooks.frame(frame, generation, path);
      return;
    }
    // Start decoding now so decodes overlap; only handling is serialized.
    const decoded = this.decodeSocketData(data).catch(() => null);
    const link = (this.inbound ?? Promise.resolve()).then(async () => {
      const frame = await decoded;
      if (!frame || !this.chat.isCurrent(generation, path) || this.socket !== socket) return;
      try {
        this.hooks.frame(frame, generation, path);
      } catch (error) {
        // Still an uncaught error, but one bad frame must not stall the queue.
        queueMicrotask(() => {
          throw error;
        });
      }
    });
    this.inbound = link;
    void link.then(() => {
      if (this.inbound === link) this.inbound = null;
    });
  }

  private async decodeSocketData(data: unknown): Promise<OmpFrame | null> {
    if (typeof data === "string") return parseTextFrame(data);
    if (data instanceof ArrayBuffer) return decodeBinaryFrame(data);
    if (data instanceof Blob) return decodeBinaryFrame(await data.arrayBuffer());
    return null;
  }

  /**
   * The daemon heartbeats every 20s (src/server/http.rs:2115-2129). A visible tab
   * that has heard nothing for 45s is on a dead socket the OS never closed —
   * a classic phone-suspend outcome — so force a reconnect. Visible-only: it
   * used to tick (and return early) while hidden too.
   */
  private startWatchdog(): void {
    if (this.watchdogTimer) return;
    this.suspicionTimer ??= startVisibleInterval(() => {
      if (!this.chat.path || this.chat.disposed) return;
      if (Date.now() - this.lastFrameAt < SUSPICIOUS_SILENCE_MS) return;
      if (this.probedSilenceAt === this.lastFrameAt) return;
      this.probedSilenceAt = this.lastFrameAt;
      void probeLink();
    }, SUSPICION_TICK_MS);
    this.watchdogTimer = startVisibleInterval(() => {
      if (!this.chat.path) return;
      if (Date.now() - this.lastFrameAt < STALE_SOCKET_MS) return;
      if (!this.socket || this.socket.readyState > WebSocket.OPEN) return;
      track("socket", { event: "silent", silentMs: Date.now() - this.lastFrameAt });
      void probeLink();
      this.closeSocket();
      this.store.getState().setConnection("reconnecting");
      this.cancelReconnect();
      this.hooks.wentSilent();
      this.reviveSocket(false, true);
    }, WATCHDOG_TICK_MS);
  }

  stopWatchdog(): void {
    this.watchdogTimer?.();
    this.suspicionTimer?.();
    this.suspicionTimer = null;
    this.watchdogTimer = null;
  }

  // This probe used to keep firing while hidden and reopen a stale socket
  // from the background, so a pocketed phone redialled the daemon every 30 s
  // for frames nobody could see. Now it runs only while visible; showing the
  // page runs `onVisible`, which revalidates and reconnects at once. Visible,
  // it also catches a socket stuck CLOSING, which the watchdog skips.
  startLivenessProbe(): void {
    if (this.livenessProbe) return;
    this.livenessProbe = startVisibleInterval(() => {
      if (!this.chat.path || this.chat.disposed) return;
      if (Date.now() - this.lastFrameAt < STALE_SOCKET_MS) return;
      // startWatchdog already handles CONNECTING/OPEN stale sockets (with a
      // catch-up fetch); this probe only rescues sockets stuck CLOSING or absent.
      if (this.socket && this.socket.readyState <= WebSocket.OPEN) return;
      void probeLink();
      if (this.socket) {
        this.closeSocket();
        this.store.getState().setConnection("reconnecting");
      }
      this.cancelReconnect();
      this.reviveSocket();
    }, LIVENESS_PROBE_MS);
  }

  stopLivenessProbe(): void {
    this.livenessProbe?.();
    this.livenessProbe = null;
  }

  /**
   * Tell the daemon whether this page is visible on every hide/show and on a
   * hidden socket's open. A hidden page still gets what only the socket tells,
   * but does not pin an idle child, keep its session file tailing or have the
   * reply streamed to it. Shown again, it is sent the lines and the reply it
   * missed, and a resync only where some of that is lost.
   */
  reportVisibility(socket: WebSocket | null = this.socket): void {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(
        JSON.stringify({
          type: "visibility",
          visible: document.visibilityState !== "hidden",
        }),
      );
    } catch {
      // A failed send means the socket is closing; the next open reports.
    }
  }

  sendSocketFrame(frame: JsonObject): void {
    // A closed socket is the link indicator's to report, not a stored error.
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    try {
      this.socket.send(JSON.stringify(frame));
    } catch (error) {
      this.store
        .getState()
        .setError(errorMessage(error, "Could not send command"));
    }
  }
  private scheduleReconnect(generation: number, path: string): void {
    if (this.reconnectTimer !== null || !this.chat.isCurrent(generation, path))
      return;
    // Past the failure gate a visible chat still retries, slowly: stopping
    // outright left it in "error" until the user happened to background the
    // app, because nothing else re-armed the socket.
    const gated = this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES;
    const attempt = Math.min(this.reconnectAttempt++, 10);
    const base = gated ? 30_000 : Math.min(30_000, 1_000 * 2 ** attempt);
    // Jitter so phones that lost the same laptop do not redial in lockstep.
    const delay = base * (0.8 + Math.random() * 0.4);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.chat.isCurrent(generation, path)) return;
      this.connectSocket(generation, path, gated);
    }, delay);
  }

  cancelReconnect(): void {
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
  }

  closeSocket(): void {
    if (this.handshakeTimer !== null) {
      window.clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
    if (!this.socket) {
      this.store.getState().setExtensionDialogs(clearExtensionDialogs);
      return;
    }
    const socket = this.socket;
    this.socket = null;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    socket.close();
    reportChatSocket("down");
    this.store.getState().setExtensionDialogs(clearExtensionDialogs);
  }
}
