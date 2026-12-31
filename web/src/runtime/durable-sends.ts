import type { PromptDelivery } from "../domain/send-mode";
import { withLocalSendOwner } from "../domain/local-send-provenance";
import { createUserMessage, entryToUiMessage, typedText } from "../domain/messages";
import { isJsonObject, type JsonObject, type OmpMessage } from "../domain/protocol";
import { track } from "../platform/telemetry";
import { restoreWithdrawnDraft } from "../app/composer/withdrawn-draft";
import { showToast } from "../app/Notices";
import { UNCERTAIN_SEND_TOAST } from "../app/send-copy";
import type { CommandReceipt, ReceiptResponse } from "./api-types";
import { isPendingIntent, madeBetween, shownPrompts, wasWithdrawn } from "./browser-pending-presentation";
import { offlineReply } from "./offline-reply";
import { promptPath, retainedReceiptBinding, validateBoundReceiptResponse, validatePromptResponse } from "./command-receipt";
import { errorMessage, type DaemonRequests } from "./daemon-requests";
import { acknowledgeNativeSave, usesNativeOutbox } from "./native-outbox";
import {
  applyReceipt,
  assertDispatchCurrent,
  captureQueueScope,
  enqueue,
  flush,
  getImages,
  getOfflineQueueNamespace,
  getQueued,
  getSnapshot as getOutboxSnapshot,
  hasUnsent,
  maintainPendingSends,
  pending,
  pendingAll,
  queuedCount,
  queueOpening,
  rememberShown,
  sameQueuedIntent,
  subscribeQueue,
  wakeNativeSender,
  type BeforeSave,
  type QueuedPrompt,
} from "./offline-queue";
import { selectSessionCapability, type OmpStoreApi } from "./omp-store";
import type { OpenChat } from "./open-chat";
import type { PromptTiming } from "./prompt-timing";
import { consumeReceiptAbsenceBody } from "./receipt-absence-body";
import { deliveryFailed, turnOutcome } from "./receipt-outcome";
import type { ServerVersion } from "./server-version";
import type { StateIngress } from "./state-ingress";
import { isSentHere, type WaitingSends } from "./transcript-record";
import { parseWithdrawnQueue, type WithdrawnQueue } from "./withdrawn-queue";

/**
 * The one-second ticker asks how sent messages stand: at first every second for
 * those the computer may not have. The socket tells when there is news of the
 * rest, and a look every this many ticks is in case that got lost. Until then
 * each message was asked for every second until its turn ended, and on Android
 * scheduled a job each time.
 */
const RECEIPT_CHECK_TICKS = 30;
/**
 * A lost answer is made up for within seconds. After this long the message is
 * still being uploaded or never arrived, which asking every second does not
 * change: then only every `UNSURE_CHECK_TICKS`. omp taking it is news at once.
 */
const UNSURE_FRESH_MS = 8_000;
const UNSURE_CHECK_TICKS = 5;
/** The computer writes an outcome down up to a second after it told of the end, so a few ticks ask again. */
const OUTCOME_TICKS = 3;
/** An unconfirmed message the computer still does not know after this long waits for news like any other. */
const UNCONFIRMED_ASK_MS = 60_000;

function isNetworkError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  const lower = msg.toLowerCase();
  return (
    lower.includes("network") ||
    lower.includes("failed to fetch") ||
    lower.includes("load failed") ||
    lower.includes("fetch failed") ||
    msg.includes("TypeError") ||
    lower.includes("timed out") ||
    lower.includes("timeout")
  );
}

export interface DurableSendsOptions {
  store: OmpStoreApi;
  chat: OpenChat;
  http: DaemonRequests;
  version: Pick<ServerVersion, "ensureReceiptProtocol">;
  state: StateIngress;
  timing: PromptTiming;
  /** The outbox of this pairing's credential. */
  namespace: string;
  /** Whose the bubbles painted here are: what the transcript later proves a local send with. */
  sender: object;
  /** Bring the window to the end of the chat, where a message was just added. */
  showNewest: () => void;
  /** The computer took a message, so it is there. */
  onDelivered: () => void;
}

/**
 * The messages sent from this phone: saved before anything is painted, handed
 * to the computer from the outbox, asked after until their outcome is known,
 * and taken back into the draft when omp gave them up.
 *
 * Everything here is fenced by the credential's outbox (`namespace`) as well as
 * by the open chat: a pairing can be replaced while a request is on its way.
 */
export class DurableSends {
  private readonly store: OmpStoreApi;
  private readonly chat: OpenChat;
  private readonly http: DaemonRequests;
  private readonly version: Pick<ServerVersion, "ensureReceiptProtocol">;
  private readonly state: StateIngress;
  private readonly timing: PromptTiming;
  readonly namespace: string;
  private readonly sender: object;
  private readonly showNewest: () => void;
  private readonly onDelivered: () => void;
  /** Sessions whose journal replay is running; one loop per namespace and session. */
  private readonly queueRecoveryInFlight = new Set<string>();
  /** The user message omp has begun to take, until its end is heard too. */
  private hearing: string | null = null;
  private stopWatchingRows?: () => void;
  private retryLookup?: () => void;
  private reconcilingReceipts = false;
  private outcomeTicks = 0;
  /** The opening of a chat whose messages have been asked after. */
  private askedGeneration = -1;
  private openingCheck?: { path?: string; cancel: () => void };
  private maintainingPendingSends = false;

  constructor(options: DurableSendsOptions) {
    this.store = options.store;
    this.chat = options.chat;
    this.http = options.http;
    this.version = options.version;
    this.state = options.state;
    this.timing = options.timing;
    this.namespace = options.namespace;
    this.sender = options.sender;
    this.showNewest = options.showNewest;
    this.onDelivered = options.onDelivered;
  }

  /** Another chat is opened: what omp was hearing there is not said to an end here. */
  reset(): void {
    this.hearing = null;
    this.openingCheck?.cancel();
    this.openingCheck = undefined;
    this.stopWatchingRows?.();
    this.stopWatchingRows = undefined;
    const { path, generation } = this.chat;
    if (!path) return;
    // Either the saved page or the receipt can get here first. Do not wait
    // for a render or for the chat to close: the phone can be killed too.
    const asked = new Set<string>(), retried = new Set<string>();
    let looking: AbortController | undefined;
    const record = () => {
      const { sessionPath, queuedMessages, historyCursor, transcript: { saved, waiting } } = this.store.getState();
      if (!saved.length || sessionPath !== path || !this.getReceiptScope()) return;
      const entries = this.getSavedPrompts().filter(entry => entry.sessionPath === path && !wasWithdrawn(entry, queuedMessages));
      if (this.timing.pending) this.timing.transcript(path, saved, entries);
      const shown = shownPrompts(saved, entries, waiting, this.state.clockShift);
      if (shown.size) return rememberShown(this.namespace, shown); // notifies this subscription
      // A late receipt can describe an echo newer than this entire page.
      // Only look further UP. Taking that echo away now leaves a hole until
      // we have read forward to its row (replay 60).
      const first = saved[0]?.createdAt?.getTime();
      if (looking || this.retryLookup || historyCursor === null || first === undefined) return;
      const next = entries.find(entry => !entry.shownRow && entry.receiptBinding && entry.receipt
        && entry.receipt.createdAt < first && turnOutcome(entry) === "interrupted" && !asked.has(entry.commandId));
      if (!next) return;
      asked.add(next.commandId);
      looking = new AbortController();
      const { signal } = looking;
      void this.locatePrompt(next, signal).catch(error => {
        // The phone can lose this GET too. Give a transport failure one
        // more try on the next receipt check, not on every transcript change.
        if (signal.aborted || !isNetworkError(error) || retried.has(next.commandId)) return;
        retried.add(next.commandId);
        this.retryLookup = () => {
          this.retryLookup = undefined;
          asked.delete(next.commandId);
          record();
        };
      }).finally(() => {
        looking = undefined;
        if (!signal.aborted && this.chat.isCurrent(generation, path)) record();
      });
    };
    const rows = this.store.subscribe((now, before) => {
      if (now.transcript.saved !== before.transcript.saved || now.historyCursor !== before.historyCursor) record();
    });
    const queue = subscribeQueue(record);
    this.stopWatchingRows = () => { rows(); queue(); looking?.abort(); this.retryLookup = undefined; };
  }

  /** A positive answer only changes the projection. A different turn,
   * another pairing or an ambiguous match leaves the words recoverable. */
  private async locatePrompt(intent: QueuedPrompt, signal: AbortSignal): Promise<void> {
    const reply = await this.inspectCommandReceipt(intent, undefined, signal);
    if (signal.aborted || !reply?.written || this.chat.path !== intent.sessionPath) return;
    const entry = this.getSavedPrompts().find(item => sameQueuedIntent(item, intent));
    if (!entry?.receipt || !entry.receiptBinding || entry.shownRow || turnOutcome(entry) !== "interrupted") return;
    validateBoundReceiptResponse(reply, entry);
    const { receipt, written: { id, at } } = reply;
    const first = this.store.getState().transcript.saved[0]?.createdAt?.getTime();
    if (entry.state !== receipt.state || entry.receipt.state !== receipt.state || entry.receipt.code !== receipt.code || entry.receipt.createdAt !== receipt.createdAt
      || entry.receipt.updatedAt !== receipt.updatedAt || typeof id !== "string" || !id || !Number.isSafeInteger(at)
      || at < receipt.createdAt || at > receipt.updatedAt || first === undefined || at >= first) return;
    rememberShown(this.namespace, new Map([[entry, { id, at }]]));
  }

  /** This subscription belongs to the pairing, not the chat's row watcher. */
  watchTiming(): () => void {
    const current = captureQueueScope(this.namespace);
    return subscribeQueue(() => {
      if (!this.timing.pending) return;
      if (!current() || !this.getReceiptScope()) return this.timing.reset();
      for (const entry of this.getSavedPrompts()) this.timing.receipt(entry);
    });
  }

  syncQueuedCount(): void {
    const path = this.chat.path;
    const count = path
      ? pending(path, this.namespace).length
      : queuedCount(undefined, this.namespace);
    this.store.getState().setQueuedCount(count);
  }

  async flushQueue(): Promise<void> {
    const namespace = this.namespace;
    const scope = this.getReceiptScope();
    const queueCurrent = captureQueueScope(namespace);
    const isCurrent = () => Boolean(scope) && queueCurrent() && scope === this.getReceiptScope();
    await flush(
      async (entry: QueuedPrompt, signal: AbortSignal) => {
        const images = await getImages(entry.commandId, namespace);
        await assertDispatchCurrent(entry, namespace, isCurrent);
        const data = await this.http.request<JsonObject>("/api/prompt", {
          method: "POST",
          signal,
          body: JSON.stringify({
            commandId: entry.commandId,
            sessionPath: promptPath(entry),
            text: entry.text,
            recoveryIds: entry.recoveryIds,
            ...(images.length > 0 ? { images } : {}),
            ...(entry.delivery ? { delivery: entry.delivery } : {}),
          }),
        });
        const response = validatePromptResponse(data, entry);
        if (isCurrent()) this.timing.receipt({ ...entry, ...response, state: response.receipt.state });
        return response;
      },
      {
        namespace,
        isCurrent,
        checkProtocol: () => this.version.ensureReceiptProtocol(),
        isTransient: (error) => isNetworkError(error),
        onDropped: (entry) => {
          // A failed send is shown once, by its "Not sent" bubble; only an
          // unconfirmed delivery (no failure to retry) needs the banner too.
          if (entry.state === "uncertain") {
            this.store.getState().setError(UNCERTAIN_SEND_TOAST);
          }
          this.syncQueuedCount();
        },
      },
    );
    this.syncQueuedCount();
  }

  async maintainLocalPendingSends(): Promise<void> {
    if (this.maintainingPendingSends || usesNativeOutbox()) return;
    const namespace = this.namespace;
    const scope = this.getReceiptScope();
    const generation = this.chat.generation;
    const queueCurrent = captureQueueScope(namespace);
    const isCurrent = () => Boolean(scope) && queueCurrent() && scope === this.getReceiptScope() && generation === this.chat.generation;
    if (!isCurrent()) return;
    this.maintainingPendingSends = true;
    try {
      await maintainPendingSends(namespace, isCurrent);
      if (isCurrent()) this.syncQueuedCount();
    } catch {
      // With slow storage as the app starts this said "Your saved prompt was kept" to somebody who had not sent anything.
      if (isCurrent() && pendingAll(this.namespace).length > 0) {
        this.store.getState().setError("Local send status couldn't be updated. Your saved prompt was kept.");
      }
    } finally {
      this.maintainingPendingSends = false;
    }
  }

  // The socket and the history page can both beat the outbox. Wait for
  // its first full snapshot, not a particular read: Android can replace
  // one already in flight. A foreground check covers every chat.
  private checkWhenOpen(path?: string): void {
    if (this.openingCheck) {
      if (!path) this.openingCheck.path = undefined;
      return;
    }
    const current = captureQueueScope(this.namespace);
    const cancel = subscribeQueue(() => {
      if (queueOpening(this.namespace)) return;
      const request = this.openingCheck;
      this.openingCheck = undefined;
      cancel();
      if (request && current() && this.getReceiptScope()) void this.reconcileReceipts(request.path);
    });
    this.openingCheck = { path, cancel };
  }

  /** Ask the computer how unfinished sends stand; `unsureAt`, a tick: those it may not have, as far as they are due. */
  async reconcileReceipts(sessionPath?: string, unsureAt?: number): Promise<void> {
    this.retryLookup?.();
    const onlyUnsure = unsureAt !== undefined;
    if (queueOpening(this.namespace)) {
      if (!onlyUnsure && this.getReceiptScope()) this.checkWhenOpen(sessionPath);
      return;
    }
    const isDue = ({ state, updatedAt }: QueuedPrompt) => {
      const age = Date.now() - updatedAt;
      return (state === "saved" || state === "dispatching" || state === "uncertain" && age < UNCONFIRMED_ASK_MS)
        && (age < UNSURE_FRESH_MS || unsureAt! % UNSURE_CHECK_TICKS === 0);
    };
    const open = pendingAll(this.namespace).filter((entry) => !entry.editToken
      && (!sessionPath || entry.sessionPath === sessionPath) && (!onlyUnsure || isDue(entry)));
    if (open.length === 0) return;
    if (sessionPath && sessionPath === this.chat.path) this.askedGeneration = this.chat.generation;
    if (usesNativeOutbox()) {
      await wakeNativeSender(open.flatMap((entry) => entry.state === "saved" ? [] : [entry.commandId]), this.namespace);
      this.syncQueuedCount();
      return;
    }
    if (this.reconcilingReceipts) {
      // The answer on its way can be older than the news this was called for.
      if (!onlyUnsure) this.outcomeTicks ||= 1;
      return;
    }
    // Nobody but this phone knows of one that was never sent.
    const candidates = open.filter((entry) => entry.state !== "saved");
    if (candidates.length === 0) return;
    this.reconcilingReceipts = true;
    const namespace = this.namespace;
    const scope = this.getReceiptScope();
    const generation = this.chat.generation;
    const queueCurrent = captureQueueScope(namespace);
    const isCurrent = () => Boolean(scope) && queueCurrent() && scope === this.getReceiptScope() && generation === this.chat.generation;
    try {
      for (const entry of candidates) {
        try {
          if (!isCurrent()) break;
          const response = await this.getReceipt(entry);
          if (response) {
            await applyReceipt(entry, response, namespace, isCurrent);
            // We may have missed the withdrawal, and the whole agent, while offline.
            if (response.receipt.code === "queued_message_removed" && this.chat.path === entry.sessionPath && isCurrent()) {
              this.store.getState().apply({ type: "withdrawn", id: `local:${entry.commandId}` });
            }
          }
          // After the app dies a dispatch keeps its lease. During that
          // minute another phone's identical prompt is not our receipt.
          else if (isPendingIntent(entry) && isCurrent()) this.store.getState().noteNeverArrived(entry.commandId);
        } catch {
          // Keep the existing state. An unavailable reconciliation route is not
          // evidence that the command failed or should be replayed.
        }
      }
      this.syncQueuedCount();
    } finally {
      this.reconcilingReceipts = false;
    }
  }

  /** The opened chat's first page is here. Its connection asks as it opens, and once will do. */
  reconcileOpened(path: string): void {
    if (this.askedGeneration !== this.chat.generation) void this.reconcileReceipts(path);
  }

  /** Stable local intent snapshot; presentation must not infer IDs from transcript text. */
  getSavedPrompts(): readonly QueuedPrompt[] {
    return getOutboxSnapshot(this.namespace);
  }

  getReceiptScope(): string {
    return !this.chat.disposed && this.namespace === getOfflineQueueNamespace()
      ? JSON.stringify([this.http.baseUrl, this.namespace]) : "";
  }

  /** On-demand observation only, including native mode: never wake or mutate delivery. */
  async inspectCommandReceipt(intent: QueuedPrompt, previous?: ReceiptResponse, locate?: AbortSignal): Promise<ReceiptResponse | null> {
    const scope = this.getReceiptScope();
    const generation = this.chat.generation;
    const isCurrent = captureQueueScope(this.namespace);
    const retained = () => this.getSavedPrompts().find(entry => sameQueuedIntent(entry, intent));
    if (!scope || !retained()) throw new Error("Send details are no longer in the current scope");
    const response = await this.getReceipt(intent, locate);
    const current = retained();
    if (!isCurrent() || scope !== this.getReceiptScope() || generation !== this.chat.generation || !current)
      throw new Error("Send details scope changed");
    if (!response) return null;
    // Observation is read-only, but must respect evidence established during its GET.
    validateBoundReceiptResponse(response, current);
    if (previous) validateBoundReceiptResponse(response, {
      ...current, receipt: previous.receipt, receiptBinding: previous.receiptBinding,
    });
    return response;
  }

  private async getReceipt(intent: QueuedPrompt, locate?: AbortSignal): Promise<ReceiptResponse | null> {
    retainedReceiptBinding(intent);
    const response = await this.http.fetchAuthed(
      `/api/receipts/${encodeURIComponent(intent.commandId)}?session=${encodeURIComponent(intent.sessionPath)}${locate ? "&written=true" : ""}`,
      { method: "GET", cache: "no-store", signal: locate },
    );
    if (response.status === 404) {
      await consumeReceiptAbsenceBody(response);
      return null;
    }
    if (!response.ok) throw new Error(await this.http.failureDetail(response));
    return validateBoundReceiptResponse(await response.json(), intent);
  }

  /** One tick of the one-second ticker, with the computer in reach as far as anyone knows. */
  checkReceipts(tick: number): void {
    const isDue = this.outcomeTicks > 0;
    if (isDue) this.outcomeTicks -= 1;
    if (tick % RECEIPT_CHECK_TICKS === 0) void this.reconcileReceipts();
    else if (isDue && this.chat.path) void this.reconcileReceipts(this.chat.path);
    else void this.reconcileReceipts(undefined, tick);
  }

  /** Send again what was saved and not sent. Android's sender retries by itself, and `checkReceipts` wakes it. */
  flushSaved(): void {
    if (!usesNativeOutbox() && hasUnsent(this.namespace)) void this.flushQueue();
  }

  /**
   * Send a prompt to `target` (default: the active session).
   *
   * WHY the explicit target: the composer used to call this with no session
   * at all, so the POST went to whatever `activeSession` happened to be when
   * the async body ran. A fast session switch between tap and send retargeted
   * the message into the newly-opened session — and with two identically
   * named rows nothing on screen revealed the switch. The tap-time path wins;
   * `activeSession` is only the fallback.
   *
   * `onSaved` fires the moment the outbox durably owns the prompt, BEFORE any
   * network work. The composer clears on it: waiting for the delivery receipt
   * left the text sitting in the input for a full round trip after its bubble
   * had already appeared, which is the opposite of how sending should feel.
   *
   * `delivery` is how the message joins a turn already running (steer, queue
   * or stop-and-send). It is stored with the durable intent, so a replay
   * keeps it; idle sends pass none.
   */
  async sendPrompt(
    text: string,
    images: readonly { data: string; mimeType: string }[] = [],
    target?: string | null,
    onSaved?: () => Promise<boolean> | void,
    delivery?: PromptDelivery,
    beforeSave?: BeforeSave,
    after?: string,
  ): Promise<CommandReceipt | null> {
    const started = performance.now();
    const sessionPath = target ?? this.chat.path;
    const gen = this.chat.generation;
    const trimmed = text.trim();
    if (!sessionPath || (!trimmed && images.length === 0)) return null;
    if (getOfflineQueueNamespace() !== this.namespace)
      throw new Error("Pairing changed. This message wasn't sent and your draft was kept.");
    if (selectSessionCapability(this.store.getState(), sessionPath, "send") === false)
      throw new Error("This chat can’t take messages right now.");

    // Always attempt delivery. The outbox already owns the prompt durably, and
    // a transient failure keeps it queued; short-circuiting on the platform's
    // offline hint parked every message as "Saved offline" on a phone whose
    // WebView misreported connectivity while the daemon answered fine.
    // Persist the complete intent, including image bytes, before painting an
    // optimistic message or allowing Composer to clear its draft. Capacity or
    // storage failures therefore leave both text and attachments recoverable.
    const namespace = this.namespace;
    const echoScope = this.getReceiptScope();
    const echoQueueCurrent = captureQueueScope(namespace);
    const echoCurrent = () => echoQueueCurrent() && this.chat.isCurrent(gen, sessionPath) && echoScope === this.getReceiptScope();
    const { agentWorking, streamingMessage } = this.store.getState();
    const eligible = echoCurrent() && document.visibilityState === "visible" && !delivery && !agentWorking && !streamingMessage && !trimmed.startsWith("/");
    this.timing.view(this.chat.path);
    let saving: string | undefined;
    const entry = await enqueue({
      sessionPath,
      text: trimmed,
      after: after ?? offlineReply(this.store.getState(), sessionPath),
      images,
      namespace,
      ...(delivery ? { delivery } : {}),
    }, (path, id) => {
      const recoveryIds = beforeSave?.(path, id);
      // Native delivery can beat even the save acknowledgement.
      if (echoQueueCurrent() && this.getReceiptScope()) {
        saving = id;
        this.timing.start(id, started, path, eligible);
      }
      return recoveryIds;
    }).catch(error => {
      if (saving) this.timing.interrupted(saving);
      throw error;
    });
    this.timing.saved(entry);
    track("send", {
      cmd: entry.commandId, stage: "saved", ms: Math.round(performance.now() - started),
      chars: trimmed.length, images: images.length, delivery, working: this.store.getState().agentWorking,
    });
    const savedAt = entry.createdAt;
    const savedReceipt: CommandReceipt = {
      commandId: entry.commandId,
      sessionPath,
      state: "saved",
      createdAt: savedAt,
      updatedAt: savedAt,
      error: "Saved locally; delivery has not started.",
    };
    const current = this.store.getState();
    // A recovered draft can acknowledge a command already in the transcript.
    // Only locally saved work needs an echo, keyed by the durable command ID
    // so an offline retry cannot append the same optimistic bubble twice.
    if (current.sessionPath === sessionPath && entry.state === "saved") {
      this.echo(entry, echoCurrent, echoScope);
      // The message stands at the live edge, so the window has to reach it.
      if (current.evictedBottom > 0) this.showNewest();
    }
    const draftCommit = onSaved?.();
    if (draftCommit) {
      // Keep retry identity until photo-draft clearing also commits. A process
      // death between native save and that IDB write must not resend a photo.
      void draftCommit.then((cleared) => {
        if (cleared) acknowledgeNativeSave(entry, namespace);
      }).catch(() => undefined);
    } else acknowledgeNativeSave(entry, namespace);
    // Saving it already woke Android's sender. A second wake while that one was
    // sending had it go through every unfinished message again.
    if (usesNativeOutbox()) this.syncQueuedCount();
    else await this.flushQueue();
    const delivered = await getQueued(entry.commandId, namespace);
    track("send", {
      cmd: entry.commandId, stage: delivered?.receipt?.state ?? "waiting", code: delivered?.receipt?.code,
      ms: Math.round(performance.now() - started),
    });
    if (!delivered?.receipt) {
      this.timing.waiting(entry.commandId);
      return savedReceipt;
    }
    // Native delivery can return its bound receipt without our HTTP callback.
    if (echoQueueCurrent()) this.timing.receipt(delivered);
    if (this.chat.isCurrent(gen, sessionPath)) {
      if (delivered.state === "uncertain") {
        this.store.getState().setError(UNCERTAIN_SEND_TOAST);
      } else if (deliveryFailed(delivered)) {
        // The failed bubble already carries the reason, Retry and Remove.
        this.store.getState().setError(null);
      } else {
        this.store.getState().setError(null);
        this.onDelivered();
      }
    }
    return delivered.receipt;
  }

  private echo(entry: QueuedPrompt, isCurrent: () => boolean, scope: string): void {
    const { agentWorking, transcript, apply } = this.store.getState();
    const echo = createUserMessage(entry.text, entry.commandId, entry.createdAt, entry.imageCount);
    apply({
      type: "sent", waits: agentWorking || transcript.live !== null,
      message: isCurrent() ? withLocalSendOwner(echo, entry, scope, this.sender, isCurrent) : echo,
    });
  }

  /** The chat was opened for a message that is already in the outbox: it has its row from the first frame, as one sent in the chat has. */
  echoSaved(): void {
    const { path, generation } = this.chat, scope = this.getReceiptScope(), isQueueCurrent = captureQueueScope(this.namespace);
    const isCurrent = () => path !== null && isQueueCurrent() && this.chat.isCurrent(generation, path) && scope === this.getReceiptScope();
    for (const entry of this.getSavedPrompts()) if (entry.sessionPath === path && isPendingIntent(entry)) this.echo(entry, isCurrent, scope);
  }

  /** Restore one journal record at a time; acknowledge only durable local drafts. */
  async recoverWithdrawnQueue(path: string, namespace = this.namespace): Promise<void> {
    const key = `${namespace}\0${path}`;
    if (this.queueRecoveryInFlight.has(key)) return;
    this.queueRecoveryInFlight.add(key);
    const lastPrompt = () => this.store.getState().transcript.lines.findLast(line =>
      (line.row ?? line.shed)?.role === "user")?.id;
    let offered: { id: string; withdrawn: WithdrawnQueue } | undefined;
    try {
      while (!this.chat.disposed && this.chat.path === path && this.namespace === namespace) {
        const { generation } = this.chat;
        const before = lastPrompt();
        const params = { knownRecoveryId: offered?.id };
        const reply = await this.http.request<JsonObject>("/api/rpc", {
          method: "POST", body: JSON.stringify({ sessionPath: path, command: "get_queue_recovery", params }),
        });
        if (!this.chat.isCurrent(generation, path)) {
          offered = undefined;
          continue;
        }
        if (this.namespace !== namespace || getOfflineQueueNamespace() !== namespace) return;
        const data = reply.data as JsonObject | undefined;
        if (!Array.isArray(data?.recoveries) || !data.recoveries.length) return;
        const record = data.recoveries[0];
        if (!isJsonObject(record) || record.sessionPath !== path || typeof record.id !== "string") throw new Error("Invalid queued-content recovery record");
        // Another phone can edit and send the draft while its photos are
        // coming down, even before this one has a single row of history.
        // Confirm the same ID before inserting anything in the next question.
        if (offered?.id !== record.id) {
          const withdrawn = parseWithdrawnQueue(record.data);
          if (!withdrawn || withdrawn.recoveryPending) throw new Error("Queued content is not ready to recover");
          offered = { id: record.id, withdrawn };
          continue;
        }
        if (lastPrompt() !== before) continue;
        // The draft can move with the agent while the outbox is still
        // addressing the original. Only the owner knows which files it came from.
        const previousPaths = Array.isArray(record.previousPaths)
          ? record.previousPaths.filter((file): file is string => typeof file === "string") : undefined;
        const notice = await restoreWithdrawnDraft(path, offered.withdrawn, namespace, record.id, { previousPaths });
        await this.acknowledgeQueueRecovery(path, record.id, namespace);
        if (notice && this.chat.path === path && this.namespace === namespace) showToast(notice);
        if (data.hasMore !== true && data.recoveries.length === 1) return;
        offered = undefined;
      }
    } catch (error) {
      // A read-only device cannot withdraw anything, and /api/rpc refuses it (403).
      const refused = error instanceof Error && "status" in error && error.status === 403;
      if (!refused && this.chat.path === path && this.namespace === namespace)
        this.store.getState().setError(errorMessage(error, "Queued content remains saved on its owner; reconnect to retry recovery"));
    } finally {
      this.queueRecoveryInFlight.delete(key);
    }
  }

  /** Idempotent: the daemon treats an already-acknowledged record as done. */
  async acknowledgeQueueRecovery(sessionPath: string, recoveryId?: string, namespace = this.namespace): Promise<void> {
    if (!recoveryId) return;
    if (this.namespace !== namespace || getOfflineQueueNamespace() !== namespace)
      throw new Error("Connection changed; recovered content is saved and its owner retains the recovery record");
    await this.http.request("/api/rpc", {
      method: "POST", body: JSON.stringify({ sessionPath, command: "acknowledge_queue_recovery", params: { recoveryId } }),
    });
  }

  /** Whether something sent to this chat may still wait there. */
  hasOpenSends(path: string): boolean {
    return this.getSavedPrompts().some(({ sessionPath, state }) => sessionPath === path && state !== "completed" && state !== "failed");
  }

  /** Whether a command that waits here was handed to a desktop, and nothing has been heard of omp's queue since. */
  hasUntoldCommand(): boolean {
    const waiting = new Set(this.store.getState().transcript.waiting.map(({ id }) => id)), { queueHeardAt } = this.store.getState();
    return this.getSavedPrompts().some(({ commandId, text, state, receipt }) => state === "forwarded" && text.startsWith("/") && waiting.has(`local:${commandId}`)
      && receipt !== undefined && receipt.createdAt + this.state.clockShift >= queueHeardAt);
  }

  /** Evidence for placing local sends whose saved rows the phone has not read yet. */
  waitingSends(): WaitingSends {
    const { waiting, unsaved } = this.store.getState().transcript;
    if (!waiting.length && !unsaved.some(isSentHere)) return {};
    const sends = new Map<string, QueuedPrompt>(this.getSavedPrompts().map((entry) => [`local:${entry.commandId}`, entry]));
    const completed = new Map<string, number>();
    for (const { id } of unsaved) {
      const entry = sends.get(id);
      if (entry?.state === "completed" && entry.sessionPath === this.chat.path && entry.receipt?.commandId === entry.commandId && !entry.receipt.code) {
        completed.set(id, entry.receipt.updatedAt);
      }
    }
    if (!waiting.length) return { completed };
    return {
      completed,
      unconfirmed: new Set([...sends].filter(([, entry]) => isPendingIntent(entry) || entry.state === "failed").map(([id]) => id)),
      words: new Set([...sends.values()].map((entry) => entry.text.trim())),
      made: new Map(waiting.flatMap(({ id }) => {
        const entry = sends.get(id), span = entry && madeBetween(entry);
        return span ? [[id, [span[0] + this.state.clockShift, span[1] + this.state.clockShift]] as const] : [];
      })),
    };
  }

  /** omp took a message. Its start and its end both say so, and a socket can miss either. */
  hearMessage(message: OmpMessage, ended: boolean, toldAt = Date.now()): void {
    const row = entryToUiMessage({ type: "message", message }, 0), text = message.role === "user" ? row?.text ?? "" : row && typedText(row);
    const heard = JSON.stringify([message.timestamp, text]);
    const known = ended && this.hearing === heard;
    this.hearing = ended ? null : heard;
    if (known) return;
    this.store.getState().apply({
      type: "taken", text, startKey: row?.startKey, at: typeof message.timestamp === "number" ? message.timestamp : undefined, clockShift: this.state.clockShift, toldAt,
      ...(message.attribution === "agent" ? {} : this.waitingSends()),
    });
    if (text === null) return;
    // One that waited for a free agent, or behind this chat's turn, waits no more.
    if (this.chat.path) void this.reconcileReceipts(this.chat.path);
  }

  askForOutcomes(): void {
    this.expectOutcomes();
    if (this.chat.path) void this.reconcileReceipts(this.chat.path);
  }

  /** Something ended that the computer writes down in a moment: the next ticks ask for it. */
  expectOutcomes(): void {
    this.outcomeTicks = OUTCOME_TICKS;
  }
}
