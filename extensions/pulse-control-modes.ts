// Side questions, goal mode and plan mode.
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { BridgeState, BtwControllerLike, GoalControllerLike, OwnerSession } from "./pulse-control-types.ts";
import { BridgeError, type ControlReply, type ControlRequest, jsonResponse } from "./pulse-control-request.ts";
import { ownerSession } from "./pulse-control-session.ts";
import { broadcastEvent } from "./pulse-control-stream.ts";

async function getBtwController(state: BridgeState, session: OwnerSession): Promise<BtwControllerLike> {
  if (state.btwController && state.btwController.session === session) {
    return state.btwController.controller;
  }
  await state.btwController?.controller.close().catch(() => undefined);
  state.btwController = undefined;
  let mod: { RpcBtwController: new (session: unknown, emit: (event: unknown) => void) => BtwControllerLike };
  try {
    mod = await state.loaders.loadBtw();
  } catch {
    throw new BridgeError("Side questions are unavailable in this omp version.", {
      status: 502, code: "unsupported_owner_api",
    });
  }
  if (typeof mod?.RpcBtwController !== "function") {
    throw new BridgeError("Side questions are unavailable in this omp version.", {
      status: 502, code: "unsupported_owner_api",
    });
  }
  const controller = new mod.RpcBtwController(session, (event: unknown) => {
    broadcastEvent(state, event);
  });
  state.btwController = { session, controller };
  return controller;
}

async function getGoalController(state: BridgeState, session: OwnerSession): Promise<{ controller: GoalControllerLike; entry: NonNullable<BridgeState["goalController"]> }> {
  if (state.goalController && state.goalController.session === session) {
    return { controller: state.goalController.controller, entry: state.goalController };
  }
  let mod: { RpcGoalController: new (session: unknown) => GoalControllerLike };
  try {
    mod = await state.loaders.loadGoal();
  } catch {
    throw new BridgeError("Goal mode is unavailable in this omp version.", {
      status: 502, code: "unsupported_owner_api",
    });
  }
  if (typeof mod?.RpcGoalController !== "function") {
    throw new BridgeError("Goal mode is unavailable in this omp version.", {
      status: 502, code: "unsupported_owner_api",
    });
  }
  const controller = new mod.RpcGoalController(session);
  const entry = { session, controller, startedByBridge: false };
  state.goalController = entry;
  return { controller, entry };
}

export async function runPlanMode(
  state: BridgeState,
  context: ExtensionContext,
  params: Record<string, unknown>,
): Promise<ControlReply> {
  const enabled = params.enabled;
  if (typeof enabled !== "boolean") {
    throw new BridgeError("enabled must be true or false", { status: 400, code: "invalid_request" });
  }
  const session = ownerSession(state);
  if (typeof session.getPlanModeState !== "function" || typeof session.setPlanModeState !== "function") {
    throw new BridgeError("Plan mode is unavailable in this omp version.", {
      status: 502, code: "unsupported_owner_api",
    });
  }
  const sm = context.sessionManager as unknown as {
    appendModeChange?: (mode: string, data?: Record<string, unknown>) => void;
    buildSessionContext?: () => { mode?: string };
    flush?: () => Promise<void>;
  };
  const current = session.getPlanModeState();
  const isCurrentlyEnabled = current?.enabled === true;
  if (enabled) {
    if (isCurrentlyEnabled) {
      return jsonResponse({ ok: true, data: { enabled: true, planFilePath: current?.planFilePath ?? "local://PLAN.md" } });
    }
    if (session.getGoalModeState?.()?.enabled || sm?.buildSessionContext?.()?.mode === "goal_paused") {
      throw new BridgeError("Exit goal mode first.");
    }
    if (session.getVibeModeState?.()?.enabled) {
      throw new BridgeError("Exit vibe mode first.");
    }
    const planFilePath = current?.planFilePath || session.getPlanReferencePath?.() || "local://PLAN.md";
    const enabledTools = session.getEnabledToolNames?.() ?? [];
    const mountedTools = session.getMountedToolCommandNames?.() ?? [];
    const registeredTools = session.getAllToolNames?.() ?? enabledTools;
    const planTools = enabledTools.filter((name) => name !== "write");
    if (session.hasBuiltInTool?.("write")) planTools.push("write");
    const previousState = current;
    session.setPlanModeState({ enabled: true, planFilePath, workflow: "parallel", reentry: Boolean(current) });
    if (typeof session.setActiveToolsByName === "function") {
      try {
        await session.setActiveToolsByName(planTools);
      } catch (error) {
        session.setPlanModeState(previousState);
        throw error;
      }
    }
    state.planSavedTools = { session, enabled: enabledTools, mounted: mountedTools, registered: registeredTools };
    if (session.isStreaming && typeof session.sendPlanModeContext === "function") {
      await session.sendPlanModeContext({ deliverAs: "steer" });
    }
    sm?.appendModeChange?.("plan", { planFilePath });
    await sm?.flush?.().catch(() => undefined);
    return jsonResponse({ ok: true, data: { enabled: true, planFilePath } });
  }
  if (!isCurrentlyEnabled) {
    return jsonResponse({ ok: true, data: { enabled: false } });
  }
  session.setPlanModeState(undefined);
  if (state.planSavedTools && state.planSavedTools.session === session) {
    const saved = state.planSavedTools;
    state.planSavedTools = undefined;
    if (typeof session.restoreNonMCPToolPresentation === "function") {
      await session.restoreNonMCPToolPresentation(saved.enabled, saved.mounted, saved.registered);
    } else if (typeof session.setActiveToolsByName === "function") {
      await session.setActiveToolsByName(saved.enabled);
    }
  }
  sm?.appendModeChange?.("none");
  await sm?.flush?.().catch(() => undefined);
  return jsonResponse({ ok: true, data: { enabled: false } });
}

export async function askSideQuestion(state: BridgeState, request: ControlRequest): Promise<ControlReply> {
  const session = ownerSession(state);
  const question = typeof request.params.question === "string" ? request.params.question : "";
  const recordId = typeof request.params.recordId === "string" ? request.params.recordId : undefined;
  const inject = request.params.inject === true;
  const controller = await getBtwController(state, session);
  const record = await controller.ask(question, recordId, inject);
  return jsonResponse({ ok: true, data: { record } });
}

export async function cancelSideQuestion(state: BridgeState, request: ControlRequest): Promise<ControlReply> {
  const session = ownerSession(state);
  const recordId = typeof request.params.recordId === "string" ? request.params.recordId : undefined;
  const controller = await getBtwController(state, session);
  return jsonResponse({ ok: true, data: { cancelled: controller.cancel(recordId) } });
}

export async function readSideQuestions(state: BridgeState): Promise<ControlReply> {
  const session = ownerSession(state);
  const controller = await getBtwController(state, session);
  return jsonResponse({ ok: true, data: { records: await controller.history() } });
}

export async function runGoal(state: BridgeState, request: ControlRequest): Promise<ControlReply> {
  const session = ownerSession(state);
  const op = typeof request.params.op === "string" ? request.params.op : "";
  if (op === "get" && !state.goalController) {
    const current = session.getGoalModeState?.();
    return jsonResponse({ ok: true, data: { goal: current?.goal ?? null, state: current ?? null } });
  }
  const { controller, entry } = await getGoalController(state, session);
  if (op === "create" || op === "resume") entry.startedByBridge = true;
  else if (op === "pause" || op === "drop") entry.startedByBridge = false;
  const data = await controller.handle(request.params);
  return jsonResponse({ ok: true, data });
}
