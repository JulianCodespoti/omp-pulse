import { newestCompactionBoundary, parseTodoBoard } from "../domain/messages";
import { modelFallbackMarker, parseModelFallback, type ModelFallback } from "../domain/model-fallback";
import { isJsonObject, type JsonObject, type OmpEntry, type OmpHistoryPage, type OmpSessionAuthority } from "../domain/protocol";
import { predictedReplies } from "../domain/reply-offer";
import type { DaemonRequests } from "./daemon-requests";
import { goalFromState } from "./goal-state";
import { loopFromReport } from "./loop-state";
import {
  parsePassiveSessionModel, parseQueuedMessages, parseSessionModel, sameSessionBinding, selectSessionAuthority,
  type OmpStoreApi, type QueuedMessages, type SessionModel,
} from "./omp-store";
import type { OpenChat } from "./open-chat";
import { newestPlanMode, type PlanModeState } from "./plan-state";
import { invalidatePromptConfig } from "./prompt-config";
import { readRequestSignal } from "./request";
import { addMarkers, dateMs } from "./session-markers";

export interface OwnerStateOptions {
  store: OmpStoreApi;
  chat: OpenChat;
  http: DaemonRequests;
}

/**
 * What holds in the open chat besides its rows: the model and its effort, plan
 * mode, the queue, the goal, the loop and the to-do list.
 *
 * Two things tell of it. The session file does, entry by entry, in pages that
 * arrive in any order. The omp that writes the chat does, asked with a peek
 * (`seedQueuedMessages`) that never starts one. This decides which of them is
 * newer, so that neither an older page nor a late answer takes back what is known.
 */
export class OwnerState {
  private readonly store: OmpStoreApi;
  private readonly chat: OpenChat;
  private readonly http: DaemonRequests;
  /**
   * The open socket's bundle has not come yet. It names the chat's writer, and
   * only then is that writer's state read: asked for as the socket opened, it
   * was read again as soon as the bundle told who had answered.
   */
  seedOwed = false;
  private queueSeedTicket: object | null = null;
  /** The latest that omp can have told of the queue shown, on this phone's clock. What the computer got since is not in it. */
  queueAsOf = 0;
  private todoSeedTicket: object | null = null;
  private todoJournalEntry: string | undefined;
  private modelEntryAt = 0;
  private thinkingEntryAt = 0;
  private fallbackEntryAt = 0;
  configurationPending = false;
  private titleEntryAt = 0;
  /** Timestamp of the newest `mode_change` adopted (plan-state.ts); same rule as `modelEntryAt`. */
  private planEntryAt = 0;
  /** A `plan_mode` reply is newer than anything above the tail, so backward pages cannot override it. */
  private planFromReply = false;

  constructor({ store, chat, http }: OwnerStateOptions) {
    this.store = store;
    this.chat = chat;
    this.http = http;
  }

  /** Another chat is opened, or this one afresh: nothing is known of it yet. */
  reset(): void {
    this.modelEntryAt = 0;
    this.thinkingEntryAt = 0;
    this.fallbackEntryAt = 0;
    this.configurationPending = false;
    this.titleEntryAt = 0;
    this.forgetBranch();
  }

  addFallbackMarker(fallback: ModelFallback | null | undefined): void {
    if (fallback?.entryId && typeof fallback.at === "number") {
      addMarkers(this.store, [modelFallbackMarker(fallback, `marker:fallback:${fallback.entryId}`, fallback.at)]);
    }
  }

  adoptHistoryConfiguration(page: OmpHistoryPage): void {
    if (typeof page.sessionModelPending === "boolean") this.configurationPending = page.sessionModelPending;
    if (page.sessionModelPending === true) return;
    this.adoptSessionConfiguration(page.sessionModel);
  }

  /** Complete active-branch folds refresh file-owned controls, never live-owned ones. */
  adoptSessionConfiguration(source: unknown): void {
    if (!this.chat.path || !isJsonObject(source)) return;
    this.configurationPending = false;
    const state = this.store.getState();
    const patch = parsePassiveSessionModel({ ...source, source: "file" }, state.sessionModel, state.sessionModelProvenance);
    state.setSessionModel(patch, "file");
    if ((patch.thinkingLevel !== undefined || patch.effectiveThinkingLevel !== undefined)
      && typeof source.thinkingAt === "number" && Number.isFinite(source.thinkingAt)) {
      this.thinkingEntryAt = Math.max(this.thinkingEntryAt, source.thinkingAt);
    }
    if (patch.modelFallback?.at !== undefined) this.fallbackEntryAt = Math.max(this.fallbackEntryAt ?? 0, patch.modelFallback.at);
    this.addFallbackMarker(this.store.getState().sessionModel?.modelFallback);
  }

  /**
   * Restore the latest model/effort (and the newest rename) from history when
   * passive state is unavailable.
   * `fillOnly` is for BACKWARD pages: they can only supply what nothing newer has
   * (a long session's last thinking change is often pages above the tail), and
   * must never replace a value the daemon reported.
   */
  adoptSessionModelEntries(entries: readonly OmpEntry[], fillOnly = false, hasBranchConfiguration = false): void {
    // Until the whole-file fold resolves the active leaf, even an apparently
    // filtered bounded tail can be an abandoned branch.
    const deferConfiguration = hasBranchConfiguration || this.configurationPending;
    const patch: SessionModel = {};
    for (const entry of entries) {
      const at = dateMs(entry.timestamp);
      // INVARIANT: backwards history and duplicate tails cannot roll back the header model.
      if (entry.type === "model_change" && at > this.modelEntryAt) {
        const model = parseSessionModel({ model: entry.model });
        if (model.model) {
          this.modelEntryAt = at;
          patch.model = model.model;
          patch.provider = model.provider ?? "";
        }
      } else if (!deferConfiguration && entry.type === "thinking_level_change" && at > this.thinkingEntryAt) {
        const level = entry.configured ?? entry.thinkingLevel ?? entry.thinking_level;
        const effective = entry.thinkingLevel ?? entry.thinking_level;
        if (typeof level === "string" || typeof effective === "string") {
          this.thinkingEntryAt = at;
          if (typeof level === "string") patch.thinkingLevel = level;
          if (typeof effective === "string") patch.effectiveThinkingLevel = effective;
        }
      } else if (!deferConfiguration && entry.type === "custom" && entry.customType === "omp-pulse-model-fallback" && at > (this.fallbackEntryAt ?? 0)) {
        const fallback = parseModelFallback(entry.data);
        if (fallback) {
          this.fallbackEntryAt = at;
          patch.modelFallback = { ...fallback, entryId: entry.id, at };
        }
      }
    }
    if (fillOnly) {
      const known = this.store.getState().sessionModel;
      if (known?.model !== undefined) {
        delete patch.model;
        delete patch.provider;
      }
      if (known?.thinkingLevel !== undefined) delete patch.thinkingLevel;
      if (known?.effectiveThinkingLevel !== undefined) delete patch.effectiveThinkingLevel;
      if (known?.modelFallback !== undefined) delete patch.modelFallback;
    }
    this.store.getState().setSessionModel(patch, "file");
    // A rename lands in the file as a `title_change` entry; the listing only
    // learns it on its next refresh, so the header adopts it from the tail.
    // Backward pages never do: the listing already names the file's newest
    // title, and an older page can only hold an older one.
    if (fillOnly || !this.chat.path) return;
    let title: string | null = null;
    for (const entry of entries) {
      const at = dateMs(entry.timestamp);
      if (entry.type === "title_change" && typeof entry.title === "string" && entry.title.trim() && at >= this.titleEntryAt) {
        this.titleEntryAt = at;
        title = entry.title.trim();
      }
    }
    if (title !== null) this.store.getState().setSessionTitle(this.chat.path, title);
  }

  /**
   * Plan mode from `mode_change` entries on the current branch, newest wins.
   * `older` marks a backward page: it only says what nothing newer has, and
   * never overrides a `plan_mode` reply.
   *
   * `reachedStart` (pages only; live appends omit it): the page ends at the
   * file's first line. With no `mode_change` adopted and no reply, plan mode
   * is then known off; until then it stays unknown (null), because the entry
   * may sit in history the phone has not read, and a bare `/plan` asks
   * instead of guessing.
   */
  adoptPlanEntries(entries: readonly OmpEntry[], older = false, reachedStart?: boolean): void {
    if (older && this.planFromReply) return;
    const found = newestPlanMode(entries, this.planEntryAt);
    if (found) {
      this.planEntryAt = found.at;
      this.takePlanMode(found.state);
      return;
    }
    if (this.planEntryAt !== 0 || this.planFromReply) return;
    // A tail reseed that stops short of the start may have skipped a gap, so a
    // known "off" from an earlier full read no longer holds.
    if (reachedStart === true) this.store.getState().setPlanMode({ enabled: false });
    else if (reachedStart === false && !older) this.store.getState().setPlanMode(null);
  }

  /**
   * Show a `plan_mode` reply at once. Its `mode_change` entry follows and
   * agrees; on a brand-new chat the entry is not on disk until the first
   * reply, so until then this is the only evidence and must survive pages
   * that say nothing about plan mode.
   */
  applyPlanModeReply(sessionPath: string, state: PlanModeState): void {
    if (sessionPath !== this.chat.path || this.store.getState().sessionPath !== sessionPath) return;
    this.planFromReply = true;
    this.takePlanMode(state);
  }

  private takePlanMode(state: PlanModeState): void {
    const before = this.store.getState().planMode?.enabled ?? false;
    this.store.getState().setPlanMode(state);
    // Plan mode takes the tools away that some keywords stand for.
    if (state.enabled !== before && this.chat.path) invalidatePromptConfig(this.chat.path);
  }

  /** What the turns read so far said of the plan and the to-do list no longer holds. */
  private forgetBranch(): void {
    this.planEntryAt = 0;
    this.planFromReply = false;
    this.todoSeedTicket = null;
    this.todoJournalEntry = undefined;
    if (this.store.getState().ownerTodos !== undefined) this.store.setState({ ownerTodos: undefined });
  }

  /** The turns read last do not follow those held, and one between can have turned plan mode on or off. */
  forgetPlan(): void {
    this.planEntryAt = 0;
    this.planFromReply = false;
  }

  /** The chat went on from an earlier point. `modelBefore`: the model as it was when the new tail was asked for. */
  leaveBranch(modelBefore: SessionModel | null): void {
    this.forgetBranch();
    if (this.store.getState().sessionModel === modelBefore) {
      const model = { ...modelBefore };
      delete model.thinkingLevel;
      delete model.effectiveThinkingLevel;
      delete model.modelFallback;
      delete model.ctxPercent;
      delete model.measuredContext;
      delete model.contextMeasuredAfter;
      this.store.setState({ sessionModel: model, sessionModelProvenance: {}, sessionModelAuthority: null });
      this.modelEntryAt = 0;
      this.thinkingEntryAt = 0;
      this.fallbackEntryAt = 0;
    }
    this.store.getState().setContextBoundary(null);
    // The move may have left plan mode behind with the turns it abandoned;
    // the new tail says what holds now.
    this.store.getState().setPlanMode(null);
  }

  /** omp's own word on its queue, which fences an answer still on its way (see `queueSeedTicket`). */
  takeQueue(queued: QueuedMessages, toldAt: number): void {
    this.queueSeedTicket = null;
    this.store.getState().setQueuedMessages(queued, toldAt);
    this.queueAsOf = toldAt;
  }

  /** omp's queue has been emptied: an older answer must not fill it again. */
  refuseQueueSeed(): void {
    this.queueSeedTicket = null;
  }

  /** The newest terminal `/todo` edit in the file: read the writer's list again, once for each. */
  noteTodoEdit(id: string): void {
    if (id !== this.todoJournalEntry && this.chat.path) {
      this.todoJournalEntry = id;
      void this.seedQueuedMessages(this.chat.generation, this.chat.path);
    }
  }

  private peekFlight?: {
    path: string; generation: number; auth: number; askedAt: number; promise: Promise<JsonObject>;
    writer: OmpSessionAuthority | null; isAnswered: boolean;
  };

  /** A socket that just opened owes one reading of the owner, taken with its first bundle. */
  oweSeed(): void {
    this.seedOwed = true;
    this.peekFlight = undefined;
  }

  /** What was read since the socket opened serves its bundle too, unless the
   * bundle names another writer than the one that was asked. */
  seedFromBundle(generation: number, path: string): void {
    this.seedOwed = false;
    const hasNewWriter = !sameSessionBinding(this.peekFlight?.writer ?? null, selectSessionAuthority(this.store.getState(), path));
    void this.seedQueuedMessages(generation, path, hasNewWriter);
    if (this.peekFlight?.isAnswered) this.peekFlight = undefined;
  }

  /** Overlapping passive reads are shared, never a cached reply. An explicit
   * owner update must take a fresh measurement. */
  peekSessionState(path: string, fresh = false): Promise<JsonObject> {
    const generation = this.chat.generation;
    const auth = this.http.authenticationGeneration;
    const current = this.peekFlight;
    if (!fresh && current?.generation === generation && current.auth === auth && current.path === path) return current.promise;
    const promise = this.http.request<JsonObject>("/api/rpc", {
      method: "POST",
      body: JSON.stringify({ sessionPath: path, command: "get_state", params: {}, peek: true }),
      signal: readRequestSignal(),
    }).then(data => isJsonObject(data.data) ? data.data : data).finally(() => {
      if (this.peekFlight?.promise !== promise) return;
      if (this.seedOwed) this.peekFlight.isAnswered = true;
      else this.peekFlight = undefined;
    });
    this.peekFlight = {
      path, generation, auth, askedAt: Date.now(), promise,
      writer: selectSessionAuthority(this.store.getState(), path), isAnswered: false,
    };
    return promise;
  }

  /** Peek seeds owner state on socket open without booting an idle child. */
  async seedQueuedMessages(generation: number, path: string, fresh = true): Promise<void> {
    try {
      const startingState = this.store.getState();
      const queueBefore = startingState.queuedMessages;
      const todoBinding = selectSessionAuthority(startingState, path);
      const ticket = this.chat.isCurrent(generation, path) && this.store.getState().sessionPath === path
        ? {} : null;
      if (ticket !== null) {
        this.queueSeedTicket = ticket;
        this.todoSeedTicket = ticket;
      }
      const before = startingState.sessionModel;
      const reading = this.peekSessionState(path, fresh);
      const askedAt = this.peekFlight?.askedAt;
      const snapshot = await reading;
      if (generation !== this.chat.generation || path !== this.chat.path) return;
      const name = isJsonObject(snapshot) && typeof snapshot.sessionName === "string" ? snapshot.sessionName.trim() : "";
      if (name && startingState.sessionName === this.store.getState().sessionName) this.store.setState({ sessionName: name });
      const queued = parseQueuedMessages(snapshot);
      if (queued && ticket !== null && this.queueSeedTicket === ticket
        && this.store.getState().queuedMessages === queueBefore
        && this.chat.isCurrent(generation, path) && this.store.getState().sessionPath === path) {
        this.store.getState().setQueuedMessages(queued, askedAt);
        this.queueAsOf = Date.now();
      }
      if (this.store.getState().sessionModel === before) {
        if (isJsonObject(snapshot)) {
          if (typeof snapshot.sessionModelPending === "boolean") this.configurationPending = snapshot.sessionModelPending;
          else if (typeof snapshot.configuredThinkingLevel === "string") this.configurationPending = false;
        }
        const current = this.store.getState();
        current.setSessionModel(
          parsePassiveSessionModel(snapshot, before, current.sessionModelProvenance),
          isJsonObject(snapshot) && snapshot.source === "file" ? "file" : "live",
        );
        this.addFallbackMarker(this.store.getState().sessionModel?.modelFallback);
      }
      // Only a live child's state speaks for goals; the file-only peek has no
      // `goal` key and leaves what `goal_updated` reported alone.
      const goal = goalFromState(snapshot);
      if (goal !== undefined && this.chat.isCurrent(generation, path) && this.store.getState().sessionPath === path) {
        this.store.getState().setGoal(goal);
      }
      if (this.chat.isCurrent(generation, path) && this.store.getState().sessionPath === path && isJsonObject(snapshot)) {
        // Neither may undo a change that arrived while this read was in flight.
        // Only a live worker can loop, so a file-only answer means there is none.
        const loop = snapshot.source === "file" ? null : loopFromReport(snapshot);
        if (loop !== undefined && this.store.getState().loop === startingState.loop) this.store.setState({ loop });
        const { planModeEnabled } = snapshot;
        const known = this.store.getState().planMode;
        // The live agent settles what the journal has not shown yet. A known
        // state comes from an entry or a reply; those still win.
        if (typeof planModeEnabled === "boolean" && known === null && startingState.planMode === null) {
          this.applyPlanModeReply(path, { enabled: planModeEnabled });
        }
      }
      // A push can supersede the board without superseding that writer's capabilities.
      const current = this.store.getState();
      if (ticket !== null && this.todoSeedTicket === ticket && current.sessionPath === path && !current.authRejected
        && sameSessionBinding(todoBinding, selectSessionAuthority(current, path))
        && isJsonObject(snapshot) && snapshot.source !== "file") {
        const ownerTodos = current.ownerTodos === startingState.ownerTodos ? parseTodoBoard(snapshot.todoPhases) : undefined;
        const todoEditingSupported = snapshot.todoEditingSupported;
        if (ownerTodos !== undefined || typeof todoEditingSupported === "boolean") this.store.setState({
          ownerTodos: ownerTodos ?? current.ownerTodos,
          todoEditingSupported: typeof todoEditingSupported === "boolean" ? todoEditingSupported : current.todoEditingSupported,
        });
      }
    } catch {
      // A passive snapshot: the next owner event or peek corrects it.
    }
  }

  // Model usage isn't a chat message. Resolve it only at the active end,
  // never when prepending older pages or replaying an abandoned branch.
  adoptReplyOffer(entries: readonly OmpEntry[], replace = false): void {
    const state = this.store.getState();
    const { leaf } = state.transcript;
    // Desktop extensions can append a custom UI entry during the request.
    // In that case omp keeps that leaf instead of switching to model_usage.
    const item = leaf ? entries.findLast(row => row.type === "model_usage" &&
      (row.activeLeafId === undefined ? row.id === leaf : row.activeLeafId === leaf)) : undefined;
    const tail = state.messages.at(-1);
    const previous = state.replyOffer;
    if (state.sessionPath && leaf && item?.id && tail?.role === "assistant"
      && tail.sourceEntryId && item.parentId === tail.sourceEntryId && item.activeLeafId !== item.parentId) {
      const choices = predictedReplies(item.composerPrediction);
      if (choices.length) {
        if (previous?.id !== item.id) {
          this.store.setState({ replyOffer: { sessionPath: state.sessionPath, id: item.id, leaf, choices } });
        }
        return;
      }
    }
    if (previous && (replace || leaf !== previous.leaf)) this.store.setState({ replyOffer: null });
  }

  adoptContextBoundary(entries: readonly OmpEntry[]): void {
    const state = this.store.getState();
    const boundary = newestCompactionBoundary(entries, state.contextBoundary?.at ?? -Infinity);
    if (boundary) state.setContextBoundary(boundary);
  }
}
