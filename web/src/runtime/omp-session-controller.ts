import { clearTimelineMarkers } from "../domain/timeline";
import type { JsonObject, OmpSessionListingPage, OmpSessionSummary } from "../domain/protocol";
import type { UiMessage } from "../domain/messages";
import type { PromptDelivery } from "../domain/send-mode";
import { DIRP_HOME_KEY, DIRP_LAST_KEY, readPairingToken, writeBrowserPreference } from "../platform/browser-storage";
import { closeSettledNotifications } from "../platform/service-worker";
import { setTelemetryChat, setTelemetryStore, track } from "../platform/telemetry";
import { forgetMadeFiles } from "../app/chat/made-files-known";
import { stopWatching } from "../app/chat/watched-chat";
import { clearPromptHistory } from "../app/composer/prompt-history-store";
import { clearAllDrafts } from "../app/composer/use-draft";
import { restoreWithdrawnDraft } from "../app/composer/withdrawn-draft";
import { forgetImageSizes } from "../app/parts/image-sizes";
import { forgetPictures } from "../app/parts/kept-pictures";
import { forgetPinsAndSeen } from "../app/session-format";
import type { CommandReceipt } from "./api-types";
import { clearAttachmentDrafts } from "./attachment-draft";
import { isPendingIntent, sentBehind } from "./browser-pending-presentation";
import type { BtwStore } from "./btw";
import { ChatEvents } from "./chat-events";
import { ChatFrames, type BashOutputListener } from "./chat-frames";
import { ChatSocket } from "./chat-socket";
import { ConnectionUpkeep } from "./connection-upkeep";
import { DaemonRequests, errorMessage } from "./daemon-requests";
import { DurableSends } from "./durable-sends";
import type { ExtensionDialogResponse } from "./extension-dialogs";
import { clearExtensionDrafts } from "./extension-feedback";
import { ExtensionSurfaces } from "./extension-surfaces";
import { clearFileDraftMemory } from "./file-draft";
import { reduceGoal, type GoalSnapshot } from "./goal-state";
import { HistoryOpening } from "./history-opening";
import { HistoryRecovery } from "./history-recovery";
import { HistoryWindow, type RevealResult, type ViewportMetrics } from "./history-window";
import { reportChatSocket, setLinkOrigin } from "./link-state";
import { ListingSocket } from "./listing-socket";
import { LiveReply } from "./live-reply";
import { loadMessageImages } from "./message-images";
import { clearNewSessionDraftMemory } from "./new-session-draft";
import { NotificationInbox, browserInboxStorage } from "./notification-inbox";
import { clearAllCachedHistory, clearOfflineHistory, ReadingPages, setOfflineCacheNamespace } from "./offline-cache";
import {
  capturePairingRecovery,
  clearAsync as clearOutboxAsync,
  clearPairingRecovery,
  getOutboxDiagnostics,
  offlineQueueNamespaceForCredential,
  pendingAll,
  setOfflineQueueNamespace,
  type OutboxDiagnostics,
  type BeforeSave,
  type QueuedPrompt,
} from "./offline-queue";
import { NO_QUEUED_MESSAGES, selectCanPromoteQueuedMessage, selectSessionCapability, type OmpStoreApi } from "./omp-store";
import { OpenChat } from "./open-chat";
import { OwnerState } from "./owner-state";
import type { PlanModeState } from "./plan-state";
import { prepareForReload } from "./prepare-for-reload";
import { PromptTiming } from "./prompt-timing";
import { clearResourceCache } from "./resource-cache";
import { clearReviewNotes } from "./review-notes";
import { DaemonApi } from "./rpc-client";
import { CLIENT_PROTOCOL_VERSION, LOADED_RELEASE_ID, ServerVersion, type UpdateSafetyStatus } from "./server-version";
import { SessionListing, type SessionListingOptions } from "./session-listing";
import { StateIngress } from "./state-ingress";
import { parseQueueImages, parseWithdrawnQueue, type WithdrawnQueue } from "./withdrawn-queue";

export interface ClientDiagnostics {
  releaseId: string;
  protocolVersion: number;
  serverProtocolVersion: number | null;
  serverMinClientProtocolVersion: number | null;
  connection: string;
  offline: boolean;
  session: { present: boolean; id: string | null };
  lastFrameAt: number | null;
  heartbeatAt: number | null;
  serverReleaseId: string | null;
  authRejected: boolean;
  outbox: OutboxDiagnostics;
  receipts: { count: number; states: Record<string, number> };
}

function opaqueSessionId(path: string | null): string | null {
  if (!path) return null;
  let hash = 2166136261;
  for (let i = 0; i < path.length; i++) {
    hash ^= path.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * One pairing's connection to its computer, and what the screens call.
 *
 * It opens and closes a chat and runs the commands a person gives. Everything
 * else is kept by the units below, each in its own module, built and wired to
 * one another in the constructor. A unit reaches another only through what is
 * handed to it there.
 */
export class OmpSessionController {
  private readonly store: OmpStoreApi;
  private readonly cacheNamespace: string;
  /** This computer's notification inbox for this credential; started by the app, stopped on dispose. */
  readonly notificationInbox: NotificationInbox;
  /** From a tap on Send to the first words of the answer. */
  readonly promptTiming = new PromptTiming();

  private readonly chat = new OpenChat();
  private readonly http: DaemonRequests;
  private readonly version: ServerVersion;
  /** The open chat's model, plan, queue, goal and to-do list. */
  private readonly owner: OwnerState;
  /** Owner, turn and activity of every chat, and the computer's clock. */
  private readonly state: StateIngress;
  private readonly socket: ChatSocket;
  private readonly sends: DurableSends;
  private readonly live: LiveReply;
  private readonly pages: HistoryWindow;
  private readonly opening: HistoryOpening;
  readonly readingPages: ReadingPages;
  private readonly extensions: ExtensionSurfaces;
  private readonly recovery: HistoryRecovery;
  private readonly events: ChatEvents;
  private readonly frames: ChatFrames;
  private readonly listing: SessionListing;
  private readonly feed: ListingSocket;
  private readonly upkeep: ConnectionUpkeep;

  constructor(
    store: OmpStoreApi,
    token: string,
    baseUrl = window.location.origin,
  ) {
    this.store = store;
    setTelemetryStore(store);
    const origin = baseUrl.replace(/\/$/, "");
    setLinkOrigin(origin, token);
    const namespace = offlineQueueNamespaceForCredential(token);
    const cacheNamespace = this.cacheNamespace = namespace;
    this.readingPages = new ReadingPages(namespace);
    const inboxApi = new DaemonApi(token, origin);
    this.notificationInbox = new NotificationInbox({
      api: {
        list: () => inboxApi.notifications(),
        ack: (body) => inboxApi.ackNotifications(body),
        role: () => inboxApi.deviceRole(),
      },
      storage: browserInboxStorage(namespace),
      isPushed: () => this.feed.isSessionsSocketOpen(),
      // Best effort: the list in the app is right either way.
      onSnapshot: (inbox) => void closeSettledNotifications(inbox).catch(() => undefined),
    });

    // A function handed over here can name a unit built further down (`this.`):
    // none is called before the constructor is through.
    const { chat, promptTiming: timing } = this;
    const http = this.http = new DaemonRequests({ store, chat, token, baseUrl: origin });
    const version = this.version = new ServerVersion(http);
    const owner = this.owner = new OwnerState({ store, chat, http });
    const state = this.state = new StateIngress({
      store, chat, owner,
      isSocketOpen: () => this.socket.socketOpen(),
      askForOutcomes: () => this.sends.askForOutcomes(),
      onIdle: (isCurrent) => this.live.commitStreamingMessage(undefined, isCurrent),
    });
    const socket = this.socket = new ChatSocket({
      store, chat, http,
      hooks: {
        awaitsFirstPage: (generation, path) => this.opening.isAwaited(generation, path),
        opened: (generation, path) => {
          timing.gap();
          void this.sends.reconcileReceipts(path);
          void this.sends.flushQueue();
          this.owner.oweSeed();
          void this.sends.recoverWithdrawnQueue(path);
          if (!this.opening.isAwaited(generation, path)) void this.recovery.catchUp("ws-open");
        },
        frame: (frame, generation, path) => {
          if (frame.type === "resync" || frame.type === "live" || frame.type === "bundle") timing.gap();
          this.frames.handleFrame(frame, generation, path);
        },
        down: (generation, path) => {
          if (this.opening.isAwaited(generation, path)) this.opening.fallBack();
        },
        wentSilent: () => {
          this.recovery.skipCooldown();
          this.recovery.recover("watchdog-stale");
        },
      },
    });
    const sends = this.sends = new DurableSends({
      store, chat, http, version, state, timing, namespace, sender: this,
      showNewest: () => void this.pages.jumpToLatest(),
      onDelivered: () => this.socket.recordSuccess(),
    });
    const live = this.live = new LiveReply({ store, chat, state, timing, onLost: () => void this.recovery.catchUp("resync") });
    const pages = this.pages = new HistoryWindow({
      store, chat, http, state, owner, sends, cacheNamespace,
      openingPage: () => this.opening.openingHistory,
      onBranchLeft: () => this.recovery.branchLeft(),
      onRead: () => this.socket.recordSuccess(),
    });
    const opening = this.opening = new HistoryOpening({
      store, chat, pages, sends, socket, cacheNamespace,
      onFirstPage: (opened, page, isJoined) => this.recovery.afterFirstPage(opened, page, isJoined),
    });
    const extensions = this.extensions = new ExtensionSurfaces({ store, chat, http, sends });
    const recovery = this.recovery = new HistoryRecovery({ store, chat, pages, opening, owner, extensions, socket });
    const events = this.events = new ChatEvents({
      store, chat, state, owner, sends, live, recovery, extensions, timing,
      openSession: (path) => this.openSession(path),
    });
    this.frames = new ChatFrames({
      store, chat, state, owner, sends, live, pages, opening, recovery, socket, version, events,
    });
    const listing = this.listing = new SessionListing({
      store, chat, http, state, owner, cacheNamespace,
      feed: {
        holdListing: () => this.feed.holdListing(),
        scheduleSessionsPoll: () => this.feed.scheduleSessionsPoll(),
        pollSooner: () => this.feed.pollSooner(),
      },
    });
    const feed = this.feed = new ListingSocket({ chat, http, state, version, listing, inbox: this.notificationInbox });
    this.upkeep = new ConnectionUpkeep({
      store, chat, timing, owner, sends, live, opening, recovery, socket, listing, feed,
    });

    setOfflineQueueNamespace(namespace);
    setOfflineCacheNamespace(cacheNamespace);
    this.upkeep.bindVisibility();
    this.socket.syncOffline();
    this.sends.syncQueuedCount();
    this.upkeep.startOfflineTicker();
  }

  getDiagnostics(): ClientDiagnostics {
    const outbox = getOutboxDiagnostics(this.sends.namespace);
    return {
      releaseId: LOADED_RELEASE_ID,
      protocolVersion: CLIENT_PROTOCOL_VERSION,
      serverProtocolVersion: this.version.serverProtocolVersion,
      serverMinClientProtocolVersion: this.version.serverMinClientProtocolVersion,
      connection: this.store.getState().connection,
      offline: this.store.getState().offline,
      session: {
        present: this.chat.path !== null,
        id: opaqueSessionId(this.chat.path),
      },
      lastFrameAt: this.socket.lastFrameAt || null,
      heartbeatAt: this.version.heartbeatAt,
      serverReleaseId: this.version.serverReleaseId,
      authRejected: this.store.getState().authRejected,
      outbox,
      receipts: { count: outbox.count, states: outbox.states },
    };
  }
  getUpdateSafety(): UpdateSafetyStatus {
    // What the computer has runs there, and its receipt is found again after a reload.
    return this.version.updateSafety(pendingAll(this.sends.namespace).find(isPendingIntent)?.sessionPath ?? null);
  }

  async clearCachedHistory(): Promise<void> {
    await clearAllCachedHistory(this.cacheNamespace);
  }
  /** Durably flush local editor state before a client update can reload the page. */
  async prepareForUpdate(): Promise<void> {
    await prepareForReload();
  }
  async preparePairingRepair() {
    await prepareForReload();
    return capturePairingRecovery(this.sends.namespace);
  }
  fencePairingReplacement(credential: string): void {
    if (credential && credential !== this.http.token && readPairingToken() === credential) {
      // This is the replacement's actual scope, never an alias for old work.
      // It also invalidates old background/composer delivery while native acks.
      setOfflineQueueNamespace(offlineQueueNamespaceForCredential(credential));
    }
  }
  beginPairingRepair(): () => void {
    return this.http.beginPairingRepair();
  }
  rejectedCurrentCredential(credential: string): boolean {
    return this.http.rejectedCurrentCredential(credential);
  }

  async clearOutbox(): Promise<void> {
    await clearOutboxAsync(undefined, this.sends.namespace);
    this.sends.syncQueuedCount();
  }
  /** Clear all phone-only state without touching desktop session files. */
  async clearOfflineData(): Promise<void> {
    clearAllDrafts(this.sends.namespace);
    clearNewSessionDraftMemory(this.sends.namespace);
    clearExtensionDrafts(this.sends.namespace);
    clearReviewNotes(this.sends.namespace);
    clearFileDraftMemory(this.sends.namespace);
    clearPromptHistory(this.sends.namespace);
    // What names a chat, a folder or a file of that computer, wherever it is kept.
    forgetPinsAndSeen();
    forgetImageSizes();
    forgetPictures();
    forgetMadeFiles();
    stopWatching();
    for (const key of [DIRP_LAST_KEY, DIRP_HOME_KEY]) writeBrowserPreference(key, null);
    this.notificationInbox.clearLocal();
    await Promise.all([
      clearOfflineHistory(this.cacheNamespace),
      clearResourceCache(this.cacheNamespace),
      clearOutboxAsync(undefined, this.sends.namespace),
      clearAttachmentDrafts(this.sends.namespace),
      clearPairingRecovery(this.sends.namespace),
    ]);
    this.sends.syncQueuedCount();
  }

  getStore(): OmpStoreApi {
    return this.store;
  }

  /** The owner's own account of a chat. Asked while the chat is opening, it is the reading the opening takes anyway. */
  peekSessionState(path: string) {
    return this.owner.peekSessionState(path);
  }

  /** See `ChatFrames.onBashOutput`. */
  get onBashOutput(): (listener: BashOutputListener) => () => void {
    return this.frames.onBashOutput;
  }

  /** Side questions (`/btw`) for the open session; see runtime/btw.ts. */
  getBtwStore(): BtwStore {
    return this.events.btwStore;
  }

  /** `isNew`: the chat began here a moment ago, so it is on screen without waiting for the computer. */
  async openSession(path: string, { isNew, jumpToEntry }: { isNew?: boolean; jumpToEntry?: string } = {}): Promise<void> {
    this.resume();
    this.opening.cancelOpeningHistoryPage();
    const generation = ++this.chat.generation;
    this.promptTiming.view(path);
    this.pages.open();
    this.socket.cancelReconnect();
    this.socket.closeSocket();
    this.live.reset();
    this.chat.path = path;
    setTelemetryChat(path);
    track("open");
    void this.sends.maintainLocalPendingSends();
    this.sends.reset();
    this.socket.reset();
    this.recovery.reset();
    clearTimelineMarkers();
    this.store.getState().beginSession(path, isNew);
    if (isNew) this.sends.echoSaved();
    this.extensions.restoreDraft(path);
    this.listing.pinKeptRows();
    this.owner.reset();
    this.socket.syncOffline();
    this.sends.syncQueuedCount();
    this.store.getState().setStaleHistory(null);
    this.upkeep.startOfflineTicker();
    this.socket.startLivenessProbe();
    const reading = this.readingPages.take(path);
    await this.opening.begin(generation, path, isNew || jumpToEntry ? undefined : reading);
  }

  closeSession(): void {
    ++this.chat.generation;
    this.promptTiming.view(null);
    this.pages.close();
    this.opening.cancelOpeningHistoryPage();
    this.socket.cancelReconnect();
    this.socket.stopWatchdog();
    this.socket.stopLivenessProbe();
    this.socket.closeSocket();
    reportChatSocket("none");
    this.live.reset();
    this.chat.path = null;
    this.sends.reset();
    track("close");
    setTelemetryChat(null);
    this.socket.reset();
    this.recovery.reset();
    clearTimelineMarkers();
    this.store.getState().clearSession();
    this.sends.syncQueuedCount();
  }

  /**
   * Re-run a failed turn by sending its user message again, text and images,
   * through the same durable path as every other send. omp's `/retry` builtin
   * would avoid repeating the user bubble, but it only runs through
   * `/api/command`, which refuses a conversation open on the desktop. One
   * mechanism that works for every owner beats two that
   * behave differently depending on where the session happens to live.
   *
   * An image that cannot be recovered aborts the retry: sending the text
   * alone would quietly ask a different question.
   */
  async retryFailedTurn(prompt: UiMessage, target?: string | null): Promise<CommandReceipt | null> {
    const images = await loadMessageImages(prompt, (path) => this.http.fetchAuthed(path));
    return this.sends.sendPrompt(prompt.text, images, target);
  }

  /**
   * Boot the daemon child of the open chat, or of the one at `sessionPath`, while
   * the message for it is still being written or read (src/server/http.rs
   * /api/prewarm). Fire-and-forget: a failure here only costs latency.
   */
  async prewarm(sessionPath = this.chat.path): Promise<void> {
    if (!sessionPath) return;
    try {
      await this.http.request<JsonObject>("/api/prewarm", {
        method: "POST",
        body: JSON.stringify({ sessionPath }),
      });
    } catch {
      // Prewarming is an optimisation; the prompt still works without it.
    }
  }

  /**
   * Forget a cut-off turn's notice (src/server/http.rs /api/interrupted/dismiss),
   * then refresh the list so its row loses the badge. Throws on failure so
   * the caller can say so; nothing is sent to the agent.
   */
  async dismissInterruption(sessionPath: string): Promise<void> {
    await this.http.request<JsonObject>("/api/interrupted/dismiss", {
      method: "POST",
      body: JSON.stringify({ sessionPath }),
    });
    void this.listing.refreshSessions();
  }

  /** Slash-command catalogue for the composer palette. */
  async loadCommands(): Promise<unknown[]> {
    const sessionPath = this.chat.path;
    if (!sessionPath) return [];
    try {
      const data = await this.http.request<JsonObject>("/api/rpc", {
        method: "POST",
        body: JSON.stringify({
          sessionPath,
          command: "get_available_commands",
          params: {},
        }),
      });
      const payload = (data.data ?? data.result ?? data) as JsonObject;
      const list = Array.isArray(payload)
        ? payload
        : (payload.commands as unknown);
      if (!Array.isArray(list)) return [];
      // Return raw entries preserving aliases, input, subcommands, source for classifyCommand.
      return list.filter((entry) => entry !== null && entry !== undefined);
    } catch {
      return [];
    }
  }

  async execRpc(
    command: string,
    params: Record<string, unknown> = {},
  ): Promise<unknown> {
    const sessionPath = this.chat.path;
    if (!sessionPath) throw new Error("no session");
    const result = await this.http.request<JsonObject>("/api/rpc", {
      method: "POST",
      body: JSON.stringify({ sessionPath, command, params }),
    });
    if (result.ok !== false && ["set_model", "set_thinking_level", "set_fast_mode"].includes(command) && sessionPath === this.chat.path) {
      await this.owner.seedQueuedMessages(this.chat.generation, sessionPath);
    }
    return result;
  }

  /**
   * Cancel omp's pending auto-retry (the turn then ends with the provider
   * error). Resolves to a refusal to show, or null once cancelled. The line is
   * cleared at once because omp's own end event for a cancelled backoff is not
   * guaranteed, and a countdown left running after Cancel reads as ignored.
   */
  async abortRetry(): Promise<string | null> {
    const path = this.chat.path;
    const result = (await this.execRpc("abort_retry")) as JsonObject;
    if (result.ok === false) return typeof result.error === "string" ? result.error : "Couldn't cancel the retry";
    if (path === this.chat.path) this.store.getState().setAutoRetry(null);
    return null;
  }

  /**
   * Drop the exact held occurrence selected from the owner's snapshot. The
   * chip list re-arrives as a `queue_update`; matching text is never identity.
   * Tell the owner about Remove before it acts. If we wait until the
   * reply to discard the draft, a disconnect can put it on another phone.
   */
  async removeQueuedMessage(queue: "steering" | "followUp", message: string, itemId: string, restore = true): Promise<{
    removed: boolean; withdrawn: WithdrawnQueue; namespace: string; sessionPath: string | null;
  }> {
    const namespace = this.sends.namespace;
    const sessionPath = this.chat.path;
    const gen = this.chat.generation;
    const { queuedMessages, apply } = this.store.getState();
    const had = new Map<string, boolean>();
    for (const { commandId, state, receipt } of this.sends.getSavedPrompts()) {
      if (state === "failed") had.set(`local:${commandId}`, false);
      else if (receipt) had.set(`local:${commandId}`, receipt.createdAt + this.state.clockShift <= this.owner.queueAsOf);
    }
    const sent = sentBehind(queuedMessages, this.store.getState().transcript.waiting, itemId, had);
    const result = (await this.execRpc("remove_queued_message", { itemId, queue, ...(!restore && { discard: true }) })) as JsonObject;
    const data = result.data as JsonObject | undefined;
    // Another phone may have sent these same words. When the owner knows
    // the command it took back, no other local bubble is evidence for it.
    if ((data?.removed === true || data?.recoveryPending === true) && sessionPath && this.chat.isCurrent(gen, sessionPath)) {
      const id = typeof data.commandId === "string" ? `local:${data.commandId}` : sent;
      apply({ type: "withdrawn", ...(id ? { id } : { texts: [message] }) });
    }
    if (data?.recoveryPending === true && sessionPath) {
      if (restore) await this.sends.recoverWithdrawnQueue(sessionPath, namespace);
      else await this.sends.acknowledgeQueueRecovery(sessionPath, typeof data.recoveryId === "string" ? data.recoveryId : undefined, namespace);
      return { removed: true, namespace, sessionPath, withdrawn: { messages: [], imagesDropped: false, truncated: false } };
    }
    return {
      removed: data?.removed === true, namespace, sessionPath,
      withdrawn: {
        messages: [{ text: typeof data?.text === "string" ? data.text : message, images: parseQueueImages(data?.images) }],
        imagesDropped: data?.imagesDropped === true, truncated: data?.truncated === true,
        recoveryId: typeof data?.recoveryId === "string" ? data.recoveryId : undefined,
      },
    };
  }

  /**
   * Move a held follow-up to the steering queue so it lands at the next
   * opportunity. Never falls back to `steer`: that would enqueue a duplicate.
   */
  async promoteQueuedMessage(_message: string, itemId: string): Promise<boolean> {
    if (!this.chat.path || !selectCanPromoteQueuedMessage(this.store.getState(), this.chat.path))
      throw new Error("Queued messages can’t be sent right now.");
    const result = (await this.execRpc("promote_queued_message", { itemId })) as JsonObject;
    return (result.data as JsonObject | undefined)?.promoted === true;
  }

  /**
   * Run a `goal` op (get/create/resume/pause/drop) on the active session and
   * show its result at once; the `goal_updated` that follows agrees with it.
   */
  async runGoal(op: "get" | "create" | "resume" | "pause" | "drop", params: { objective?: string; token_budget?: number } = {}): Promise<GoalSnapshot | null> {
    const sessionPath = this.chat.path;
    const gen = this.chat.generation;
    const result = (await this.execRpc("goal", { op, ...params })) as JsonObject;
    if (sessionPath && this.chat.isCurrent(gen, sessionPath) && this.store.getState().sessionPath === sessionPath) {
      const state = this.store.getState();
      state.setGoal(reduceGoal(state.goal, result.data));
    }
    return this.store.getState().goal;
  }

  /**
   * Abort `target` (default: the active session). Same tap-time capture as
   * sendPrompt: stopping session A must never abort session B just because a
   * switch landed in between.
   *
   * Resolves `false` only when the daemon says no agent was running (its
   * process had already exited; the daemon settles the stale turn and pushes
   * the idle state itself), `true` otherwise.
   *
   * Messages omp was still holding are withdrawn rather than run after the
   * stop (`restoreQueue`). Their chips and optimistic echoes go, and
   * `onWithdrawn` receives their original text and photos for the composer; their receipts settle
   * as stopped, so the outbox never re-sends them.
   */
  async abortTurn(target?: string | null, onWithdrawn?: (
    withdrawn: WithdrawnQueue, destination: { namespace: string; sessionPath: string },
  ) => void | Promise<void>): Promise<boolean> {
    const sessionPath = target ?? this.chat.path;
    const namespace = this.sends.namespace;
    const gen = this.chat.generation;
    if (!sessionPath) return true;
    try {
      if (selectSessionCapability(this.store.getState(), sessionPath, "stop") === false)
        throw new Error("This agent can only be stopped on your computer.");
      const result = await this.http.request<JsonObject>("/api/abort", {
        method: "POST",
        body: JSON.stringify({ sessionPath, restoreQueue: true }),
      });
      const withdrawn = parseWithdrawnQueue(result?.withdrawn);
      if (withdrawn) {
        const state = this.store.getState();
        if (this.chat.isCurrent(gen, sessionPath) && state.sessionPath === sessionPath) {
          // omp's queue is empty now; an older passive seed must not refill it.
          this.owner.refuseQueueSeed();
          state.setQueuedMessages(NO_QUEUED_MESSAGES);
          state.apply({ type: "withdrawn", texts: withdrawn.messages.map((message) => message.text) });
        }
        if (withdrawn.recoveryPending) await this.sends.recoverWithdrawnQueue(sessionPath, namespace);
        else {
          if (withdrawn.messages.length || withdrawn.imagesDropped || withdrawn.truncated) {
            if (onWithdrawn) await onWithdrawn(withdrawn, { namespace, sessionPath });
            else await restoreWithdrawnDraft(sessionPath, withdrawn, namespace);
          }
          // Stop already succeeded; a failed acknowledgement only means the
          // journal replays this record, which the draft de-duplicates.
          await this.sends.acknowledgeQueueRecovery(sessionPath, withdrawn.recoveryId, namespace).catch(() => undefined);
        }
      }
      return result?.stopped !== false;
    } catch (error) {
      if (!this.chat.isCurrent(gen, sessionPath)) throw error;
      this.store
        .getState()
        .setError(errorMessage(error, "Could not stop the agent"));
      throw error;
    }
  }

  sendAgentCommand(command: string, agentId = "", text?: string): void {
    this.socket.sendSocketFrame({ type: "agent-cmd", cmd: command, agentId, text });
  }

  // What the screens ask of one unit. Each is documented where it is done.

  getSavedPrompts(): readonly QueuedPrompt[] {
    return this.sends.getSavedPrompts();
  }
  getReceiptScope(): string {
    return this.sends.getReceiptScope();
  }
  sendPrompt(
    text: string,
    images?: readonly { data: string; mimeType: string }[],
    target?: string | null,
    onSaved?: () => Promise<boolean> | void,
    delivery?: PromptDelivery,
    beforeSave?: BeforeSave,
    after?: string,
  ): Promise<CommandReceipt | null> {
    return this.sends.sendPrompt(text, images, target, onSaved, delivery, beforeSave, after);
  }
  acknowledgeQueueRecovery(sessionPath: string, recoveryId?: string, namespace?: string): Promise<void> {
    return this.sends.acknowledgeQueueRecovery(sessionPath, recoveryId, namespace);
  }
  /** Phone clock minus the computer's, as of the latest daemon frame (0 before
   * any). Transcript timestamps are the computer's; add this to compare them
   * with this device's. */
  getClockShift(): number {
    return this.state.clockShift;
  }

  loadSessions(options?: SessionListingOptions): Promise<void> {
    return this.listing.loadSessions(options);
  }
  querySwitcherSessions(query: Parameters<SessionListing["querySwitcherSessions"]>[0]): Promise<OmpSessionSummary[]> {
    return this.listing.querySwitcherSessions(query);
  }
  querySwitcherSessionsPage(query: Parameters<SessionListing["querySwitcherSessionsPage"]>[0]): Promise<OmpSessionListingPage> {
    return this.listing.querySwitcherSessionsPage(query);
  }
  keepRow(path: string, onGone: () => void): () => void {
    return this.listing.keepRow(path, onGone);
  }
  startSessionsPolling(intervalMs = 3_000): void {
    this.resume();
    this.feed.startSessionsPolling(intervalMs);
  }
  stopSessionsPolling(): void {
    this.feed.stopSessionsPolling();
  }
  browseSessions(): () => void {
    return this.feed.browseSessions();
  }
  isSessionsSocketOpen(): boolean {
    return this.feed.isSessionsSocketOpen();
  }

  setAtBottom(atBottom: boolean, lowerHalf?: boolean): void {
    this.pages.setAtBottom(atBottom, lowerHalf);
  }
  setViewportMetrics(read: (() => ViewportMetrics | null) | null): void {
    this.pages.setViewportMetrics(read);
  }
  prefetchEarlier(): void {
    this.pages.prefetchEarlier();
  }
  loadEarlier(): Promise<boolean> {
    return this.pages.loadEarlier();
  }
  loadLater(): Promise<boolean> {
    return this.pages.loadLater();
  }
  readEditablePrompt(sessionPath: string, entryId: string, endOffset: number | null): Promise<UiMessage | null> {
    return this.pages.readEditablePrompt(sessionPath, entryId, endOffset);
  }
  revealEntry(entryId: string, shouldApply?: () => boolean): Promise<RevealResult> {
    return this.pages.revealEntry(entryId, shouldApply);
  }
  releaseRevealedEntry(entryId: string, shouldApply?: () => boolean): void {
    this.pages.releaseRevealedEntry(entryId, shouldApply);
  }
  jumpToLatest(shouldApply?: () => boolean): Promise<boolean> {
    return this.pages.jumpToLatest(shouldApply);
  }
  reloadBranch(keepsPlace?: boolean): Promise<boolean> {
    return this.recovery.reloadBranch(keepsPlace);
  }
  reloadHistory(why?: "manual" | "changed"): Promise<void> {
    return this.recovery.reloadHistory(why);
  }

  applyPlanModeReply(sessionPath: string, state: PlanModeState): void {
    this.owner.applyPlanModeReply(sessionPath, state);
  }
  prepareEditorDraft(path: string, text: string): boolean {
    return this.extensions.prepareEditorDraft(path, text);
  }
  consumeEditorDraft(path: string, id: string): void {
    this.extensions.consumeEditorDraft(path, id);
  }
  answerExtensionDialog(id: string, response: ExtensionDialogResponse, expectedSession?: string | null): Promise<void> {
    return this.extensions.answerExtensionDialog(id, response, expectedSession);
  }
  noteUserActivity(): void {
    this.socket.noteUserActivity();
  }

  /**
   * Undo dispose() for the component that owns this instance. StrictMode runs
   * App's dispose cleanup between its two effect setups; a chat booted from a
   * deep link never starts polling or opens a listing on its own, so without
   * an explicit resume its listing was never fetched (empty switcher, header
   * reading "Session"). Listing entry points stay inert while disposed (a
   * retired credential's controller must not fetch), and dispose() already
   * advanced the lifetime, so reads begun before it stay fenced.
   */
  resume(): void {
    this.chat.disposed = false;
    this.upkeep.bindVisibility();
    this.upkeep.startOfflineTicker();
  }
  dispose(): void {
    this.chat.disposed = true;
    this.promptTiming.reset();
    this.http.retire();
    this.listing.retire();
    this.stopSessionsPolling();
    this.notificationInbox.stop();
    this.upkeep.stopOfflineTicker();
    this.socket.stopLivenessProbe();
    this.socket.stopWatchdog();
    this.upkeep.unbindVisibility();
    this.closeSession();
  }
}
