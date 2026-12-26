import { onPhoneClock, parseOmpActivity, type JsonObject, type OmpActivity } from "../domain/protocol";
import type { OpenChat } from "./open-chat";
import { NO_QUEUED_MESSAGES, releasedByScan, sameSessionBinding, selectSessionAuthority, selectSessionTurn, type OmpStoreApi } from "./omp-store";
import type { OwnerState } from "./owner-state";
import { invalidatePromptConfig } from "./prompt-config";

/**
 * Monotonic ingress ordering, for old daemons without revisioned authority and
 * for telling a restarted daemon from a late frame of the one it replaced.
 * Shared by every controller, as the store that compares it is: counting from
 * zero again after pairing again, a new controller's first thousands of frames
 * read as older than the last daemon's, so chats opened late and never showed
 * that they were working.
 */
let stateIngressSequence = 0;

export interface StateIngressOptions {
  store: OmpStoreApi;
  chat: OpenChat;
  owner: OwnerState;
  /** The open chat's socket is up. */
  isSocketOpen: () => boolean;
  /** What this phone sent may have been answered for: ask how it stands. */
  askForOutcomes: () => void;
  /** The computer says that the open chat's turn is over: nothing more of its reply will come. */
  onIdle: (isCurrent: () => boolean) => void;
}

/**
 * What the computer says of a chat's state (its owner, its turn, what it is
 * doing), from whichever route: a socket frame, a listing row or an HTTP
 * answer. Puts it in order, brings it onto this phone's clock, and sees to what
 * a new owner or the end of a turn means for the chat that is open.
 */
export class StateIngress {
  private readonly store: OmpStoreApi;
  private readonly chat: OpenChat;
  private readonly owner: OwnerState;
  private readonly isSocketOpen: () => boolean;
  private readonly askForOutcomes: () => void;
  private readonly onIdle: (isCurrent: () => boolean) => void;
  /**
   * This device's clock minus the daemon's, from the newest stamped activity
   * frame (0 until one arrives). Transcript timestamps are written on the
   * laptop; add this to compare them with the phone's `Date.now()`.
   */
  clockShift = 0;

  constructor(options: StateIngressOptions) {
    this.store = options.store;
    this.chat = options.chat;
    this.owner = options.owner;
    this.isSocketOpen = options.isSocketOpen;
    this.askForOutcomes = options.askForOutcomes;
    this.onIdle = options.onIdle;
  }

  private parseActivity(raw: unknown): OmpActivity | null {
    return parseOmpActivity(raw);
  }

  nextStateIngressSequence(): number {
    return ++stateIngressSequence;
  }

  /**
   * `sentAt`: the computer's clock as it answered. `askedAt`: this phone's as
   * it asked, where it did. The answer left between then and now, so that is
   * how far apart the clocks can be. A frame held up for five seconds read as
   * a clock five seconds off, and a message sent just before looked older than
   * the rows that were already there.
   */
  measureClock(sentAt: unknown, askedAt = -Infinity): void {
    if (typeof sentAt !== "number" || !Number.isFinite(sentAt)) return;
    this.clockShift = Math.min(Date.now() - sentAt, Math.max(askedAt - sentAt, this.clockShift));
  }

  sessionStateEvidence(source: JsonObject): JsonObject {
    const evidence: JsonObject = { ...source };
    if (Object.prototype.hasOwnProperty.call(source, "now")) {
      const parsed = source.now === null ? null : this.parseActivity(source.now);
      if (source.now !== null && parsed === null) delete evidence.now;
      else evidence.now = parsed && onPhoneClock(parsed, typeof source.at === "number" ? source.at : undefined, Date.now());
    }
    this.measureClock(source.at);
    if (source.at === undefined) evidence.at = Date.now() - this.clockShift;
    return evidence;
  }

  reconcileSessionState(path: string, source: JsonObject, ingressSequence = this.nextStateIngressSequence(), isCurrent = () => true): boolean {
    const evidence = this.sessionStateEvidence(source);
    const before = this.store.getState();
    const provenanceBefore = before.sessionModelProvenance;
    const accepted = this.store.getState().reconcileSessionState(path, evidence, ingressSequence);
    if (accepted && isCurrent() && path === this.chat.path
      && this.store.getState().sessionModelProvenance !== provenanceBefore) {
      // A proven owner retirement made the old live controls file-refreshable.
      // Reuse metadata catch-up if a listing carried the release without a fold.
      this.owner.configurationPending = true;
    }
    let childEnded = false;
    if (accepted && isCurrent() && path === this.chat.path) {
      const previous = selectSessionAuthority(before, path), authority = selectSessionAuthority(this.store.getState(), path);
      const was = previous?.owner, now = authority?.owner;
      if (was && was.kind !== "none" && now && (now.kind !== was.kind || now.pid !== was.pid || now.processStart !== was.processStart)) {
        // The daemon can change while the same child carries on. A missing
        // start time or a disconnected desktop is not evidence of a death.
        const replaced = now.kind !== "ambiguous" && now.pid !== undefined && was.pid !== undefined
          && (now.pid !== was.pid || (now.processStart !== undefined && was.processStart !== undefined && now.processStart !== was.processStart));
        // A scan can get here between the crash and the next writer. Its
        // epoch is evidence only within the daemon that owned that child.
        const scanned = authority !== null && previous?.daemonInstanceId === authority.daemonInstanceId && releasedByScan(previous, authority);
        childEnded = was.kind === "child" && (scanned || authority?.confidence === "confirmed" && (now.kind === "none" || replaced));
        // omp's queue went with its process, and what this phone had there will never run.
        this.store.getState().setQueuedMessages(NO_QUEUED_MESSAGES);
        this.askForOutcomes();
        invalidatePromptConfig(path);
      }
    }
    if (accepted && isCurrent() && path === this.chat.path && !this.owner.seedOwed && this.isSocketOpen()) {
      const state = this.store.getState();
      const writer = selectSessionAuthority(state, path);
      if (!state.authRejected && state.sessionPath === path
        && (writer?.owner.kind === "child" || writer?.owner.kind === "bridge")
        && !sameSessionBinding(selectSessionAuthority(before, path), writer)) {
        // What this chat's state said was another writer's word. Read the new
        // one's board and desktop edit capability.
        void this.owner.seedQueuedMessages(this.chat.generation, path);
      }
    }
    if (accepted && isCurrent() && path === this.chat.path && (childEnded || selectSessionTurn(this.store.getState(), path) === "idle")) {
      // Drain the old stream even if the replacement is running already.
      this.onIdle(isCurrent);
      const state = this.store.getState();
      if (childEnded && isCurrent() && path === this.chat.path && before.openGeneration === state.openGeneration) state.apply({ type: "child-ended" });
    }
    return accepted;
  }

  applyActivity(path: string, raw: unknown, sentAt?: unknown, sessionState?: unknown): void {
    const parsed = this.parseActivity(raw);
    if (raw !== null && parsed === null) return;
    const now = parsed;
    const evidence: JsonObject = { now, at: sentAt };
    if (sessionState !== undefined) evidence.sessionState = sessionState;
    this.reconcileSessionState(path, evidence);
  }

  setActivity(path: string, now: OmpActivity | null): void {
    this.store.getState().patchActivity(path, now, this.nextStateIngressSequence());
  }

  setWorking(working: boolean): void {
    this.store.getState().setAgentWorking(working, this.nextStateIngressSequence());
  }

  applyTurnState(path: string, source: JsonObject, ingressSequence = this.nextStateIngressSequence()): void {
    this.reconcileSessionState(path, source, ingressSequence);
  }
}
