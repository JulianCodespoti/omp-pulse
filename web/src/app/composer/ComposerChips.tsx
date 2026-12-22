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

// The agent editor keeps its own read-only model and context.
const CHIP = "press-bounce relative inline-flex h-9 min-w-9 shrink-0 items-center gap-1 rounded-full px-1.5 text-meta font-medium outline-none transition-transform duration-[var(--dur-fast)] active:scale-[0.96] after:absolute after:-inset-y-1 after:inset-x-0 focus-visible:ring-2 focus-visible:ring-ring";

export function ModelChip({
  store,
  sessionPath,
  fallbackModel,
  onOpenModelPicker,
  readOnly,
}: {
  store?: OmpStoreApi;
  sessionPath: string | null;
  /** The listing row's model, for a cold open before the session state arrives. */
  fallbackModel?: string | null;
  onOpenModelPicker?: () => void;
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
  return <HeaderModelButton model={model} level={level} disabled={!sessionPath} onOpen={onOpenModelPicker} />;
}

/** Shared by a new draft and an open chat so the model stays put after Send. */
export function HeaderModelButton({ model, level, disabled, onOpen, draft = false }: {
  model: string;
  level?: string;
  disabled?: boolean;
  onOpen: () => void;
  draft?: boolean;
}): JSX.Element {
  const name = shortModel(model);
  const effort = level && level !== "inherit" ? thinkingButtonLabel(level) : "";
  const testId = draft ? "new-session-model" : "composer-model";
  return (
    <button
      type="button"
      data-testid={testId}
      data-level={level || undefined}
      disabled={disabled}
      aria-label={`Model: ${modelChipLabel(model, level ?? "")}. Change model`}
      onClick={() => {
        haptic("selection");
        onOpen();
      }}
      className="pointer-events-auto flex min-h-11 min-w-0 max-w-full flex-col items-center justify-center rounded-xl px-1 text-foreground transition-transform active:scale-95 disabled:opacity-50 motion-reduce:transition-none"
    >
      <span className="flex min-w-0 max-w-full items-center gap-1 text-body font-semibold leading-tight">
        <span className="truncate">{name}</span>
        <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      </span>
      {effort ? (
        <span data-testid={`${testId}-effort`} className="mt-0.5 max-w-full shrink-0 truncate text-meta font-medium leading-tight text-muted-foreground">
          <span aria-hidden className="sr-only"> · </span>{effort}
        </span>
      ) : null}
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
      className={cn("flex min-h-[44px] min-w-[44px] shrink-0 flex-col items-center justify-center rounded-full text-[0.75rem] font-medium leading-tight tabular-nums transition-transform active:scale-95 motion-reduce:transition-none", contextFill(rounded).tone)}
    >
      <ContextRing percent={rounded} compact className="size-[20px]" />
      <span>{rounded}%</span>
    </button>
  );
}
