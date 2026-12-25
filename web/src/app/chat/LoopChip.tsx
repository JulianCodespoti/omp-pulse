"use client";

import type { JSX } from "react";
import { RepeatIcon } from "lucide-react";

import { useStoreValue } from "@/app/store-hooks";
import { LOOP_STATE_LABEL, loopLimitLabel } from "@/runtime/loop-state";
import type { OmpStoreApi } from "@/runtime/omp-store";

/** A quiet row under the header while a loop is on, so repeated turns are never a surprise. Tap opens its controls. */
export function LoopChip({ store, onOpen }: { store: OmpStoreApi; onOpen: () => void }): JSX.Element | null {
  const loop = useStoreValue(store, (state) => state.loop);
  if (!loop) return null;
  const detail = [LOOP_STATE_LABEL[loop.state], loopLimitLabel(loop)].filter(Boolean).join(" · ");
  return (
    <button
      type="button"
      onClick={onOpen}
      data-testid="loop-chip"
      aria-label={`Loop: ${detail}. Open loop controls`}
      className="pressable flex min-h-11 min-w-0 shrink items-center gap-2 rounded-lg px-2 text-meta text-muted-foreground hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      <RepeatIcon aria-hidden className="size-4 shrink-0" strokeWidth={1.75} />
      <span className="shrink-0">Loop</span>
      <span className="min-w-0 truncate tabular-nums text-tertiary">{detail}</span>
    </button>
  );
}
