"use client";

import { ChevronDownIcon } from "lucide-react";
import type { JSX } from "react";

import { cn } from "@/lib/utils";
import { haptic } from "../../platform/haptic";
import type { OmpStoreApi } from "../../runtime/omp-store";
import { shortModel } from "../session-format";
import { modelChipLabel, thinkingButtonLabel } from "../sessions/thinking-levels";
import { useStoreValue } from "../store-hooks";
import { contextFill } from "../ui/ContextMeter";
import { ContextRing } from "../ui/ContextRing";
import { EffortGaugeIcon, effortRatio } from "./EffortGaugeSlider";

// 36px chip; the pseudo-element stretches the hit area to 44px.
// Meta size (13px) keeps full model + effort ("Opus 4.1 · Medium") legible on 390px phones.
const CHIP = "press-bounce relative inline-flex h-9 min-w-9 shrink-0 items-center gap-1 rounded-full px-1.5 text-meta font-medium outline-none transition-transform duration-[var(--dur-fast)] active:scale-[0.96] after:absolute after:-inset-y-1 after:inset-x-0 focus-visible:ring-2 focus-visible:ring-ring";
const DEFAULT_EFFORT_LADDER = ["off", "auto", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * The model chip ("Opus 4.1 · High"). Tapping it opens the unified ModelPicker
 * sheet directly — one route for switching models, filtering providers, inspecting
 * model specs, and adjusting thinking effort.
 */
export function ModelChip({
  store,
  sessionPath,
  fallbackModel,
  onOpenModelPicker,
  readOnly,
}: {
  store: OmpStoreApi | undefined;
  sessionPath: string | null;
  /** The listing row's model, for a cold open before the session state arrives. */
  fallbackModel?: string | null;
  onOpenModelPicker?: () => void;
  /** Retained for caller compatibility; ModelPicker invokes its own onChanged hook. */
  onModelChanged?: () => void;
  /**
   * Shows a model that cannot be changed from here (a delegated agent's own):
   * the same chip, disabled, so what it runs on is still readable.
   */
  readOnly?: { model: string | null; level: string | null };
}): JSX.Element | null {
  if (readOnly) return <ReadOnlyModelChip model={readOnly.model} level={readOnly.level} />;
  if (!store) return null;
  return (
    <LiveModelChip
      store={store}
      sessionPath={sessionPath}
      fallbackModel={fallbackModel}
      onOpenModelPicker={onOpenModelPicker}
    />
  );
}

function ReadOnlyModelChip({ model, level }: { model: string | null; level: string | null }): JSX.Element | null {
  if (!model && !level) return null;
  const name = model ? shortModel(model) : "";
  const effort = level ? thinkingButtonLabel(level) : "";
  return (
    <span
      data-testid="composer-model"
      data-level={level || undefined}
      aria-disabled="true"
      aria-label={`Model: ${modelChipLabel(model ?? "", level ?? "")}. Set by the agent`}
      className={cn(CHIP, "min-w-0 shrink cursor-default text-muted-foreground active:scale-100")}
    >
      <span className="min-w-0 truncate">{name || effort}</span>
      {name && effort ? <span data-testid="composer-model-effort" className="shrink-0">{`· ${effort}`}</span> : null}
    </span>
  );
}

function LiveModelChip({
  store,
  sessionPath,
  fallbackModel,
  onOpenModelPicker,
}: {
  store: OmpStoreApi;
  sessionPath: string | null;
  fallbackModel?: string | null;
  onOpenModelPicker?: () => void;
}): JSX.Element | null {
  const held = useStoreValue(store, (s) => s.sessionModel);
  const model = held?.model ?? fallbackModel ?? undefined;

  if (!model || !onOpenModelPicker) return null;
  const level = held?.thinkingLevel && held.thinkingLevel !== "inherit" ? held.thinkingLevel : held?.effectiveThinkingLevel ?? "";
  const name = shortModel(model);
  const effort = level ? thinkingButtonLabel(level) : "";
  const label = modelChipLabel(model, level);

  return (
    <button
      type="button"
      data-testid="composer-model"
      data-level={level || undefined}
      disabled={!sessionPath}
      aria-label={`Model: ${label}. Change model`}
      onClick={() => {
        haptic("selection");
        onOpenModelPicker();
      }}
      className={cn(CHIP, "min-w-0 shrink text-foreground disabled:opacity-50")}
    >
      <span className="min-w-0 truncate">{name || effort}</span>
      {name && effort ? (
        <span data-testid="composer-model-effort" className="inline-flex shrink-0 items-center gap-1 text-muted-foreground">
          <span aria-hidden>·</span>
          <EffortGaugeIcon ratio={effortRatio(DEFAULT_EFFORT_LADDER, level)} size={13} />
          {effort}
        </span>
      ) : null}
      <ChevronDownIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
    </button>
  );
}

/** The context ring: how full the window is. Tap for Usage, which holds the numbers behind it. A `readOnly` ring shows the figure without the tap. */
export function ContextChip({ percent, onOpen, readOnly = false }: { percent: number | null | undefined; onOpen?: () => void; readOnly?: boolean }): JSX.Element | null {
  if (percent == null || (!onOpen && !readOnly)) return null;
  const rounded = Math.round(percent);
  if (readOnly) {
    return (
      <span
        data-testid="composer-context"
        aria-label={`Context ${rounded}% full`}
        className={cn(CHIP, "shrink-0 cursor-default text-meta after:-inset-x-1 active:scale-100", contextFill(rounded).tone)}
      >
        <ContextRing percent={rounded} compact />
        <span className="tabular-nums @max-[25.5rem]:hidden">{rounded}%</span>
      </span>
    );
  }
  return (
    <button
      type="button"
      data-testid="composer-context"
      aria-label={`Context ${rounded}% full. Open usage`}
      onClick={() => {
        haptic("selection");
        onOpen?.();
      }}
      // A ring and a short figure can be under 44px wide; the hit area grows sideways too.
      className={cn(CHIP, "shrink-0 text-meta after:-inset-x-1", contextFill(rounded).tone)}
    >
      <ContextRing percent={rounded} compact />
      <span className="tabular-nums @max-[25.5rem]:hidden">{rounded}%</span>
    </button>
  );
}
