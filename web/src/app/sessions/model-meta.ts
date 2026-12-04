import type { ModelInfo } from "../../runtime/api-types";
import { compareByRelease } from "./model-order";

export type ModelSort = "default" | "smartest" | "fastest" | "cheapest" | "context";

export const MODEL_SORT_LABELS: Record<ModelSort, string> = {
  default: "Recent",
  smartest: "Smartest",
  fastest: "Fastest",
  cheapest: "Cheapest",
  context: "Context",
};

function fmtUsd(value: number): string {
  if (value === 0) return "$0";
  if (value >= 10) return `$${Number(value.toFixed(1))}`;
  if (value >= 1) return `$${Number(value.toFixed(2))}`;
  return `$${Number(value.toFixed(3))}`;
}

/**
 * Compact Tern-style pricing string: "$8/$40" (input/output per million tokens),
 * "0.33×" for subscription multipliers without token pricing, or "Free".
 */
export function formatModelPrice(model: ModelInfo): string {
  const input = model.cost?.input;
  const output = model.cost?.output;
  const hasInput = typeof input === "number" && Number.isFinite(input) && input >= 0;
  const hasOutput = typeof output === "number" && Number.isFinite(output) && output >= 0;
  if (hasInput || hasOutput) {
    const i = hasInput ? input : 0;
    const o = hasOutput ? output : 0;
    if (i === 0 && o === 0) {
      if (typeof model.premiumMultiplier === "number" && Number.isFinite(model.premiumMultiplier)) {
        return model.premiumMultiplier === 0 ? "Free" : `${Number(model.premiumMultiplier.toFixed(2))}×`;
      }
      return "Free";
    }
    if (hasInput && hasOutput) return `${fmtUsd(i)}/${fmtUsd(o)}`;
    return fmtUsd(hasInput ? i : o);
  }
  if (typeof model.premiumMultiplier === "number" && Number.isFinite(model.premiumMultiplier)) {
    return model.premiumMultiplier === 0 ? "Free" : `${Number(model.premiumMultiplier.toFixed(2))}×`;
  }
  return "";
}

/** Compact throughput badge ("110 t/s") when omp reports measured tok/s. */
export function formatModelSpeed(model: ModelInfo): string {
  if (typeof model.tps !== "number" || !Number.isFinite(model.tps) || model.tps <= 0) return "";
  return `${Math.round(model.tps)} t/s`;
}

/** Compact intelligence index ("Int 65") when omp reports a benchmark score. */
export function formatModelIntelligence(model: ModelInfo): string {
  if (typeof model.int !== "number" || !Number.isFinite(model.int) || model.int <= 0) return "";
  return `Int ${Math.round(model.int)}`;
}

/** Compact max output window ("128K out") when reported. */
export function formatMaxOutput(tokens: number | undefined): string {
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return "";
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M out`;
  return `${Math.max(1, Math.round(tokens / 1000))}K out`;
}

export function modelSupportsVision(model: ModelInfo): boolean {
  return Array.isArray(model.input) && model.input.includes("image");
}

export function modelSupportsReasoning(model: ModelInfo): boolean {
  return model.reasoning === true || (model.thinking?.efforts?.length ?? 0) > 0;
}

export function modelSupportsFast(model: ModelInfo): boolean {
  return Array.isArray(model.serviceTiers) && model.serviceTiers.length > 0;
}

/** Effective blended price for Cheapest sorting (3:1 input:output heuristic, or multiplier). */
function sortablePrice(model: ModelInfo): number | null {
  const input = model.cost?.input;
  const output = model.cost?.output;
  const hasInput = typeof input === "number" && Number.isFinite(input) && input >= 0;
  const hasOutput = typeof output === "number" && Number.isFinite(output) && output >= 0;
  if (hasInput || hasOutput) {
    const blended = ((hasInput ? input : 0) * 3 + (hasOutput ? output : 0)) / 4;
    if (blended === 0 && typeof model.premiumMultiplier === "number" && Number.isFinite(model.premiumMultiplier) && model.premiumMultiplier > 0) {
      return model.premiumMultiplier;
    }
    return blended;
  }
  if (typeof model.premiumMultiplier === "number" && Number.isFinite(model.premiumMultiplier) && model.premiumMultiplier >= 0) {
    return model.premiumMultiplier;
  }
  return null;
}

export function compareModels(a: ModelInfo, b: ModelInfo, sort: ModelSort): number {
  if (sort === "default") return compareByRelease(a, b);
  if (sort === "smartest") {
    const ia = typeof a.int === "number" && Number.isFinite(a.int) && a.int > 0 ? a.int : -1;
    const ib = typeof b.int === "number" && Number.isFinite(b.int) && b.int > 0 ? b.int : -1;
    if (ia !== ib) return ib - ia;
    return compareByRelease(a, b);
  }
  if (sort === "fastest") {
    const ta = typeof a.tps === "number" && Number.isFinite(a.tps) && a.tps > 0 ? a.tps : -1;
    const tb = typeof b.tps === "number" && Number.isFinite(b.tps) && b.tps > 0 ? b.tps : -1;
    if (ta !== tb) return tb - ta;
    return compareByRelease(a, b);
  }
  if (sort === "cheapest") {
    const pa = sortablePrice(a);
    const pb = sortablePrice(b);
    if (pa !== null && pb !== null && pa !== pb) return pa - pb;
    if (pa !== null || pb !== null) return pa !== null ? -1 : 1;
    return compareByRelease(a, b);
  }
  if (sort === "context") {
    const ca = a.contextWindow && Number.isFinite(a.contextWindow) ? a.contextWindow : -1;
    const cb = b.contextWindow && Number.isFinite(b.contextWindow) ? b.contextWindow : -1;
    if (ca !== cb) return cb - ca;
    return compareByRelease(a, b);
  }
  return compareByRelease(a, b);
}

/** True when any model in the list carries a metric worth sorting by. */
export function availableModelSorts(models: readonly ModelInfo[]): ModelSort[] {
  const sorts: ModelSort[] = ["default"];
  if (models.some((m) => typeof m.int === "number" && m.int > 0)) sorts.push("smartest");
  if (models.some((m) => typeof m.tps === "number" && m.tps > 0)) sorts.push("fastest");
  if (models.some((m) => sortablePrice(m) !== null)) sorts.push("cheapest");
  if (models.some((m) => typeof m.contextWindow === "number" && m.contextWindow > 0)) sorts.push("context");
  return sorts;
}

export type HighlightSegment = { text: string; hit: boolean };

/** Split `text` into matched/unmatched spans for Tern-style search highlights. */
export function highlightMatch(text: string, query: string): HighlightSegment[] {
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0 && !t.startsWith("@"));
  if (!text || terms.length === 0) return [{ text, hit: false }];
  const lower = text.toLowerCase();
  const marks = new Uint8Array(text.length);
  for (const term of terms) {
    let from = 0;
    while (from < lower.length) {
      const idx = lower.indexOf(term, from);
      if (idx < 0) break;
      for (let i = idx; i < idx + term.length; i++) marks[i] = 1;
      from = idx + term.length;
    }
  }
  const segments: HighlightSegment[] = [];
  let start = 0;
  let current = marks[0] === 1;
  for (let i = 1; i < text.length; i++) {
    const next = marks[i] === 1;
    if (next !== current) {
      segments.push({ text: text.slice(start, i), hit: current });
      start = i;
      current = next;
    }
  }
  segments.push({ text: text.slice(start), hit: current });
  return segments;
}
