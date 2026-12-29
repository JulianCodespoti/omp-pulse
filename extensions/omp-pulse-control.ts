// omp-pulse managed extension
import { createHash, randomBytes } from "node:crypto";
import { type LinkEndpoint, readEndpoint, registerLibrary } from "./pulse-library.ts";
import type {
  ExtensionAPI,
  ExtensionContext,
  PlanReviewRequestedEvent,
  PlanReviewResolvedEvent,
} from "@oh-my-pi/pi-coding-agent";
import { OwnerQueueAccess } from "./pulse-queue.ts";
import { loadModelSpeedApi } from "./pulse-model-speed.ts";
import { runActivity, watchQuietRun } from "./pulse-quiet-run.ts";
import type {
  BridgeState,
  DesktopLoaders,
  LinkSocket,
  LoadSettingHandles,
  OwnerSession,
} from "./pulse-control-types.ts";
import {
  type ControlMethod,
  type ControlReply,
  errorResponse,
  isRecord,
  parseControlRequest,
} from "./pulse-control-request.ts";
import {
  currentSessionPath,
  isStreaming,
  linkedOwnerSession,
  ownerHost,
  supportedRunControls,
} from "./pulse-control-session.ts";
import {
  broadcastAssistantUpdate,
  broadcastEvent,
  forgetRun,
  missedEvents,
  resetStreamState,
  runStopped,
  sendFrame,
} from "./pulse-control-stream.ts";
import { feedbackRequests, mirrorFeedbackUI } from "./pulse-control-feedback.ts";
import { mirrorDialogs, reofferDialogs } from "./pulse-control-dialogs.ts";
import { offerPlanReview, pendingPlanReview, withdrawPlanReview } from "./pulse-control-plan-review.ts";
import { agentRegistry, agentRoster, scheduleRoster } from "./pulse-control-agents.ts";
import { publishCommands } from "./pulse-control-commands.ts";
import { publishTodos } from "./pulse-control-settings.ts";
import { dispatch } from "./pulse-control-dispatch.ts";

/**
 * The desktop link for omp-pulse: live events, prompt delivery and settings.
 *
 * This file runs INSIDE the user's own omp process, which is the only process
 * allowed to write its session file. So instead of the daemon reconstructing
 * what the desktop is doing from the file tail, a relay or a terminal scrape,
 * the owner itself dials the daemon (one loopback WebSocket, see `openLink`),
 * says which conversation it has open, streams its agent events (the same
 * `AgentSessionEvent` shapes `omp --mode rpc` prints) and runs the prompts,
 * steers, aborts and settings changes a phone asks for through omp's own API.
 * The phone therefore never becomes a second writer, and nothing here
 * depends on which terminal hosts omp.
 *
 * The launcher replaces the embedded state-directory expression with a JSON
 * string literal containing Config.state_dir before passing the file to omp.
 *
 * What the link carries is in the `pulse-control-*` modules beside this file,
 * installed with it as one version (src/omp/desktop/install.rs). The installer
 * fills in placeholders here only, so a module gets such a value through
 * `BridgeState`.
 */
const EMBEDDED_STATE_DIR = __OMP_PULSE_STATE_DIR_JSON__;
/** Which build of this file it is, filled in by the installer: after an update a running omp still has the old one. */
const EXTENSION_ID = "__OMP_PULSE_EXTENSION_ID__";

/** The link protocol this file speaks; the daemon refuses any other. */
const LINK_PROTOCOL = 3;
/**
 * Waits between dials. The first is immediate: a daemon restart or a session
 * switch should cost the phone nothing. The rest back off, so a machine with
 * no daemon pays one small file read every 15 s per interactive omp.
 */
const RECONNECT_DELAYS_MS = [0, 250, 500, 1_000, 2_000, 5_000, 15_000];
/** A link that lasted this long was healthy; its loss starts the delays over. */
const STABLE_LINK_MS = 5_000;
/**
 * OMP extension events otherwise match RPC events. agent_end is projected
 * separately: extensions receive the owner's willContinue, RPC isTerminal.
 */
const FORWARDED_EVENTS = [
  "agent_start",
  "turn_start",
  "turn_end",
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "auto_compaction_start",
  "auto_compaction_end",
  "auto_retry_start",
  "auto_retry_end",
] as const;
/** Named in the hello so the daemon knows what this owner can do. */
const LIVE_CAPABILITIES = ["control", "events", "prompt", "abort", "abort_and_restore_queue", "remove_queued_message", "discard_queued_message", "rename", "close_if_idle", "agents", "model_speed"];

// Resolve inside the injected omp host. Standalone Node extension tests supply a fixture registry.
const loadSettingHandles: LoadSettingHandles = () => import("@oh-my-pi/pi-coding-agent/config/registry");

type LinkSocketConstructor = new (
  url: string,
  options: { headers: Record<string, string> },
) => LinkSocket;

const defaultLoadBtw: NonNullable<DesktopLoaders["loadBtw"]> = () =>
  import("@oh-my-pi/pi-coding-agent/modes/rpc/rpc-btw");
const defaultLoadGoal: NonNullable<DesktopLoaders["loadGoal"]> = () =>
  import("@oh-my-pi/pi-coding-agent/modes/rpc/rpc-goal");
const defaultLoadPicker: NonNullable<DesktopLoaders["loadPicker"]> = () =>
  import("@oh-my-pi/pi-coding-agent/modes/rpc/rpc-model-picker");
const defaultLoadAcpBuiltins: NonNullable<DesktopLoaders["loadAcpBuiltins"]> = () =>
  import("@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins");

function envStateDir(): string {
  const pulse = process.env.OMP_PULSE_STATE_DIR?.trim();
  if (pulse) return pulse;
  const legacy = process.env.OMP_REMOTE_STATE_DIR?.trim();
  if (legacy) return legacy;
  return EMBEDDED_STATE_DIR.trim();
}

function enqueue<T>(
  state: BridgeState,
  operation: () => Promise<T> | T,
): Promise<T> {
  const next = state.operationTail.then(operation, operation) as Promise<T>;
  state.operationTail = next.catch(() => undefined);
  return next;
}

/**
 * Stop using the current socket, if any, without scheduling a dial. The
 * handlers are cleared first: a socket this file let go of must not report
 * back into a newer one's state.
 */
function detachLink(state: BridgeState, reason: string): void {
  const socket = state.socket;
  state.socket = undefined;
  const linkedAt = state.linkedAt;
  state.linkedAt = undefined;
  resetStreamState(state);
  if (linkedAt !== undefined && Date.now() - linkedAt >= STABLE_LINK_MS) {
    state.reconnectAttempt = 0;
  }
  if (!socket) return;
  socket.onopen = null;
  socket.onmessage = null;
  socket.onclose = null;
  socket.onerror = null;
  try {
    socket.close(1000, reason);
  } catch {
    // Already closed, or never opened.
  }
}

function scheduleDial(state: BridgeState): void {
  if (state.closed || state.reconnectTimer !== undefined) return;
  const last = RECONNECT_DELAYS_MS.length - 1;
  const delay = RECONNECT_DELAYS_MS[Math.min(state.reconnectAttempt, last)];
  state.reconnectAttempt = Math.min(state.reconnectAttempt + 1, last);
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = undefined;
    void openLink(state);
  }, delay);
  // Never hold the user's omp open for a daemon that is not there.
  state.reconnectTimer.unref?.();
}

/** The socket ended or misbehaved: let go of it and dial again. */
function dropLink(state: BridgeState, socket: LinkSocket, reason: string): void {
  if (state.socket !== socket) return;
  detachLink(state, reason);
  scheduleDial(state);
}

/**
 * Requests that wait for the owner to finish something: a turn's admission, a
 * compaction, or a move that omp completes only after awaiting this very
 * extension's session handlers. Held in the control queue they waited on
 * themselves: Clear context hung until omp gave up on the handler, every
 * rewind was cancelled by the navigation guard, and Stop sat behind the
 * `/commit` turn or compaction it was meant to end.
 */
const AWAITS_OWNER: ReadonlySet<ControlMethod> = new Set<ControlMethod>([
  "prompt",
  "resume",
  "abort_and_deliver_queue",
  "session_command",
  "compact",
  "clear_context",
  "tree_goto",
]);

/** Run one request the daemon sent and serialise its answer. */
async function control(
  state: BridgeState,
  frame: Record<string, unknown>,
  bytes: number,
): Promise<ControlReply> {
  try {
    const request = parseControlRequest(frame, bytes);
    if (request.method === "answer_dialog") {
      // A dialog can be raised BY a queued control operation (a model change
      // that asks for confirmation), so its answer must not wait behind it.
      return await dispatch(state, request);
    }
    if (AWAITS_OWNER.has(request.method)) {
      // Do not hold the control queue the owner's lifecycle hooks must publish
      // through, and do not mark settings as applying: that would cancel the
      // owner's navigation.
      // Track active admission so a racing `close_if_idle` sees busy and refuses.
      state.promptAdmitting += 1;
      try {
        await state.operationTail;
        return await dispatch(state, request);
      } finally {
        state.promptAdmitting = Math.max(0, state.promptAdmitting - 1);
      }
    }
    if (
      request.method === "execute_bash" ||
      request.method === "abort_bash" ||
      request.method === "btw" ||
      request.method === "btw_cancel" ||
      request.method === "get_btw_history" ||
      request.method === "abort_retry" ||
      request.method === "abort_branch_summary" ||
      request.method === "promote_queued_message" ||
      request.method === "steer_subagent" ||
      request.method === "cancel_subagent" ||
      request.method === "get_subagents" ||
      request.method === "set_subagent_subscription" ||
      request.method === "get_model_picker" ||
      request.method === "get_session_stats" ||
      request.method === "get_available_thinking_levels" ||
      request.method === "get_last_assistant_text" ||
      request.method === "get_messages" ||
      request.method === "get_messages_page"
    ) {
      // Side questions, shell runs, aborts, queue promotion and read-only queries
      // must run concurrently without waiting behind slow serialised mutations.
      return await dispatch(state, request);
    }
    return await enqueue(state, async () => {
      state.applyingSettings = request.method !== "get_state";
      try {
        return await dispatch(state, request);
      } finally {
        state.applyingSettings = false;
      }
    });
  } catch (error) {
    return errorResponse(error);
  }
}

async function receiveFrame(state: BridgeState, socket: LinkSocket, raw: string): Promise<void> {
  let frame: unknown;
  try {
    frame = JSON.parse(raw);
  } catch {
    return;
  }
  if (!isRecord(frame)) return;
  if (frame.type === "refused") {
    // The daemon will refuse every dial until one side is updated: say why
    // once, and fall back to the slowest cadence.
    state.reconnectAttempt = RECONNECT_DELAYS_MS.length - 1;
    if (!state.refusalShown && typeof frame.reason === "string") {
      state.refusalShown = true;
      try {
        state.context?.ui?.notify?.(`omp-pulse: ${frame.reason}`, "warning");
      } catch {
        // The notice is a courtesy; the terminal may have no UI to show it.
      }
    }
    return;
  }
  if (frame.type === "watch" && typeof frame.watching === "boolean") {
    if (state.watching !== frame.watching) {
      state.watching = frame.watching;
      const current = state.currentAssistant;
      resetStreamState(state);
      state.currentAssistant = current;
      if (state.watching && current) {
        // Let an update already in this task supply the fresh full frame. If
        // the provider is silent, don't wait for it to write another token.
        state.resumeTimer = setTimeout(() => {
          state.resumeTimer = undefined;
          if (state.socket !== socket || !state.watching || state.currentAssistant !== current) return;
          broadcastAssistantUpdate(state, socket, { type: "message_update", message: current });
        }, 0);
      }
    }
    return;
  }
  if (frame.type === "resync") {
    state.streamBase = undefined;
    return;
  }
  if (frame.type !== "rpc" || typeof frame.id !== "number" || !Number.isSafeInteger(frame.id)) return;
  const reply = await control(state, frame, Buffer.byteLength(raw, "utf8"));
  // Answer on the socket that asked; after a rebind the daemon has already
  // failed that request.
  sendFrame(state, socket, `{"type":"rpc_result","id":${frame.id},"status":${reply.status},"body":${reply.json}}`);
}

/**
 * Tell the daemon which conversation this owner has open. Sent first on
 * every socket, and again on the same socket when omp moves to another
 * conversation (`/resume`, `/new`, a branch): the daemon rebinds in place, so
 * a request in flight across the switch still gets its answer.
 */
function sayHello(state: BridgeState, socket: LinkSocket): void {
  const context = state.context;
  const sessionPath = state.boundSessionPath;
  if (state.socket !== socket || !context || sessionPath === undefined) return;
  // Every fresh hello starts watched until the daemon says otherwise, with no
  // delta base carried over from an earlier socket or conversation.
  state.watching = true;
  resetStreamState(state);
  const session = linkedOwnerSession(state);
  const missed = missedEvents(state);
  try {
    const pending = pendingPlanReview(context);
    if (pending) {
      // Re-read the options: keep-context can change when the terminal moves
      // the execution slider. Preserve an in-progress feedback step.
      const offered = state.planReview;
      if (!offered || offered.reviewId !== pending.reviewId || offered.dialog.frame.method !== "input") {
        offerPlanReview(state, pending, "choice", "hello");
      }
    } else if (state.planReview) {
      withdrawPlanReview(state, state.planReview.reviewId);
    }
    const controls = supportedRunControls(session);
    const sm = context.sessionManager as unknown as {
      getLeafId?: unknown;
      appendLabelChange?: unknown;
      appendCustomEntry?: unknown;
    } | undefined;
    const capabilities = [
      ...LIVE_CAPABILITIES,
      ...(typeof sm?.getLeafId === "function" ? ["prompt_if_unchanged"] : []),
      ...(typeof state.api.getCommands === "function" ? ["commands"] : []),
      ...(controls.resume ? ["resume"] : []),
      ...(controls.deliverQueue ? ["abort_and_deliver_queue"] : []),
      ...(session?.settings ? ["session_controls", "slash_commands"] : []),
      ...(typeof context.compact === "function" && typeof session?.compact === "function" ? ["compaction_styles"] : []),
      ...(typeof session?.getTodoPhases === "function" && typeof session.commitTodoPhases === "function" ? ["set_todos"] : []),
      ...(typeof session?.executeBash === "function" ? ["bash"] : []),
      ...(typeof session?.abortBash === "function" ? ["abort_bash"] : []),
      ...(typeof sm?.appendLabelChange === "function" ? ["tree_label"] : []),
      ...(typeof session?.navigateTree === "function" && typeof sm?.appendCustomEntry === "function" ? ["tree_goto"] : []),
      ...(typeof session?.promoteQueuedMessage === "function" ? ["promote_queued_message"] : []),
      ...(session ? ["btw", "session_queries"] : []),
      ...(session?.goalRuntime || typeof session?.getGoalModeState === "function" ? ["goal"] : []),
      ...(typeof session?.getPlanModeState === "function" && typeof session.setPlanModeState === "function" ? ["plan_mode"] : []),
      ...(typeof session?.setSteeringMode === "function" || typeof session?.setAutoRetryEnabled === "function" || typeof session?.setFastMode === "function" ? ["session_settings"] : []),
      ...(typeof session?.abortRetry === "function" ? ["abort_retry"] : []),
      ...(typeof session?.abortBranchSummary === "function" ? ["abort_branch_summary"] : []),
      ...(typeof session?.resetSessionContext === "function" ? ["clear_context"] : []),
      ...(typeof session?.exportToHtml === "function" ? ["export_html"] : []),
      ...(session?.modelRegistry ? ["model_picker"] : []),
      ...(typeof session?.abort === "function" && typeof session?.prompt === "function" ? ["interrupt_prompt"] : []),
    ];
    socket.send(JSON.stringify({
      type: "hello",
      protocol: LINK_PROTOCOL,
      extension: EXTENSION_ID,
      omp: ownerHost(state)?.VERSION,
      pid: process.pid,
      ...(state.agentId ? { agentId: state.agentId } : {}),
      sessionPath,
      isStreaming: isStreaming(state, context),
      ...(state.runState === "awaiting" ? { awaitingAsyncWork: true } : {}),
      ...(missed.length > 0 ? { missed } : {}),
      capabilities,
      feedbackRequests: feedbackRequests(state),
      dialogRequests: reofferDialogs(state),
      agents: agentRoster(state),
    }));
  } catch {
    dropLink(state, socket, "hello failed");
    return;
  }
  state.linkedAt ??= Date.now();
  state.unheardEnd = undefined;
  if (state.lastReply) state.lastReply.heard = true;
  // A phone's state read may have landed just before this writer bound.
  // Send the current board after hello so it belongs to the new binding.
  publishTodos(state, session?.getTodoPhases?.());
  state.lastCommandsFrame = undefined;
  void publishCommands(state);
}

/**
 * Dial the daemon and say hello. One socket carries everything: the hello
 * names the bound conversation and whether a turn is running (so a daemon
 * that connects mid-turn shows it at once), then agent events flow out, with
 * agent_end normalized to RPC terminality, and the daemon's requests flow in.
 * The connection is the liveness: when omp exits the daemon sees it close.
 */
async function openLink(state: BridgeState): Promise<void> {
  if (state.closed || state.socket || state.dialling) return;
  if (state.boundSessionPath === undefined) return;
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = undefined;
  state.dialling = true;
  let endpoint: LinkEndpoint | undefined;
  try {
    endpoint = await readEndpoint(envStateDir());
  } finally {
    state.dialling = false;
  }
  if (state.closed || state.socket || state.boundSessionPath === undefined) return;
  if (!endpoint) {
    scheduleDial(state);
    return;
  }
  let socket: LinkSocket;
  try {
    // Bun's WebSocket client takes request headers as a second argument,
    // which the DOM typing of the global does not describe.
    const Socket = WebSocket as unknown as LinkSocketConstructor;
    socket = new Socket(`ws://127.0.0.1:${endpoint.port}/link`, {
      headers: { authorization: `Bearer ${endpoint.token}` },
    });
  } catch {
    scheduleDial(state);
    return;
  }
  state.socket = socket;
  // Each build publishes a fresh link credential. Count short connections
  // to that daemon only: consecutive updates used to run the delay past
  // the three seconds the daemon holds a terminal's turn and questions.
  const daemon = createHash("sha256").update(endpoint.token).digest("hex");
  socket.onopen = () => {
    if (state.socket !== socket) return;
    if (state.linkedDaemon !== daemon) {
      state.linkedDaemon = daemon;
      state.reconnectAttempt = 0;
    }
    sayHello(state, socket);
  };
  socket.onmessage = (event) => {
    if (state.socket !== socket || typeof event.data !== "string") return;
    // A raw handler that rejects would surface as an unhandled rejection in
    // the user's omp; `control` already turns every failure into a reply.
    receiveFrame(state, socket, event.data).catch(() => undefined);
  };
  socket.onclose = () => dropLink(state, socket, "closed");
  socket.onerror = () => dropLink(state, socket, "error");
}

function subscribeOwner(state: BridgeState, session: OwnerSession, binding: string): () => void {
  let active = true;
  const isCurrent = () => active && !state.closed && state.boundSessionPath === binding;
  const queueEvents = state.queueAccess.observeDeliveries(session,
    queue => broadcastEvent(state, { type: "queue_update", ...queue }),
    () => isCurrent() && state.linkedAt !== undefined);
  const events = session.subscribe?.((event) => {
    if (!isCurrent() || state.linkedAt === undefined || !isRecord(event)) return;
    switch (event.type) {
      case "queue_update": {
        if (queueEvents) break;
        state.queueAccess.afterMutation(() => {
          if (!isCurrent() || state.linkedAt === undefined) return;
          const queue = state.queueAccess.snapshot(session);
          broadcastEvent(state, queue ? { ...event, ...queue } : event);
        });
        break;
      }
      case "tool_execution_end":
        // The todo tool installs the new board before returning (including
        // during maintenance). Never poll the board on token updates.
        if (event.toolName === "todo" && event.isError !== true) publishTodos(state, session.getTodoPhases?.());
        break;
      case "todo_auto_clear":
        publishTodos(state, session.getTodoPhases?.());
        break;
      case "thinking_level_changed":
      case "model_changed":
      case "notice":
      case "goal_updated":
      case "btw_record":
      case "config_update":
      case "session_info_update":
      case "extension_error":
      case "command_output":
      case "manual_compaction_start":
      case "manual_compaction_end":
        // Forward native AgentSession events directly to the phone.
        broadcastEvent(state, event);
        if (state.goalController?.startedByBridge && event.type === "goal_updated") {
          state.goalController.controller.observe(event);
        }
        break;
      case "message_start":
      case "agent_end":
        if (state.goalController?.startedByBridge) {
          state.goalController.controller.observe(event);
        }
        break;
    }
  });
  const commands = session.subscribeCommandMetadataChanged?.(() => {
    if (isCurrent()) void publishCommands(state);
  });
  return () => {
    active = false;
    queueEvents?.();
    events?.();
    commands?.();
  };
}

async function stopLink(state: BridgeState): Promise<void> {
  if (state.stopping) return state.stopping;
  state.stopping = (async () => {
    state.closed = true;
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = undefined;
    state.unsubscribeOwner?.();
    state.unsubscribeOwner = undefined;
    state.unsubscribeAgents?.();
    state.unsubscribeAgents = undefined;
    clearTimeout(state.rosterTimer);
    state.rosterTimer = undefined;
    state.restoreFeedbackUI?.();
    state.restoreDialogUI?.();
    state.dialogs.clear();
    state.planReview = undefined;
    state.lastCommandsFrame = undefined;
    state.feedback.clear();
    state.feedbackBytes = 0;
    state.feedbackSessionPath = undefined;
    forgetRun(state);
    await state.btwController?.controller.close().catch(() => undefined);
    state.btwController = undefined;
    state.goalController = undefined;
    state.modelPicker = undefined;
    state.planSavedTools = undefined;
    // After any control request already running, so its reply still goes out.
    await enqueue(state, () => {
      detachLink(state, "shutdown");
      state.boundSessionPath = undefined;
    });
  })();
  return state.stopping;
}

// omp puts these two ids in the environment of a tool, not in the header
// of an independent `omp -p` it starts. Record them before the first turn,
// while omp itself is the sole writer. A tool can also resume a real chat.
function recordHelperOrigin(pi: ExtensionAPI, context: ExtensionContext): void {
  const parentId = process.env.PI_SESSION_ID?.trim();
  const toolCallId = process.env.PI_TOOL_CALL_ID?.trim();
  if (!parentId || !toolCallId) return;
  const manager = context.sessionManager;
  const sessionId = manager.getSessionId?.();
  const header = manager.getHeader?.();
  if (header && "toolOrigin" in header) return; // native omp wrote it at creation
  if (!sessionId || parentId === sessionId || !manager.getSessionFile?.() ||
      header?.id !== sessionId || header.parentSession || header.continuationOf) return;

  // At startup omp has applied the initial model settings and activated
  // this session once. Unknown history is not evidence of a new session.
  let activations = 0;
  const entries = manager.getEntries?.();
  if (!entries) return;
  for (const entry of entries) {
    if (entry.type === "custom" && entry.customType === "session_activation") activations++;
    else if (entry.type !== "model_change" && entry.type !== "thinking_level_change" &&
             entry.type !== "service_tier_change") return;
  }
  if (activations === 1) pi.appendEntry("omp-pulse-helper", { sessionId, parentId, toolCallId });
}

export default function ompPulseControl(
  pi: ExtensionAPI,
  loadHandles = loadSettingHandles,
  loadSpeed = loadModelSpeedApi,
  loaders: DesktopLoaders = {},
): void {
  if (process.env.OMP_PULSE_CHILD !== "1") registerLibrary(pi, envStateDir());
  const state: BridgeState = {
    api: pi,
    stateDir: envStateDir,
    dropLink,
    loadHandles,
    loadSpeed,
    loaders: {
      loadBtw: loaders.loadBtw ?? defaultLoadBtw,
      loadGoal: loaders.loadGoal ?? defaultLoadGoal,
      loadPicker: loaders.loadPicker ?? defaultLoadPicker,
      loadAcpBuiltins: loaders.loadAcpBuiltins ?? defaultLoadAcpBuiltins,
    },
    context: undefined,
    socket: undefined,
    linkedAt: undefined,
    dialling: false,
    reconnectTimer: undefined,
    reconnectAttempt: 0,
    refusalShown: false,
    boundSessionPath: undefined,
    closed: false,
    applyingSettings: false,
    promptAdmitting: 0,
    operationTail: Promise.resolve(),
    stopping: undefined,
    agentId: undefined,
    runState: "idle",
    lastReply: undefined,
    unheardEnd: undefined,
    unwatchRun: undefined,
    feedback: new Map(),
    feedbackBytes: 0,
    feedbackSessionPath: undefined,
    feedbackInstance: randomBytes(16).toString("hex"),
    feedbackSequence: 0,
    feedbackUI: undefined,
    restoreFeedbackUI: undefined,
    dialogs: new Map(),
    planReview: undefined,
    dialogSequence: 0,
    dialogUI: undefined,
    restoreDialogUI: undefined,
    unsubscribeOwner: undefined,
    lastCommandsFrame: undefined,
    unsubscribeAgents: undefined,
    rosterTimer: undefined,
    queueAccess: new OwnerQueueAccess(),
    watching: true,
    streamSeq: 0,
    streamBase: undefined,
    lastMarkKind: undefined,
  };

  const onSessionReady = async (
    event: unknown,
    context: ExtensionContext,
  ): Promise<void> => {
    // Only the interactive desktop session is the phone's counterpart.
    // Subagents are identified explicitly via context.agent (kind "sub",
    // 18.3.2+); older binaries fall back to the hasUI heuristic. Under the
    // earlier per-omp descriptor, every task call overwrote the desktop's
    // entry with the child's session (and removed it at the child's
    // shutdown), leaving the real desktop conversation unreachable; a
    // subagent's hello would rebind the link the same way. The daemon's own
    // RPC children (OMP_PULSE_CHILD) are already driven over their stdio; a
    // link there would deliver every event to the phone twice.
    const agent = (
      context as ExtensionContext & {
        agent?: { kind?: string; id?: string };
      }
    ).agent;
    // A helper started by a phone agent inherits OMP_PULSE_CHILD too.
    if (agent?.kind === "main" && isRecord(event) && event.type === "session_start" &&
        (context.mode === "print" || context.mode === "json")) {
      recordHelperOrigin(pi, context);
    }
    if ((agent && agent.kind !== "main") ||
      (context.mode !== undefined ? context.mode !== "tui" : !context.hasUI)) return;
    if (process.env.OMP_PULSE_CHILD === "1") return;
    // session_shutdown closes the link for the whole process. Without
    // re-arming here, the next start/switch in the same process would never
    // dial again, leaving the phone without this conversation until omp
    // restarts.
    if (state.stopping) {
      try {
        await state.stopping;
      } catch {
        // Teardown is best-effort; re-arm regardless.
      }
      state.stopping = undefined;
    }
    state.closed = false;
    await enqueue(state, async () => {
      const previous = state.boundSessionPath;
      const binding = currentSessionPath(context);
      const switched = previous !== binding || (isRecord(event) && event.type === "session_clear");
      if (previous !== binding) {
        state.capOverrides?.restore();
        state.capOverrides = undefined;
      }
      state.context = context;
      state.agentId = typeof agent?.id === "string" ? agent.id : undefined;
      state.boundSessionPath = binding;
      const session = linkedOwnerSession(state);
      if (switched) {
        state.queueAccess.forgetWithdrawals();
        await state.btwController?.controller.close().catch(() => undefined);
        state.btwController = undefined;
        state.goalController = undefined;
        state.modelPicker = undefined;
        state.planSavedTools = undefined;
        // Navigation retires a run even if omp abandons it without agent_end.
        resetStreamState(state);
        forgetRun(state);
        const activity = runActivity(session);
        state.runState = activity === "idle" && !context.isIdle() ? "running" : activity;
        state.dialogs.clear();
        state.planReview = undefined;
        state.feedback.clear();
        state.feedbackBytes = 0;
        state.feedbackSessionPath = binding;
      }
      const ui = session?.extensionRunner?.getUIContext?.() ?? context.ui;
      mirrorFeedbackUI(state, ui);
      mirrorDialogs(state, ui);
      state.unsubscribeOwner?.();
      state.unsubscribeOwner = session && binding !== undefined ? subscribeOwner(state, session, binding) : undefined;
      // The registry is process-wide, so one subscription serves every
      // conversation this omp moves through; stopLink drops it.
      try {
        state.unsubscribeAgents ??= agentRegistry(state)?.onChange?.(() => scheduleRoster(state));
      } catch {
        // An omp without an agent registry has no subagents to show.
      }
      // A link speaks for one conversation at a time. After /resume, /new or
      // a branch the owner says hello again, naming the new one, so the
      // daemon never labels events with the conversation left behind. With
      // no session file there is nothing to speak for.
      if (binding === undefined) {
        detachLink(state, "no session file");
      } else if (switched && state.socket && state.linkedAt !== undefined) {
        sayHello(state, state.socket);
      }
      await openLink(state);
    });
  };

  // setModel may await metadata. A native navigation during that await must
  // not redirect the settings write into a different conversation.
  const guardNavigation = () =>
    state.applyingSettings ? { cancel: true } : undefined;
  pi.on("session_before_switch", guardNavigation);
  pi.on("session_before_branch", guardNavigation);
  pi.on("session_before_tree", guardNavigation);

  pi.on("agent_end", (event: unknown) => {
    if (!isRecord(event)) return;
    // The owner has already decided whether maintenance/retry/queued work
    // continues the turn. isIdle() only describes the underlying model call
    // and can be true here even though that logical turn has not finished.
    const isTerminal = event.willContinue !== true && event.isTerminal !== false;
    // Since omp 18.21 the extension runner projects native agent_pause to
    // `agent_end` with these flags. Match the RPC wire's awaiting loop end.
    state.unwatchRun?.();
    state.unwatchRun = undefined;
    if (isTerminal || event.awaitingAsyncWork === true) {
      runStopped(state, event, isTerminal ? "idle" : "awaiting");
      return;
    }
    broadcastEvent(state, { ...event, isTerminal });
    state.unwatchRun = watchQuietRun(() => linkedOwnerSession(state), () =>
      runStopped(state, { type: "agent_end", messages: [], awaitingAsyncWork: true }, "awaiting"));
  });

  pi.on("plan_review_requested", (event: PlanReviewRequestedEvent) => {
    const context = state.context;
    if (!context || !state.boundSessionPath || currentSessionPath(context) !== state.boundSessionPath ||
      typeof context.resolvePlanReview !== "function" || typeof context.getPendingPlanReview !== "function" ||
      event.reviewId === state.planReview?.reviewId) return;
    const sessionId = context.sessionManager.getSessionId?.();
    if (sessionId !== undefined && sessionId !== event.sessionId) return;
    offerPlanReview(state, event);
  });
  pi.on("plan_review_resolved", (event: PlanReviewResolvedEvent) => {
    withdrawPlanReview(state, event.reviewId);
  });

  pi.on("retry_fallback_applied", (event, context) => {
    // The daemon installs its own child owner hook; globally installed
    // desktop extensions can also load there and must not journal twice.
    if (!state.context || process.env.OMP_PULSE_CHILD === "1") return;
    // OMP persists only the ephemeral model switch, not its explanation.
    // Append through the sole owner, never from the daemon/file reader.
    pi.appendEntry("omp-pulse-model-fallback", event);
    const receipt = context.sessionManager.getLeafEntry?.();
    const at = receipt ? Date.parse(receipt.timestamp) : NaN;
    broadcastEvent(state, {
      ...event,
      ...(receipt?.type === "custom" && receipt.customType === "omp-pulse-model-fallback"
        ? { entryId: receipt.id, ...(Number.isFinite(at) ? { at } : {}) } : {}),
    });
  });

  for (const name of FORWARDED_EVENTS) {
    pi.on(name, (event: unknown) => {
      if (name === "agent_start") {
        state.runState = "running";
        forgetRun(state);
      }
      const heard = broadcastEvent(state, event);
      if (name === "message_end" && isRecord(event) && isRecord(event.message) && event.message.role === "assistant") {
        state.lastReply = { event, heard };
      }
    });
  }

  pi.on("session_start", onSessionReady);
  pi.on("session_switch", onSessionReady);
  pi.on("session_clear", onSessionReady);
  pi.on("session_branch", onSessionReady);
  pi.on("session_tree", onSessionReady);
  pi.on("session_shutdown", async () => {
    state.capOverrides?.restore();
    state.capOverrides = undefined;
    await stopLink(state);
  });
}
