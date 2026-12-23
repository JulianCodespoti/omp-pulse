// The omp session that owns the linked conversation, and how it stands now.
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type {
  BridgeState,
  OwnerHost,
  OwnerSession,
  QueueState,
  RunControls,
  StateData,
} from "./pulse-control-types.ts";
import { BridgeError, isRecord, sanitizeModel } from "./pulse-control-request.ts";

export function ownerHost(state: BridgeState): OwnerHost | undefined {
  const api = state.api as unknown as { pi?: OwnerHost };
  return api.pi;
}

export function linkedOwnerSession(state: BridgeState): OwnerSession | undefined {
  const host = ownerHost(state);
  try {
    return host?.AgentRegistry?.global?.()?.get?.(state.agentId ?? host.MAIN_AGENT_ID ?? "Main")?.session ?? undefined;
  } catch {
    return undefined;
  }
}

export function ownerSession(state: BridgeState): OwnerSession {
  const session = linkedOwnerSession(state);
  if (!session || typeof session !== "object") {
    throw new BridgeError("This omp version cannot expose the desktop prompt owner; update omp and reload the desktop-control extension.", {
      status: 502, code: "unsupported_owner_api",
    });
  }
  return session;
}

export function supportedRunControls(session: OwnerSession | undefined): RunControls {
  return {
    resume: typeof session?.resume === "function",
    deliverQueue: typeof session?.abort === "function" &&
      typeof session.isStreaming === "boolean" && typeof session.hasInterruptibleInput === "boolean",
  };
}

export function currentSessionPath(context: ExtensionContext): string | undefined {
  const manager = context.sessionManager as
    | { getSessionFile?: () => string | undefined }
    | undefined;
  return typeof manager?.getSessionFile === "function"
    ? manager.getSessionFile()
    : undefined;
}

export function isStreaming(state: BridgeState, context: ExtensionContext): boolean {
  return state.runState === "running" || (state.runState === "idle" && !context.isIdle());
}

export function currentState(state: BridgeState): StateData {
  const contextMeasuredAfter = Date.now();
  const context = state.context;
  if (!context) {
    throw new BridgeError("desktop session is not initialized", {
      status: 503,
      code: "no_session",
    });
  }
  const level = state.api.getThinkingLevel();
  let queuedMessages: QueueState | undefined;
  let configuredThinkingLevel: string | undefined;
  let thinkingLevels: StateData["thinkingLevels"];
  let todoPhases: StateData["todoPhases"];
  let fastModeTier: StateData["fastModeTier"];
  let steeringMode: StateData["steeringMode"] = null;
  let followUpMode: StateData["followUpMode"] = null;
  let interruptMode: StateData["interruptMode"] = null;
  const session = linkedOwnerSession(state);
  const runControls = supportedRunControls(session);
  if (runControls.resume) {
    // Mirror the owner's #resumeIdle guard, including skill prompts and
    // summaries; a new chat with only assistant/system messages can't resume.
    const isUserAuthored = ownerHost(state)?.isUserAuthoredMessage;
    runControls.resume = session?.messages?.some((message) =>
      message.role === "compactionSummary" || message.role === "branchSummary" ||
      (isUserAuthored ? isUserAuthored(message) : message.role === "user")
    ) === true;
  }
  if (session) {
    queuedMessages = state.queueAccess.snapshot(session) ?? session.getQueuedMessages?.();
    if (session.configuredThinkingLevel) configuredThinkingLevel = session.configuredThinkingLevel() ?? "";
    thinkingLevels = session.getAvailableEffortSelectors?.();
    todoPhases = session.getTodoPhases?.();
    if (typeof session.isFastModeEnabled === "function" && typeof session.isUltrafastModeEnabled === "function") {
      fastModeTier = session.isUltrafastModeEnabled() ? "ultrafast" : session.isFastModeEnabled() ? "fast" : "off";
    }
    steeringMode = session.steeringMode === "all" || session.steeringMode === "one-at-a-time" ? session.steeringMode : null;
    followUpMode = session.followUpMode === "all" || session.followUpMode === "one-at-a-time" ? session.followUpMode : null;
    interruptMode = session.interruptMode === "immediate" || session.interruptMode === "wait" ? session.interruptMode : null;
  }
  let modelFallback: Record<string, unknown> | null | undefined;
  const branch = context.sessionManager.getBranch?.();
  if (branch) {
    modelFallback = null;
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry.type !== "custom" || entry.customType !== "omp-pulse-model-fallback" || !isRecord(entry.data)) continue;
      const at = Date.parse(entry.timestamp);
      modelFallback = { ...entry.data, entryId: entry.id, ...(Number.isFinite(at) ? { at } : {}) };
      break;
    }
  }
  const isCompacting = session?.isCompacting;
  const compactionStyles = typeof context.compact === "function" && typeof session?.compact === "function";
  const sessionName = state.api.getSessionName?.();
  const contextUsage = context.getContextUsage?.();
  const fastModeEnabled = typeof session?.isFastModeEnabled === "function" ? session.isFastModeEnabled() : undefined;
  const slowModeSupported = typeof session?.isSlowModeSupported === "function" ? session.isSlowModeSupported() : undefined;
  const slowModeEnabled = typeof session?.isSlowModeEnabled === "function" ? session.isSlowModeEnabled() : undefined;
  const slowModeScope = typeof session?.getSlowModeScope === "function" ? session.getSlowModeScope() : undefined;
  const autoRetryEnabled = typeof session?.autoRetryEnabled === "boolean" ? session.autoRetryEnabled : undefined;
  const goal = typeof session?.getGoalModeState === "function" ? (session.getGoalModeState()?.goal ?? null) : undefined;
  const planMode = typeof session?.getPlanModeState === "function" ? session.getPlanModeState()?.enabled === true : undefined;
  const messageCount = Array.isArray(session?.messages) ? session.messages.length : undefined;
  const settingsReadOnly = !(
    typeof session?.setSteeringMode === "function" &&
    typeof session?.setFollowUpMode === "function" &&
    typeof session?.setInterruptMode === "function"
  );
  return {
    isDesktop: true,
    ...(typeof sessionName === "string" && sessionName ? { sessionName } : {}),
    model: sanitizeModel(context.model),
    thinkingLevel: typeof level === "string" ? level : null,
    ...(configuredThinkingLevel !== undefined ? { configuredThinkingLevel } : {}),
    ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
    ...(fastModeTier !== undefined ? { fastModeTier } : {}),
    ...(fastModeEnabled !== undefined ? { fastModeEnabled } : {}),
    ...(slowModeSupported !== undefined ? { slowModeSupported } : {}),
    ...(slowModeEnabled !== undefined ? { slowModeEnabled } : {}),
    ...(slowModeScope !== undefined ? { slowModeScope } : {}),
    ...(modelFallback !== undefined ? { modelFallback } : {}),
    isStreaming: isStreaming(state, context),
    ...(isCompacting !== undefined ? { isCompacting } : {}),
    autoCompactionEnabled: session?.autoCompactionEnabled,
    ...(autoRetryEnabled !== undefined ? { autoRetryEnabled } : {}),
    compactionStyles,
    shakeSupported: typeof session?.shake === "function",
    hasPendingAsyncWork: state.runState === "awaiting",
    runControls,
    todoEditingSupported: typeof session?.getTodoPhases === "function" && typeof session.commitTodoPhases === "function",
    ...(todoPhases !== undefined ? { todoPhases } : {}),
    ...(contextUsage !== undefined ? { contextUsage } : {}),
    contextMeasuredAfter,
    steeringMode,
    followUpMode,
    interruptMode,
    settingsReadOnly,
    ...(goal !== undefined ? { goal } : {}),
    ...(planMode !== undefined ? { planMode } : {}),
    ...(messageCount !== undefined ? { messageCount } : {}),
    ...(queuedMessages ? { queuedMessages } : {}),
  };
}

export function assertIdle(state: BridgeState, context: ExtensionContext, session?: OwnerSession): void {
  if (state.runState !== "idle" || !context.isIdle() || session?.isCompacting) {
    throw new BridgeError("desktop session is busy", {
      status: 409,
      code: "session_busy",
    });
  }
}

export function assertBoundSession(
  state: BridgeState,
  requestedPath: string,
): ExtensionContext {
  const context = state.context;
  if (!context) {
    throw new BridgeError("desktop session is not initialized", {
      status: 503,
      code: "no_session",
    });
  }
  const actualPath = currentSessionPath(context);
  if (actualPath === undefined) {
    throw new BridgeError("desktop session has no session file", {
      status: 503,
      code: "no_session",
    });
  }
  if (actualPath !== requestedPath) {
    throw new BridgeError(
      "session path does not match the active desktop session",
      {
        status: 409,
        code: "session_mismatch",
      },
    );
  }
  return context;
}

export function actualStateOrUndefined(state: BridgeState): StateData | undefined {
  try {
    return currentState(state);
  } catch {
    return undefined;
  }
}
