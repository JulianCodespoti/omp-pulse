import { shortModel } from "../session-format";
import type { ModelInfo } from "../../runtime/api-types";
import type { SessionModel } from "../../runtime/omp-store";

/** omp's effort ladder, weakest to strongest (packages/catalog/src/effort.ts). */
const LADDER = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Catalogue fallback for omp 18.22+: reasoning models offer Auto even before effort discovery. */
export function thinkingChoices(model: ModelInfo | undefined): string[] {
  if (!model || model.reasoning === false) return [];
  const efforts = model.thinking?.efforts?.filter((effort) => typeof effort === "string") ?? [];
  const auto = model.reasoning === true;
  return efforts.length > 0 || auto ? ["off", ...(auto ? ["auto"] : []), ...efforts] : [];
}

const bare = (id: string): string => id.split("/").at(-1)!.toLowerCase().replace(/[-_]?20\d{6}$/, "").replace(/[-_](latest|preview|stable)$/, "").replace(/[^a-z0-9]/g, "");

/** The catalogue entry for the session's model (provider wins when known), so the composer can offer its thinking levels. */
export function findSessionModel(models: ModelInfo[], model: string | undefined, provider?: string): ModelInfo | undefined {
  if (!model) return undefined;
  const want = bare(model);
  const hits = models.filter((m) => (!provider || m.provider === provider) && (bare(m.id) === want || (!!m.name && bare(m.name) === want)));
  return hits.find((m) => m.id.toLowerCase() === model.slice(model.lastIndexOf("/") + 1).toLowerCase()) ?? hits[0];
}

/**
 * The level a NEW session is asked to start with when its model is picked: a
 * request (`set_model` carries it and the daemon verifies it), never a claim
 * about an open session, whose level is whatever omp reports after a switch
 * (see `provenModelSwitch`). Keep the selector as in omp 19; use the model's
 * default only when none was chosen. Clamp an unsupported concrete effort to
 * the strongest supported one no higher than it, or to the weakest when all
 * are higher.
 */
export function levelAfterModelSwitch(model: ModelInfo, current: string | undefined): string {
  // Native model changes retain the selector, even if the new model cannot
  // expose a reasoning control. A provisional/turn effort must not pin Auto.
  if (current === "auto") return "auto";
  const levels = thinkingChoices(model);
  if (current && levels.includes(current)) return current;
  if (!current || current === "inherit") {
    const fallback = model.thinking?.defaultLevel;
    return fallback && levels.includes(fallback) ? fallback : "";
  }
  const requested = LADDER.findIndex((effort) => effort === current);
  if (requested < 0) return "";
  const weakest = LADDER.find((effort) => levels.includes(effort));
  if (!weakest) return levels.includes("off") ? "off" : "";
  return LADDER.findLast((effort, index) => index <= requested && levels.includes(effort)) ?? weakest;
}

/**
 * What an acknowledged model switch certainly changed: the model. omp's
 * model-only switch can clear or clamp the effort rather than follow
 * `levelAfterModelSwitch`, so no level is claimed (`""`, which the chip and
 * picker draw as no level) until the owner reports one. Auto is the exception:
 * omp keeps the selector across a switch. `contextWindow` is the catalogue's,
 * superseded by the owner's own when it reports one.
 */
export function provenModelSwitch(model: ModelInfo, current: string | undefined): Partial<SessionModel> {
  return {
    model: model.id,
    provider: model.provider,
    ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
    thinkingLevel: current === "auto" ? "auto" : "",
  };
}

/**
 * What an acknowledged thinking-level request establishes: the request itself,
 * pending the owner's report (omp may clamp it). A concrete level is also the
 * effective one; Auto resolves per turn, so no effective level is claimed.
 */
export function provenThinkingLevel(level: string): Partial<SessionModel> {
  return level === "auto" ? { thinkingLevel: level } : { thinkingLevel: level, effectiveThinkingLevel: level };
}

/** Segment text: short enough for six segments on a phone. */
export function thinkingButtonLabel(level: string): string {
  switch (level) {
    case "off": return "Off";
    case "auto": return "Auto";
    case "minimal": return "Minimal";
    case "low": return "Low";
    case "medium": return "Medium";
    case "high": return "High";
    case "xhigh": return "X-High";
    case "max": return "Max";
    default: return level;
  }
}

/**
 * The model·thinking chip text ("Opus 4.5 · High"), shared by the composer
 * chip and the new-session screen. Lives here, not in ModelPicker, so the
 * chip does not pull the lazily loaded picker into the main bundle. An empty
 * or inherited level shows the model alone.
 */
export function modelChipLabel(model?: string | null, thinkingLevel?: string | null): string {
  const name = shortModel(model);
  const level = thinkingLevel && thinkingLevel !== "inherit" ? thinkingButtonLabel(thinkingLevel) : "";
  return name && level ? `${name} · ${level}` : name || level;
}
