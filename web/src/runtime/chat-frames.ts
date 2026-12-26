import { isJsonObject, parseSessionAuthority, type JsonObject, type OmpFrame } from "../domain/protocol";
import { setTelemetry, tally, track } from "../platform/telemetry";
import { heldQueueCounts } from "./browser-pending-presentation";
import type { ChatEvents } from "./chat-events";
import type { ChatSocket } from "./chat-socket";
import type { DurableSends } from "./durable-sends";
import type { HistoryOpening } from "./history-opening";
import type { HistoryRecovery } from "./history-recovery";
import { normalizeOffset, type HistoryWindow } from "./history-window";
import type { LiveReply } from "./live-reply";
import { sameSessionBinding, selectSessionAuthority, type OmpStoreApi } from "./omp-store";
import type { OpenChat } from "./open-chat";
import type { OwnerState } from "./owner-state";
import type { ServerVersion } from "./server-version";
import type { StateIngress } from "./state-ingress";

/** Hears one `bash_output` frame: a run's id and its new output. */
export type BashOutputListener = (runId: string, text: string) => void;

export interface ChatFramesOptions {
  store: OmpStoreApi;
  chat: OpenChat;
  state: StateIngress;
  owner: OwnerState;
  sends: DurableSends;
  live: LiveReply;
  pages: HistoryWindow;
  opening: HistoryOpening;
  recovery: HistoryRecovery;
  socket: ChatSocket;
  version: ServerVersion;
  events: ChatEvents;
}

/**
 * The frames of the open chat's socket, one case each, handed to the unit that
 * keeps what they tell of. omp's own events travel inside an `event` frame and
 * are `ChatEvents`'s.
 */
export class ChatFrames {
  private readonly store: OmpStoreApi;
  private readonly chat: OpenChat;
  private readonly state: StateIngress;
  private readonly owner: OwnerState;
  private readonly sends: DurableSends;
  private readonly live: LiveReply;
  private readonly pages: HistoryWindow;
  private readonly opening: HistoryOpening;
  private readonly recovery: HistoryRecovery;
  private readonly socket: ChatSocket;
  private readonly version: ServerVersion;
  private readonly events: ChatEvents;
  /** Terminal-sheet live output listeners; see `onBashOutput`. */
  private readonly bashOutputListeners = new Set<BashOutputListener>();

  constructor(options: ChatFramesOptions) {
    this.store = options.store;
    this.chat = options.chat;
    this.state = options.state;
    this.owner = options.owner;
    this.sends = options.sends;
    this.live = options.live;
    this.pages = options.pages;
    this.opening = options.opening;
    this.recovery = options.recovery;
    this.socket = options.socket;
    this.version = options.version;
    this.events = options.events;
  }

  /**
   * Hear the open session's `bash_output` frames: new output from a running
   * Terminal-sheet command, keyed by the `runId` it was started with. Live
   * only; the command's reply carries the whole output. Returns unsubscribe.
   */
  readonly onBashOutput = (listener: BashOutputListener): (() => void) => {
    this.bashOutputListeners.add(listener);
    return () => {
      this.bashOutputListeners.delete(listener);
    };
  };

  handleFrame(frame: OmpFrame, generation: number, path: string): void {
    tally(frame.type);
    let overtaken = false;
    if (frame.sessionState !== undefined) {
      const incoming = parseSessionAuthority(frame.sessionState);
      if (!incoming) return tally(`${frame.type} refused: no owner`);
      this.state.reconcileSessionState(path, frame);
      const current = this.store.getState().sessionAuthorities[path];
      // A stale snapshot can carry valid-looking owner events (including starts
      // and tool updates), so fence every side effect, not just terminal commits.
      const refusal = !current || current.daemonInstanceId !== incoming.daemonInstanceId || current.bindingEpoch !== incoming.bindingEpoch ? "other owner"
        : incoming.revision < current.revision ? "older" : null;
      if (refusal) {
        tally(`${frame.type} refused: ${refusal}`);
        // What a bundle read from the session file is true whoever is the owner. Dropped with the rest when an HTTP
        // answer overtook it, the first one left the chat waiting for its page for good, deaf to every later catch-up.
        if (frame.type !== "bundle") return;
        overtaken = true;
      }
    }
    if (frame.type === "bundle" && this.owner.seedOwed) {
      this.owner.seedFromBundle(generation, path);
    }
    switch (frame.type) {
      case "bundle": {
        setTelemetry(frame.telemetry === true);
        const opening = this.opening.openingHistory;
        const firstBundle =
          opening !== null &&
          opening.generation === generation &&
          opening.path === path &&
          !opening.bundleSeen;
        if (firstBundle && this.store.getState().authRejected) {
          opening.bundleSeen = true;
          this.opening.finishOpeningHistoryPage(opening);
          this.socket.cancelReconnect();
          this.socket.closeSocket();
          this.opening.forget();
          return;
        }
        this.owner.adoptHistoryConfiguration(frame.history);
        // Before the page, whose rows are compared with messages sent from here by time.
        this.state.measureClock(frame.at, this.socket.dialledAt);
        if (firstBundle) {
          opening.bundleSeen = true;
          if (opening.pageApplied) this.takeBundle(frame, path, true);
          else if (!this.opening.applyOpeningHistoryPage(opening, frame.history)) {
            this.opening.finishOpeningHistoryPage(opening);
            this.opening.forget();
            return;
          }
          this.opening.forget();
        } else this.takeBundle(frame, path);
        if (overtaken) return;
        this.state.applyTurnState(path, { ...frame, ...frame.history, sessionState: frame.sessionState ?? frame.history.sessionState });
        // The cut and initial history travel together. Subsequent frames
        // are ordered behind this bundle by the same socket's ingress queue.
        const cut = frame.live;
        const authority = parseSessionAuthority(frame.sessionState);
        const current = selectSessionAuthority(this.store.getState(), path);
        if (authority?.turn === "running" && current?.turn === "running" && authority.connection === "connected"
          && current.revision === authority.revision && sameSessionBinding(current, authority) && isJsonObject(cut)
          && cut.bindingEpoch === authority.bindingEpoch && cut.daemonInstanceId === authority.daemonInstanceId
          && typeof cut.sequence === "number" && Number.isSafeInteger(cut.sequence) && cut.sequence > 0
          && this.chat.isCurrent(generation, path)) {
          this.live.takeLive(cut);
        }
        this.store.getState().clearPartialLine();
        return;
      }
      case "event":
        this.events.handleEventFrame(frame, generation, path);
        return;
      case "md":
        this.live.handleDeltaFrame(frame, generation, path);
        this.store.getState().clearPartialLine();
        return;
      case "entries": {
        const joined = this.pages.takePage(frame.entries, { from: frame.from > 0 ? frame.from : null, to: frame.to, isNews: true });
        this.store.getState().clearPartialLine();
        if (joined) this.pages.persistCurrentTail(path);
        // Lines are missing before these. A recovery already under way reads on until it reaches them.
        else {
          track("gap", { end: this.store.getState().transcript.to, from: frame.from, to: frame.to });
          if (!this.store.getState().transcript.behind) void this.recovery.catchUp("gap");
        }
        return;
      }
      case "live":
        // Sent where the frames it stands for were dropped, so it is as current as they were.
        this.state.setWorking(true);
        this.live.takeLive(frame.live);
        return;
      case "resync":
        track("told", { to: "resync", reason: frame.reason });
        this.recovery.allowRetry();
        this.recovery.skipCooldown();
        this.store.getState().apply({ type: "adrift" });
        void this.recovery.catchUp("resync");
        // The end of a turn can be among what was dropped, and omp's last word on its queue.
        this.sends.expectOutcomes();
        if (this.sends.hasOpenSends(path) || heldQueueCounts(this.store.getState().queuedMessages).size > 0) void this.owner.seedQueuedMessages(generation, path);
        // Events (including the matching retry/compaction end) were dropped
        // with the rest; a stale "Retrying in 3s" must not outlive them.
        this.store.getState().setAutoRetry(null);
        this.store.getState().setCompacting(null);
        return;
      case "poll":
        track("told", { to: "poll" });
        this.recovery.allowRetry();
        this.store.getState().apply({ type: "adrift" });
        void this.recovery.catchUp("poll");
        return;
      case "error":
        this.store.getState().setError(frame.message ?? "Connection error");
        return;
      case "bash_result": {
        const id =
          typeof (frame as JsonObject).id === "string"
            ? ((frame as JsonObject).id as string)
            : "";
        if (id) {
          const raw = (frame as JsonObject).result;
          let output: string;
          if (typeof raw === "string") output = raw;
          else if (raw === null || raw === undefined) output = "";
          else {
            try {
              output = JSON.stringify(raw, null, 2);
            } catch {
              output = String(raw);
            }
          }
          this.store.getState().apply({
            type: "results",
            results: [{ callId: id, name: "bash", output, isError: false, pruned: false }],
          });
        }
        return;
      }
      case "bash_output":
        if (typeof frame.id === "string" && typeof frame.text === "string") {
          for (const listener of this.bashOutputListeners) listener(frame.id, frame.text);
        }
        return;
      case "hb": {
        this.version.heartbeat(frame as JsonObject);
        return;
      }
      case "partial":
        this.handlePartialFrame(frame as JsonObject, generation, path);
        return;
      case "activity":
        // Only this conversation's frames reach this socket; the path check
        // guards a stale socket from a previous session painting over it.
        if (frame.path === path) this.state.applyActivity(path, frame.now, "at" in frame ? frame.at : undefined, frame.sessionState);
        return;
    }
  }

  private handlePartialFrame(
    frame: JsonObject,
    generation: number,
    path: string,
  ): void {
    if (!this.chat.isCurrent(generation, path)) return;
    const offset = normalizeOffset(frame.offset);
    const text = typeof frame.text === "string" ? (frame.text as string) : "";
    if (offset === null) return;
    // Keyed by offset: replace latest; empty text still counts as provisional.
    this.store.getState().setPartialLine({ text, offset });
  }

  /** Take a tail page that came with a socket opened over a chat already on screen. */
  private takeBundle(frame: Extract<OmpFrame, { type: "bundle" }>, path: string, afterHttp = false): void {
    if (this.pages.takeTail(frame.history)) {
      this.pages.persistCurrentTail(path);
      this.store.getState().setStaleHistory(null);
    } else if (!this.store.getState().transcript.behind) {
      // The fallback read can have passed this first bundle, even when
      // pruning left it with a smaller offset. Start from the id it got.
      // An ordinary reconnect has no competing opening page.
      if (afterHttp) void this.recovery.catchUp("gap");
      else void this.recovery.closeGap(frame.history);
    }
    this.store.getState().setOpening(false);
    this.socket.recordSuccess();
  }
}
