import { customMessageToTranscript, parseTodoBoard, typedText } from "../domain/messages";
import { eventMessage, isJsonObject, type JsonObject, type OmpActivity, type OmpEventFrame } from "../domain/protocol";
import { parseRetryStart } from "../domain/run-status";
import { carryDraft, getDraftNamespace } from "../app/composer/use-draft";
import { showToast } from "../app/Notices";
import { humanizeReceiptError } from "../app/ui/OwnedBySession";
import { getAttachmentDraftSnapshot } from "./attachment-draft";
import { createBtwStore, reduceBtwFrame, type BtwStore } from "./btw";
import type { DurableSends } from "./durable-sends";
import type { ExtensionSurfaces } from "./extension-surfaces";
import { reduceGoal } from "./goal-state";
import type { HistoryRecovery } from "./history-recovery";
import type { LiveReply } from "./live-reply";
import { loopFromReport } from "./loop-state";
import { getOfflineQueueNamespace, getSnapshot as getOutboxSnapshot } from "./offline-queue";
import { reduceStateEvent } from "./omp-state-events";
import { parseQueuedMessages, selectActivity, type OmpStoreApi } from "./omp-store";
import type { OpenChat } from "./open-chat";
import type { OwnerState } from "./owner-state";
import { prepareForReload } from "./prepare-for-reload";
import type { PromptTiming } from "./prompt-timing";
import { invalidatePromptConfig } from "./prompt-config";
import { addMarkers } from "./session-markers";
import type { StateIngress } from "./state-ingress";
import { voiceCall } from "./voice-call";

function extractEventError(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (isJsonObject(value)) {
    if (typeof value.message === "string" && value.message.trim()) return value.message.trim();
    if (typeof value.error === "string" && value.error.trim()) return value.error.trim();
    if (isJsonObject(value.error) && typeof value.error.message === "string" && value.error.message.trim()) {
      return value.error.message.trim();
    }
  }
  return "";
}

export interface ChatEventsOptions {
  store: OmpStoreApi;
  chat: OpenChat;
  state: StateIngress;
  owner: OwnerState;
  sends: DurableSends;
  live: LiveReply;
  timing: PromptTiming;
  recovery: HistoryRecovery;
  extensions: ExtensionSurfaces;
  /** omp went on in another conversation, and the phone goes with it. */
  openSession: (path: string) => Promise<void>;
}

/**
 * omp's own events for the open chat, one case each: what a turn, a message, a
 * tool, a retry, the queue, an agent or an extension reports as it happens.
 */
export class ChatEvents {
  private readonly store: OmpStoreApi;
  private readonly chat: OpenChat;
  private readonly state: StateIngress;
  private readonly owner: OwnerState;
  private readonly sends: DurableSends;
  private readonly live: LiveReply;
  private readonly timing: PromptTiming;
  private readonly recovery: HistoryRecovery;
  private readonly extensions: ExtensionSurfaces;
  private readonly openSession: (path: string) => Promise<void>;
  /** Side questions (`/btw`) for the open session; see runtime/btw.ts. */
  readonly btwStore: BtwStore = createBtwStore();

  constructor(options: ChatEventsOptions) {
    this.store = options.store;
    this.chat = options.chat;
    this.state = options.state;
    this.owner = options.owner;
    this.sends = options.sends;
    this.live = options.live;
    this.timing = options.timing;
    this.recovery = options.recovery;
    this.extensions = options.extensions;
    this.openSession = options.openSession;
  }

  /**
   * Optimistic activity from the open conversation's own event stream, so a
   * tool start shows the instant it happens. The daemon's `activity` frames
   * on this same socket (throttled to ~700ms) are authoritative and replace
   * whatever this guessed, including the thinking/writing split that token
   * deltas never carry here.
   *
   * A turn start is never invented from "now": when nothing better is known
   * it is the newest user message's own timestamp. Starting the clock at the
   * first event the phone happened to see is what made a turn opened
   * mid-flight read "12s" when it had been running for minutes.
   */
  private noteLocalActivity(path: string, event: JsonObject): void {
    const type = event.type;
    const at = Date.now();
    const previous = selectActivity(this.store.getState(), path);
    const turnStartedAt = previous?.turnStartedAt ?? this.lastUserMessageAt() ?? at;
    let next: OmpActivity | null | undefined;
    if (type === "agent_start") {
      next = { state: "thinking", since: at, turnStartedAt: at, tools: 0, title: previous?.title };
    } else if (type === "agent_end") {
      if (event.isTerminal === false || event.bridgeLost === true) return;
      next = null;
    } else if (type === "prompt_result") {
      if (event.agentInvoked === false) return;
      if (typeof event.id === "string" && (event.id.startsWith("pulse-command:") || event.id.startsWith("pulse-ext:"))) return;
      next = null;
    } else if (type === "tool_execution_start") {
      const args = isJsonObject(event.args) ? event.args : {};
      const label = [event.intent, args.command, args.path, args.pattern, args.query]
        .find((value): value is string => typeof value === "string" && value.trim() !== "");
      next = {
        state: "tool",
        tool: typeof event.toolName === "string" ? event.toolName : "tool",
        label: label?.split("\n")[0].slice(0, 80),
        since: at,
        turnStartedAt,
        tools: previous?.tools ?? 0,
        title: previous?.title,
      };
    } else if (type === "tool_execution_end") {
      next = {
        state: "thinking",
        since: at,
        turnStartedAt,
        tools: (previous?.tools ?? 0) + 1,
        title: previous?.title,
      };
    }
    if (next === undefined) return;
    this.state.setActivity(path, next);
  }

  /** Epoch ms of the newest user message in the loaded window, if any. */
  private lastUserMessageAt(): number | null {
    const messages = this.store.getState().messages;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message.role !== "user") continue;
      const ms = message.createdAt?.getTime();
      return ms !== undefined && Number.isFinite(ms) ? ms : null;
    }
    return null;
  }

  /** Whether the newest turn already carries an assistant error row in the transcript. */
  private latestTurnHasAssistantError(): boolean {
    const messages = this.store.getState().messages;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message.role === "user") return false;
      if (message.role === "assistant" && (message.errorMessage || message.stopReason === "error")) return true;
    }
    return false;
  }

  handleEventFrame(
    frame: OmpEventFrame,
    generation: number,
    path: string,
  ): void {
    const event = frame.event;
    if (!this.chat.isCurrent(generation, path) || this.store.getState().sessionPath !== path
      || this.store.getState().authRejected || this.sends.namespace !== getOfflineQueueNamespace()) return;
    const message = eventMessage(event);
    this.timing.event(path, event, message?.role);
    const toldAt = typeof frame.at === "number" ? frame.at + this.state.clockShift : Date.now();
    const closesDialogs = event.type === "session_binding_retired" || event.type === "session_settled"
      || event.type === "agent_end" && event.isTerminal !== false && event.bridgeLost !== true
      || event.type === "prompt_result" && event.agentInvoked !== false
      && !(typeof event.id === "string" && (event.id.startsWith("pulse-command:") || event.id.startsWith("pulse-ext:")));
    if (closesDialogs) this.extensions.closeDialogs();
    if (event.type === "agent_start" || event.type === "message_start") {
      const offer = this.store.getState().replyOffer;
      if (offer) this.store.setState({ replyOffer: null, retiredReplyId: offer.id });
    }
    this.noteLocalActivity(path, event as JsonObject);
    switch (event.type) {
      case "session_follow": {
        const destination = event.sessionPath;
        // omp goes on in a copy when another omp has the chat open. The daemon
        // has already sent the message there, so nothing is posted again.
        const copied = event.reason === "continued";
        if ((!copied && event.reason !== "approved_plan") || typeof destination !== "string" || !destination || destination === path) return;
        // Source + generation fencing prevents a late approval from stealing
        // a different conversation, including while photos are being saved.
        // A plan's drafts stay with their chats; opening restores the
        // destination's own. Photos are saved under their chat, so a draft
        // with some stays there too.
        void (async () => {
          await prepareForReload();
          if (!this.chat.isCurrent(generation, path) || this.store.getState().sessionPath !== path
            || this.store.getState().authRejected || this.sends.namespace !== getOfflineQueueNamespace()) return;
          if (copied) {
            if (!getAttachmentDraftSnapshot(getDraftNamespace(), path).images.length) carryDraft(path, destination);
            if (typeof event.message === "string") showToast(event.message);
          }
          await this.openSession(destination);
        })().catch((error: unknown) => {
          const what = copied ? "Your message continued in a copy of this chat" : "The approved plan started in a new chat";
          showToast(`${what}, but this draft could not be saved: ${String(error)}`, "error");
        });
        return;
      }
      case "tool_execution_start":
      case "tool_execution_update":
      case "tool_execution_end":
        this.live.reduceToolExecution(event);
        return;
      case "agent_start":
        this.state.setWorking(true);
        return;
      case "message_start":
        if (message?.role === "custom" || message?.role === "hookMessage") {
          this.sends.hearMessage(message, false, toldAt);
          return;
        }
        if (message?.role === "user") this.sends.hearMessage(message, false, toldAt);
        this.state.setWorking(true);
        if (message?.role === "assistant") this.live.setStreamingMessage(message, "begins");
        return;
      case "message_update":
        if (message?.role === "custom" || message?.role === "hookMessage") return;
        this.state.setWorking(true);
        // With nobody looking the desktop sends only that a reply goes on, without the reply. Taken for one, it
        // blanked what was on screen, and the saved copy could not be matched to it.
        if (message?.role === "assistant" && (message.content?.length || message.responseId || message.timestamp !== undefined)) this.live.setStreamingMessage(message);
        return;
      case "message_end":
        if (message?.role === "assistant") this.live.commitStreamingMessage(message);
        else if (message?.role === "user") this.sends.hearMessage(message, true, toldAt);
        else if (message) {
          // A mention outcome has no live renderer; the saved row does.
          if (message.role === "fileMention") void this.recovery.catchUp("poll");
          const custom = customMessageToTranscript(message);
          if (custom) {
            if (custom.messages.some((row) => typedText(row) !== null)) this.sends.hearMessage(message, true, toldAt);
            this.store.getState().settleAgents(custom.settledAgents);
            // Native custom ends carry message timestamps, not persisted entry
            // identity. Read canonical appends instead of inventing duplicates.
            if (custom.messages.length) void this.recovery.catchUp("poll");
          }
        }
        return;
      case "agent_end":
        if (event.isTerminal === false || event.bridgeLost === true) return;
        this.live.commitStreamingMessage();
        this.state.setWorking(false);
        this.store.getState().setAutoRetry(null);
        this.store.getState().setCompacting(null);
        // omp's own word on the prompt follows, and the computer waits for it.
        this.sends.expectOutcomes();
        // Of a command handed to a desktop nobody says that it is done. It is when omp's queue is without it.
        // An owner that measures its own context has more in it now, and says so only when asked.
        if (this.sends.hasUntoldCommand() || this.store.getState().sessionModel?.ctxPercent != null) void this.owner.seedQueuedMessages(generation, path);
        // A turn can have added or removed tools, and two of the keywords belong to one.
        invalidatePromptConfig(path);
        return;
      case "prompt_result": {
        if (typeof event.id === "string" && (event.id.startsWith("pulse-command:") || event.id.startsWith("pulse-ext:"))) return;
        this.sends.askForOutcomes();
        if (event.agentInvoked === false) return;
        this.live.commitStreamingMessage();
        this.state.setWorking(false);
        this.store.getState().setAutoRetry(null);
        this.store.getState().setCompacting(null);
        if (event.status === "error") {
          const reason = extractEventError(event.error) || "The provider returned an error without details.";
          const commandId = typeof event.commandId === "string" ? event.commandId : "";
          const tracked = commandId ? getOutboxSnapshot().some((entry) => entry.commandId === commandId) : false;
          if (!this.latestTurnHasAssistantError() && !tracked) {
            this.store.getState().setError(reason);
          }
          // Fetch any assistant error entry written to JSONL right before prompt_result;
          // if none landed and no local receipt owns the failure, restore the error notice
          // that catchUp's refresh-error reset would otherwise clear.
          void this.recovery.catchUp("poll").then(() => {
            if (!this.chat.isCurrent(generation, path) || this.store.getState().sessionPath !== path) return;
            if (!this.latestTurnHasAssistantError() && !tracked) {
              this.store.getState().setError(reason);
            }
          }).catch(() => undefined);
        }
        return;
      }
      // How a message ended that no run was about: taken back from omp's queue, or answered before this run.
      case "prompt_settled":
        this.sends.askForOutcomes();
        return;
      case "prompt_response": {
        // Also when omp dealt with it and no turn follows.
        if (event.success === false || isJsonObject(event.data) && event.data.agentInvoked === false) this.sends.askForOutcomes();
        if (event.success !== false) return;
        const reason = extractEventError(event.error);
        if (reason) {
          const commandId = typeof event.commandId === "string" ? event.commandId : "";
          const tracked = commandId ? getOutboxSnapshot().some((entry) => entry.commandId === commandId) : false;
          if (!tracked) {
            // The chat owns the recovery action. A second, global toast can outlive this session.
            this.store.getState().setError(reason);
          }
        }
        return;
      }
      // omp is retrying a failed provider call. The attempt that just failed
      // is marked superseded at once (the session file says so only later),
      // so it joins the one muted retry row, which counts down the backoff.
      case "auto_retry_start": {
        if (!this.chat.isCurrent(generation, path) || this.store.getState().sessionPath !== path) return;
        const retry = parseRetryStart(event, Date.now());
        this.store.getState().apply({ type: "retry", attempt: retry.attempt ?? 1 });
        this.store.getState().setAutoRetry(retry);
        return;
      }
      case "auto_retry_end":
        if (!this.chat.isCurrent(generation, path) || this.store.getState().sessionPath !== path) return;
        this.store.getState().setAutoRetry(null);
        if (event.success === false) {
          // Without this the retry row just vanishes and the turn looks finished.
          const reason = typeof event.finalError === "string" && event.finalError.trim() ? event.finalError : "Automatic recovery stopped without a final reply.";
          addMarkers(this.store, [{ key: `recovery:${path}:${Date.now()}`, label: "Automatic recovery stopped", detail: reason, at: Date.now(), tone: "warn", icon: "job" }]);
          showToast(humanizeReceiptError(reason), "error");
        }
        return;
      // An accepted local observation fences older passive seeds, even when
      // normalized queue equality keeps the same store snapshot.
      case "queue_update": {
        if (!this.chat.isCurrent(generation, path) || this.store.getState().sessionPath !== path) return;
        const queued = parseQueuedMessages(event as JsonObject);
        if (queued) {
          this.owner.takeQueue(queued, toldAt);
          const withdrawn = queued.withdrawnCommandIds;
          if (withdrawn && getOutboxSnapshot().some(entry => entry.sessionPath === path && entry.state === "received" && withdrawn.includes(entry.commandId))) {
            this.sends.askForOutcomes();
          }
        }
        return;
      }
      // Goal mode changed: a host `goal` op or the agent's own `goal` tool.
      case "goal_updated": {
        if (!this.chat.isCurrent(generation, path) || this.store.getState().sessionPath !== path) return;
        const state = this.store.getState();
        state.setGoal(reduceGoal(state.goal, event));
        return;
      }
      case "loop_updated": {
        const loop = loopFromReport(event);
        if (loop !== undefined && this.chat.isCurrent(generation, path) && this.store.getState().sessionPath === path) this.store.setState({ loop });
        return;
      }
      // `todo_update` is Pulse's desktop link; `todo_updated` is omp's own
      // frame (19.8.7) for `/todo`, eval cells and subagents.
      case "todo_updated":
      case "todo_update": {
        const ownerTodos = parseTodoBoard(event.type === "todo_updated" ? event.phases : event.todoPhases);
        if (ownerTodos !== undefined) this.store.setState({ ownerTodos });
        return;
      }
      // A native agent changed state: settle its row now rather than at the
      // next roster read. The daemon forwards the child's frame as is, with
      // the fields under `payload`.
      case "subagent_lifecycle": {
        if (!this.chat.isCurrent(generation, path) || this.store.getState().sessionPath !== path) return;
        const body = isJsonObject(event.payload) ? event.payload : event;
        const id = typeof body.id === "string" ? body.id : "";
        const status = typeof body.status === "string" ? body.status : "";
        if (id && (status === "completed" || status === "failed" || status === "cancelled")) {
          this.store.getState().settleAgents([{ id, status }]);
        } else if (id && (status === "started" || status === "running")) {
          // A restarted agent is no longer settled.
          this.store.setState((state) => {
            if (!(id in state.settledAgents)) return state;
            const settledAgents = { ...state.settledAgents };
            delete settledAgents[id];
            return { settledAgents };
          });
        }
        return;
      }
      // The desktop host pushes its agent roster over the desktop link. How
      // many run comes with the owner's state (selectActiveAgentCount).
      case "live_agents": {
        const agents = (event as JsonObject).agents;
        if (Array.isArray(agents))
          this.store.getState().setLiveAgents(agents);
        return;
      }
      // Feedback is presentation only; blocking dialogs keep their separate state.
      case "extension_error":
      case "command_output":
      case "session_binding_retired":
      case "extension_ui_snapshot":
      case "extension_ui_response_ack":
      case "extension_ui_request":
        this.extensions.receive(event, path);
        return;
      // State frames (runtime/omp-state-events.ts): header model, thinking
      // level, title, compaction status, omp notices, command catalogue.
      // Native model_changed has no payload; both owner paths refresh their
      // authoritative configured selector independently from effective effort.
      case "model_changed":
      case "config_update":
      case "thinking_level_changed":
      case "retry_fallback_applied":
      case "session_info_update":
      case "auto_compaction_start":
      case "auto_compaction_end":
      case "notice":
      case "available_commands_update": {
        if (!this.chat.isCurrent(generation, path) || this.store.getState().sessionPath !== path) return;
        const follow = reduceStateEvent(this.store.getState(), path, event as JsonObject);
        this.owner.addFallbackMarker(this.store.getState().sessionModel?.modelFallback);
        if (follow?.notice) showToast(follow.notice.message, follow.notice.tone);
        if (follow?.refreshModel) void this.owner.seedQueuedMessages(generation, path);
        if (event.type === "model_changed" || event.type === "config_update" || event.type === "available_commands_update") invalidatePromptConfig(path);
        return;
      }
      case "live_phase":
      case "live_transcript":
      case "live_end":
        if (this.chat.isCurrent(generation, path)) voiceCall.receive(path, event as JsonObject);
        return;
      // Side questions run beside the turn and never touch the transcript.
      case "btw_delta":
      case "btw_record":
        if (!this.chat.isCurrent(generation, path)) return;
        this.btwStore.setState(reduceBtwFrame(this.btwStore.getState(), path, event as JsonObject));
        return;
      default:
        if (generation !== this.chat.generation || path !== this.chat.path)
          return;
    }
  }
}
