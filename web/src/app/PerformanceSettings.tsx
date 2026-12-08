import { GaugeIcon, LeafIcon, SparklesIcon, ZapIcon } from "lucide-react";
import type { JSX, ReactNode } from "react";

import {
  PERFORMANCE_MODES,
  setPerformanceMode,
  usePerformance,
  type PerformanceLevel,
  type PerformanceMode,
} from "../platform/performance";
import { DetentSlider, type DetentOption } from "./ui/DetentSlider";
import { RowGroup } from "./ui/Row";

const MODE_ICON: Record<PerformanceMode, ReactNode> = {
  auto: <SparklesIcon aria-hidden />,
  saver: <LeafIcon aria-hidden />,
  balanced: <GaugeIcon aria-hidden />,
  max: <ZapIcon aria-hidden />,
};

const LEVEL_LABEL: Record<PerformanceLevel, string> = {
  saver: "Saver",
  balanced: "Balanced",
  max: "Max",
};

const OPTIONS: readonly DetentOption<PerformanceMode>[] = PERFORMANCE_MODES.map((choice) => ({
  value: choice.value,
  label: choice.label,
  icon: MODE_ICON[choice.value],
}));

/**
 * Settings → Performance. One tactile liquid-capsule slider with zero raw
 * telemetry or verbose copy.
 */
export function PerformanceSettings(): JSX.Element {
  const state = usePerformance();

  return (
    <div className="flex flex-col gap-6" data-testid="performance-settings">
      <RowGroup inset>
        <div className="px-4 py-4">
          <DetentSlider
            label="Mode"
            ariaLabel="Performance"
            testId="performance-mode"
            options={OPTIONS}
            value={state.mode}
            onChange={setPerformanceMode}
            headerTrailing={
              state.mode === "auto" ? (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-surface-2 px-2.5 py-0.5 text-meta text-muted-foreground">
                  <span aria-hidden className="size-1.5 rounded-full bg-dot-success" />
                  {LEVEL_LABEL[state.level]}
                </span>
              ) : null
            }
          />
        </div>
      </RowGroup>
    </div>
  );
}
