import { GaugeIcon, LeafIcon, SlidersHorizontalIcon, SparklesIcon, ZapIcon } from "lucide-react";
import type { JSX, ReactNode } from "react";

import { PERFORMANCE_MODES, setPerformanceMode, usePerformance, type PerformanceMode } from "../platform/performance";
import { RowLabel } from "./settings/RowLabel";
import { Chip } from "./ui/Chip";
import { DetentSlider, type DetentOption } from "./ui/DetentSlider";
import { RowGroup } from "./ui/Row";

const MODE_ICON: Record<PerformanceMode, ReactNode> = {
  auto: <SparklesIcon aria-hidden />,
  saver: <LeafIcon aria-hidden />,
  balanced: <GaugeIcon aria-hidden />,
  max: <ZapIcon aria-hidden />,
};

const OPTIONS: readonly DetentOption<PerformanceMode>[] = PERFORMANCE_MODES.map((choice) => ({
  value: choice.value,
  label: choice.label,
  icon: MODE_ICON[choice.value],
}));

export function PerformanceSettings(): JSX.Element {
  const state = usePerformance();
  return (
    <div className="flex flex-col gap-6" data-testid="performance-settings">
      <RowGroup>
        <div className="px-4 py-3">
          <DetentSlider
            label={<RowLabel icon={<SlidersHorizontalIcon />}>Mode</RowLabel>}
            ariaLabel="Performance"
            testId="performance-mode"
            options={OPTIONS}
            value={state.mode}
            onChange={setPerformanceMode}
            // What Auto settled on for this connection; it is the only choice that does not say.
            headerTrailing={state.mode === "auto" ? <Chip>{`Now ${PERFORMANCE_MODES.find((mode) => mode.value === state.level)?.label}`}</Chip> : null}
          />
        </div>
      </RowGroup>
    </div>
  );
}
