import type { JSX } from "react";

import { PERFORMANCE_MODES, setPerformanceMode, usePerformance, type PerformanceMode } from "../platform/performance";
import { DetentSlider, type DetentOption } from "./ui/DetentSlider";
import { RowGroup } from "./ui/Row";

const OPTIONS: readonly DetentOption<PerformanceMode>[] = PERFORMANCE_MODES;

export function PerformanceSettings(): JSX.Element {
  const state = usePerformance();
  return (
    <div className="flex flex-col gap-8" data-testid="performance-settings">
      <RowGroup>
        <div className="px-4 py-3">
          <DetentSlider
            label="Mode"
            ariaLabel="Performance"
            testId="performance-mode"
            options={OPTIONS}
            value={state.mode}
            onChange={setPerformanceMode}
            // What Auto settled on for this connection; it is the only choice that does not say.
            headerTrailing={state.mode === "auto" ? <span className="text-ui text-tertiary">Now {PERFORMANCE_MODES.find((mode) => mode.value === state.level)?.label}</span> : null}
          />
        </div>
      </RowGroup>
    </div>
  );
}
