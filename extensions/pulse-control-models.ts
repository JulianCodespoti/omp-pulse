// The model, its thinking level and its speed.
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { applyModelSpeed } from "./pulse-model-speed.ts";
import { refreshModels, refreshProviderModels } from "./pulse-models.ts";
import {
  type BridgeState,
  type ModelPickerLike,
  type OwnerSession,
  THINKING_LEVELS,
  type ThinkingEffort,
  type ThinkingSelector,
} from "./pulse-control-types.ts";
import {
  boundedString,
  BridgeError,
  type ControlReply,
  type ControlRequest,
  isRecord,
  jsonResponse,
} from "./pulse-control-request.ts";
import {
  actualStateOrUndefined,
  assertBoundSession,
  assertIdle,
  currentState,
  linkedOwnerSession,
  ownerSession,
} from "./pulse-control-session.ts";

type ApiThinkingLevel = Parameters<ExtensionAPI["setThinkingLevel"]>[0];

function modelMentionChoices(session: OwnerSession) {
  const lookup = session.resolveModelMention ?? session.findMentionableModel;
  if (!Array.isArray(session.scopedModels) || typeof session.modelRegistry?.getAvailable !== "function" ||
    typeof lookup !== "function") {
    throw new BridgeError("Model mention choices are unavailable in this omp version.", {
      status: 502, code: "model_mentions_unavailable",
    });
  }
  const models = session.scopedModels.length
    ? session.scopedModels.map(({ model }) => model) : session.modelRegistry.getAvailable();
  return models.flatMap((model) => {
    const selector = `${model.provider}/${model.id}`;
    const resolved = lookup.call(session, selector);
    if (!resolved) return [];
    // The current owner canonicalises the selector; older owners only confirmed the match.
    return [{
      selector: isRecord(resolved) && typeof resolved.selector === "string" ? resolved.selector : selector,
      name: isRecord(resolved) && typeof resolved.name === "string" ? resolved.name : model.name || model.id,
      provider: model.provider,
    }];
  });
}

function sameModel(left: unknown, right: unknown): boolean {
  if (!isRecord(left) || !isRecord(right)) return false;
  return left.provider === right.provider && left.id === right.id;
}

function modelLevels(model: unknown): Set<string> {
  if (!isRecord(model)) return new Set();
  if (model.reasoning === false) return new Set();
  const thinking = isRecord(model.thinking) ? model.thinking : undefined;
  const explicit = thinking?.efforts ?? thinking?.levels;
  if (Array.isArray(explicit)) {
    return new Set(
      explicit.filter(
        (level): level is string =>
          typeof level === "string" &&
          THINKING_LEVELS.includes(level as ThinkingEffort),
      ),
    );
  }

  const min =
    typeof thinking?.minLevel === "string" ? thinking.minLevel : undefined;
  const max =
    typeof thinking?.maxLevel === "string" ? thinking.maxLevel : undefined;
  const minIndex = min ? THINKING_LEVELS.indexOf(min as ThinkingEffort) : -1;
  const maxIndex = max ? THINKING_LEVELS.indexOf(max as ThinkingEffort) : -1;
  if (minIndex < 0 || maxIndex < minIndex) return new Set();
  return new Set(THINKING_LEVELS.slice(minIndex, maxIndex + 1));
}

function validateThinkingLevel(
  value: unknown,
  model: unknown,
  ownerLevels?: readonly ThinkingSelector[],
): ThinkingSelector {
  const level = boundedString(value, "level", 128);
  if (level === "auto") {
    if (ownerLevels ? !ownerLevels.includes("auto") : !isRecord(model) || model.reasoning !== true) {
      throw new BridgeError("automatic thinking is not supported by the selected model", { code: "unsupported_level" });
    }
    return "auto";
  }
  if (level === "off") return level;
  if (!(THINKING_LEVELS as readonly string[]).includes(level)) {
    throw new BridgeError("unsupported thinking level", {
      code: "unsupported_level",
    });
  }
  if (ownerLevels ? !ownerLevels.includes(level as ThinkingEffort) : !modelLevels(model).has(level)) {
    throw new BridgeError(
      "thinking level is not supported by the selected model",
      {
        code: "unsupported_level",
      },
    );
  }
  return level as ThinkingEffort;
}

function parseModelParams(params: Record<string, unknown>): {
  provider: string;
  modelId: string;
  thinkingLevel: unknown;
  role?: string;
  hasThinkingLevel: boolean;
} {
  const provider = boundedString(params.provider, "provider");
  const modelId = boundedString(params.modelId, "modelId");
  const hasThinkingLevel = Object.prototype.hasOwnProperty.call(
    params,
    "thinkingLevel",
  );
  const thinkingLevel = params.thinkingLevel;
  if (hasThinkingLevel && typeof thinkingLevel !== "string") {
    throw new BridgeError("thinkingLevel must be a string", {
      code: "invalid_request",
    });
  }
  const role = params.role === undefined ? undefined : boundedString(params.role, "role", 128);
  return { provider, modelId, ...(role !== undefined ? { role } : {}), thinkingLevel, hasThinkingLevel };
}

/** A phone can choose a model this process has not loaded: its cached list came from a newer omp. */
async function findModel(state: BridgeState, provider: string, modelId: string) {
  const registry = state.context?.modelRegistry;
  const known = registry?.find(provider, modelId);
  if (known) return known;
  await refreshProviderModels(registry, provider);
  return registry?.find(provider, modelId);
}

function applyThinkingLevel(state: BridgeState, level: ThinkingSelector): void {
  if (level !== "auto") {
    // The concrete selector was validated against the host model.
    state.api.setThinkingLevel(level as ApiThinkingLevel);
    return;
  }
  const session = ownerSession(state);
  if (!session.setThinkingLevel || !session.configuredThinkingLevel) {
    throw new Error("automatic thinking is unavailable in this owner");
  }
  session.setThinkingLevel(level);
}

async function getModelPicker(state: BridgeState, session: OwnerSession): Promise<{ picker: ModelPickerLike; defaultLimit: number }> {
  if (state.modelPicker && state.modelPicker.session === session) {
    return { picker: state.modelPicker.picker, defaultLimit: state.modelPicker.defaultLimit };
  }
  let mod: { RpcModelPicker: new (session: unknown) => ModelPickerLike; DEFAULT_MODEL_PICKER_LIMIT?: number };
  try {
    mod = await state.loaders.loadPicker();
  } catch {
    throw new BridgeError("The runtime that owns this conversation does not expose a model picker.", {
      status: 502, code: "unsupported_rpc",
    });
  }
  if (typeof mod?.RpcModelPicker !== "function") {
    throw new BridgeError("The runtime that owns this conversation does not expose a model picker.", {
      status: 502, code: "unsupported_rpc",
    });
  }
  const picker = new mod.RpcModelPicker(session);
  const defaultLimit = typeof mod.DEFAULT_MODEL_PICKER_LIMIT === "number" ? mod.DEFAULT_MODEL_PICKER_LIMIT : 50;
  state.modelPicker = { session, picker, defaultLimit };
  return { picker, defaultLimit };
}

export function readModelMentionChoices(state: BridgeState): ControlReply {
  const session = ownerSession(state);
  // Typing "@" must not wait on the network behind the settings queue: the
  // next mention sees whatever this finds.
  void refreshModels(session.modelRegistry);
  return jsonResponse({ ok: true, data: { choices: modelMentionChoices(session) } });
}

export async function queryModelPicker(state: BridgeState, request: ControlRequest): Promise<ControlReply> {
  const session = ownerSession(state);
  const { picker, defaultLimit } = await getModelPicker(state, session);
  const limit = typeof request.params.limit === "number" ? request.params.limit : defaultLimit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new BridgeError("The model picker limit must be between 1 and 200.");
  }
  const query = typeof request.params.query === "string" ? request.params.query : "";
  await refreshModels(session.modelRegistry);
  assertBoundSession(state, request.sessionPath);
  return jsonResponse({ ok: true, data: picker.query(query, limit) });
}

export function readThinkingLevels(state: BridgeState): ControlReply {
  const session = ownerSession(state);
  if (typeof session.getAvailableThinkingLevels !== "function") {
    throw new BridgeError("Thinking levels are unavailable in this omp version.", { code: "unsupported_owner_api" });
  }
  return jsonResponse({ ok: true, data: { levels: ["off", ...session.getAvailableThinkingLevels()] } });
}

export function setFastMode(state: BridgeState, request: ControlRequest): ControlReply {
  const session = ownerSession(state);
  const enabled = request.params.enabled;
  if (typeof enabled !== "boolean") throw new BridgeError("enabled must be true or false");
  if (typeof session.setFastMode !== "function") {
    throw new BridgeError("Fast mode is unavailable in this omp version.", { code: "unsupported_owner_api" });
  }
  const applied = session.setFastMode(enabled);
  if (enabled && !applied) {
    throw new BridgeError("Fast mode is unavailable for the current model.");
  }
  return jsonResponse({
    ok: true,
    data: {
      enabled: session.isFastModeEnabled?.() ?? enabled,
      active: session.isFastModeActive?.() ?? false,
    },
  });
}

export function setSlowMode(state: BridgeState, request: ControlRequest): ControlReply {
  const session = ownerSession(state);
  const enabled = request.params.enabled;
  if (typeof enabled !== "boolean") throw new BridgeError("enabled must be true or false");
  if (typeof session.setSlowMode !== "function") {
    throw new BridgeError("Slow mode is unavailable in this omp version.", { code: "unsupported_owner_api" });
  }
  const applied = session.setSlowMode(enabled);
  if (enabled && !applied) {
    throw new BridgeError("Slow mode is unavailable for the current model.");
  }
  return jsonResponse({
    ok: true,
    data: { enabled: session.isSlowModeEnabled?.() ?? enabled },
  });
}

export async function setModelSpeed(state: BridgeState, request: ControlRequest): Promise<ControlReply> {
  const api = await state.loadSpeed();
  const bound = assertBoundSession(state, request.sessionPath);
  assertIdle(state, bound);
  const session = ownerSession(state);
  try {
    return jsonResponse({ ok: true, data: { modelSpeed: applyModelSpeed(session, bound.model, api, request.params) } });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new BridgeError(error.message);
  }
}

export function setThinkingLevel(state: BridgeState, context: ExtensionContext, request: ControlRequest): ControlReply {
  const model = context.model;
  const level = validateThinkingLevel(request.params.level, model, linkedOwnerSession(state)?.getAvailableEffortSelectors?.());
  try {
    applyThinkingLevel(state, level);
  } catch {
    throw new BridgeError("failed to set thinking level", {
      status: 502,
      code: "thinking_level_failed",
      data: actualStateOrUndefined(state),
    });
  }
  const actual = currentState(state);
  const expected = level;
  if ((actual.configuredThinkingLevel ?? actual.thinkingLevel) !== expected) {
    throw new BridgeError("thinking level was not applied", {
      status: 502,
      code: "thinking_level_not_applied",
      data: actual,
    });
  }
  return jsonResponse({ ok: true, data: actual });
}

export async function setModel(state: BridgeState, context: ExtensionContext, request: ControlRequest): Promise<ControlReply> {
  const { provider, modelId, thinkingLevel, hasThinkingLevel, role } =
    parseModelParams(request.params);
  const model = await findModel(state, provider, modelId);
  assertBoundSession(state, request.sessionPath);
  if (!isRecord(model) || model.provider !== provider || model.id !== modelId) {
    throw new BridgeError("omp on your computer does not have this model. Check that it is signed in to this provider there.", {
      status: 404,
      code: "model_not_found",
    });
  }
  const session = linkedOwnerSession(state);
  const currentLevels = sameModel(context.model, model) ? session?.getAvailableEffortSelectors?.() : undefined;
  const level = hasThinkingLevel ? validateThinkingLevel(thinkingLevel, model, currentLevels) : undefined;

  try {
    if (role !== undefined && role !== "default") {
      if (typeof session?.setModel !== "function") {
        throw new BridgeError("The desktop omp does not support selecting a model by role.", { code: "unsupported_owner_api" });
      }
      await session.setModel(model, role);
    } else if (await state.api.setModel(model) === false) {
      throw new BridgeError("requested model has no available credentials", {
        status: 502,
        code: "model_unavailable",
        data: actualStateOrUndefined(state),
      });
    }
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError("failed to set model", {
      status: 502,
      code: "model_change_failed",
      data: actualStateOrUndefined(state),
    });
  }

  let actual = currentState(state);
  if (!sameModel(context.model, model)) {
    throw new BridgeError("model change was not applied", {
      status: 502,
      code: "model_not_applied",
      data: actual,
    });
  }

  if (level !== undefined) {
    try {
      validateThinkingLevel(level, context.model, actual.thinkingLevels);
      applyThinkingLevel(state, level);
    } catch {
      actual = actualStateOrUndefined(state) ?? actual;
      throw new BridgeError("model changed but thinking level failed", {
        status: 502,
        code: "partial_apply",
        data: actual,
      });
    }
    actual = currentState(state);
    const expected = level;
    if ((actual.configuredThinkingLevel ?? actual.thinkingLevel) !== expected) {
      throw new BridgeError(
        "model changed but thinking level was not applied",
        {
          status: 502,
          code: "partial_apply",
          data: actual,
        },
      );
    }
  }

  return jsonResponse({ ok: true, data: actual });
}
