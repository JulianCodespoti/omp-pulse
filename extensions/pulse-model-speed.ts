import type { Model, ServiceTier, ServiceTierByFamily, ServiceTierFamily } from "@oh-my-pi/pi-ai";
import type * as OmpTierTypes from "@oh-my-pi/pi-ai";

type NativeSpeed = "std" | "fast" | "slow" | "ultrafast";
const EXTRA_TIERS = ["default", "scale"] as const;
export type ModelSpeed = NativeSpeed | (typeof EXTRA_TIERS)[number];

export type ModelSpeedState = {
  provider: string;
  modelId: string;
  choices: ModelSpeed[];
  configured: ModelSpeed | null;
  active: ModelSpeed | null;
  /** Claude subscription slow mode is global, not a model service tier. */
  globalSlow?: boolean;
};

export type ModelSpeedOwner = {
  readonly serviceTierByFamily?: ServiceTierByFamily;
  isFastModeActive?: () => boolean;
  getSlowModeScope?: () => "session" | "global" | undefined;
  isSlowModeEnabled?: () => boolean;
  setFastMode?: (enabled: boolean) => boolean;
  setUltrafastMode?: (enabled: boolean) => boolean;
  setSlowMode?: (enabled: boolean) => boolean;
  setServiceTierFamily?: (family: ServiceTierFamily, tier: ServiceTier | undefined) => void;
  setModelSpeed?: (speed: NativeSpeed) => boolean;
};

type TierTypes = Pick<typeof OmpTierTypes,
  "serviceTierFamily" | "shouldSendServiceTier" | "realizesPriorityServiceTier">;
type TierConfig = {
  isServiceTierForFamily: (family: string, tier: unknown) => boolean;
  supportedModelSpeeds?: (model: Model) => readonly NativeSpeed[];
  realizesServiceTierSetting?: (tier: ServiceTier, model: Model) => boolean;
};

type ModelSpeedApi = TierTypes & TierConfig;
let modules: Promise<ModelSpeedApi | undefined> | undefined;

// Both pins export the tier classifier. Only newer omp exposes the speed-suffix
// helpers; it still does not accept a speed on native RPC set_model.
export function loadModelSpeedApi(): Promise<ModelSpeedApi | undefined> {
  return modules ??= Promise.all([
    import("@oh-my-pi/pi-ai"),
    import("@oh-my-pi/pi-coding-agent/config/service-tier"),
  ]).then(([types, config]) => {
    const { serviceTierFamily, shouldSendServiceTier, realizesPriorityServiceTier } = types;
    const { isServiceTierForFamily, supportedModelSpeeds, realizesServiceTierSetting } = config as TierConfig;
    return typeof serviceTierFamily === "function" && typeof shouldSendServiceTier === "function" &&
      typeof realizesPriorityServiceTier === "function" && typeof isServiceTierForFamily === "function"
      ? { serviceTierFamily, shouldSendServiceTier, realizesPriorityServiceTier, isServiceTierForFamily, supportedModelSpeeds, realizesServiceTierSetting }
      : undefined;
  }, () => undefined);
}

const SPEED_BY_TIER: Record<ServiceTier, ModelSpeed> = {
  priority: "fast", ultrafast: "ultrafast", flex: "slow", default: "default", scale: "scale", auto: "std",
};

/** The same model-local capabilities back the live writer and the project catalogue. */
export function modelTierCapabilities(owner: ModelSpeedOwner, model: Model, api: ModelSpeedApi | undefined) {
  if (!api || !owner.serviceTierByFamily) return undefined;
  const family = api.serviceTierFamily(model);
  if (!family) return undefined;
  const choices: ModelSpeed[] = [];
  const native = owner.setModelSpeed && api.supportedModelSpeeds?.(model);
  if (native ? native.includes("std") : owner.setServiceTierFamily) choices.push("std");
  if (typeof owner.isFastModeActive === "function" &&
    (native ? native.includes("fast") : owner.setFastMode && api.realizesPriorityServiceTier("priority", model))) choices.push("fast");
  // The old /slow setter inspects the current model and can write a global
  // Claude preference. The tier writer instead applies only this model's Flex.
  if (native ? native.includes("slow") : owner.setServiceTierFamily &&
    api.isServiceTierForFamily(family, "flex") && api.shouldSendServiceTier("flex", model)) choices.push("slow");
  if (typeof owner.isFastModeActive === "function" &&
    (native ? native.includes("ultrafast") : family === "openai" && owner.setUltrafastMode &&
      api.shouldSendServiceTier("ultrafast", model))) choices.push("ultrafast");
  for (const extra of EXTRA_TIERS) {
    if (owner.setServiceTierFamily && model.serviceTiers?.includes(extra) && api.realizesServiceTierSetting?.(extra, model)) {
      choices.push(extra);
    }
  }
  return { family, choices };
}

export function modelSpeedState(owner: ModelSpeedOwner | undefined, model: Model | undefined, api: ModelSpeedApi | undefined): ModelSpeedState | undefined {
  if (!owner || !model) return;
  const globalSlow = owner.getSlowModeScope?.() === "global" && typeof owner.setSlowMode === "function"
    ? owner.isSlowModeEnabled?.() : undefined;
  const capabilities = modelTierCapabilities(owner, model, api);
  const choices = capabilities?.choices ?? [];
  const tier = capabilities && owner.serviceTierByFamily?.[capabilities.family];
  const configured = capabilities ? tier === undefined ? "std" : SPEED_BY_TIER[tier] ?? null : null;
  if (!choices.length && globalSlow === undefined) return;
  const active = configured && choices.includes(configured) &&
    (configured !== "fast" && configured !== "ultrafast" || owner.isFastModeActive?.() === true) ? configured : null;
  return { provider: model.provider, modelId: model.id, choices, configured, active, globalSlow };
}

/** Validate again at the writer: the model may have changed after the picker read. */
export function applyModelSpeed(owner: ModelSpeedOwner, model: Model | undefined, api: ModelSpeedApi | undefined, params: Record<string, unknown>): ModelSpeedState {
  if (!model || model.provider !== params.provider || model.id !== params.modelId) {
    throw new Error("The session’s model changed. Reopen the model picker to choose its speed.");
  }
  const before = modelSpeedState(owner, model, api);
  const speed = before?.choices.find((choice) => choice === params.speed);
  const globalSlow = params.globalSlow;
  let confirmed: (state: ModelSpeedState) => boolean;
  let applied = true;
  if (typeof globalSlow === "boolean" && params.speed === undefined && before?.globalSlow !== undefined) {
    applied = owner.setSlowMode?.(globalSlow) === true;
    confirmed = (state) => state.globalSlow === globalSlow;
  } else if (speed && globalSlow === undefined && api) {
    const family = api.serviceTierFamily(model);
    if (!family) throw new Error("That speed option is unavailable for the current model.");
    if (speed === "default" || speed === "scale") owner.setServiceTierFamily?.(family, speed);
    else if (owner.setModelSpeed && api.supportedModelSpeeds) applied = owner.setModelSpeed(speed);
    else if (speed === "fast") applied = owner.setFastMode?.(true) === true;
    else if (speed === "slow") owner.setServiceTierFamily?.(family, "flex");
    else if (speed === "ultrafast") applied = owner.setUltrafastMode?.(true) === true;
    else owner.setServiceTierFamily?.(family, undefined);
    confirmed = (state) => state.configured === speed;
  } else {
    throw new Error("That speed option is unavailable for the current model.");
  }
  const after = modelSpeedState(owner, model, api);
  if (!applied || !after || !confirmed(after)) {
    throw new Error("The agent did not apply that speed option.");
  }
  return after;
}
