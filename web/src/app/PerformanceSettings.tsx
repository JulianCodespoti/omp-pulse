import type { JSX, ReactNode } from "react";

import { formatBytes, resetMeter, useDataMeter, type Totals } from "../platform/data-meter";
import {
  PERFORMANCE_MODES,
  setPerformanceMode,
  usePerformance,
  type PerformanceLevel,
  type PerformanceState,
} from "../platform/performance";
import { Row, RowGroup } from "./ui/Row";
import { Segmented } from "./ui/Segmented";

const LEVEL_NAME: Record<PerformanceLevel, string> = { saver: "Data saver", balanced: "Balanced", max: "Maximum" };

const MIB = 1024 * 1024;

function Field({ label, help, children }: { label: string; help?: string; children?: ReactNode }): JSX.Element {
  return (
    <div className="flex min-w-0 flex-col gap-2 px-4 py-3">
      <span className="text-ui text-foreground">{label}</span>
      {children}
      {help ? <span className="text-meta text-muted-foreground">{help}</span> : null}
    </div>
  );
}

/** What the chosen mode does on this phone, in the numbers its knobs actually hold. */
function describe(state: PerformanceState): string {
  const { profile } = state;
  const parts = [
    profile.lean ? "Thinking text and live tool output are skipped while they stream" : "Everything streams as it happens",
    profile.prefetchEarlier ? "the page above is fetched ahead" : "nothing is fetched ahead",
    `up to ${profile.cachedChats} chats (${profile.cacheBytes / MIB} MB) kept on this phone`,
  ];
  return `${parts.join("; ")}.`;
}

const total = (totals: Totals): string => formatBytes(totals.live + totals.http);
const split = (totals: Totals): string => `Stream ${formatBytes(totals.live)} · Requests ${formatBytes(totals.http)}`;

/**
 * Settings → Performance. One choice that trades data and storage for speed,
 * and the meter that shows what it costs. See platform/performance.ts for
 * what each mode changes.
 */
export function PerformanceSettings(): JSX.Element {
  const state = usePerformance();
  const meter = useDataMeter();
  const chosen = PERFORMANCE_MODES.find((choice) => choice.value === state.mode);
  return (
    <div className="flex flex-col gap-6">
      <RowGroup title="Mode" inset>
        <Field label="Performance" help={chosen?.hint}>
          <Segmented
            aria-label="Performance"
            testId="performance-mode"
            className="bg-background"
            options={PERFORMANCE_MODES.map((choice) => ({ value: choice.value, label: choice.label }))}
            value={state.mode}
            onChange={setPerformanceMode}
          />
        </Field>
        <Field label={state.mode === "auto" ? `Right now: ${LEVEL_NAME[state.level]}` : `Using: ${LEVEL_NAME[state.level]}`} help={describe(state)} />
      </RowGroup>

      <RowGroup title="Data received" inset>
        <Row title="Today" subtitle={split(meter.today)} trailing={<span className="text-meta tabular-nums text-muted-foreground" data-testid="meter-today">{total(meter.today)}</span>} testId="performance-today" />
        <Row title="Last 7 days" subtitle={split(meter.week)} trailing={<span className="text-meta tabular-nums text-muted-foreground" data-testid="meter-week">{total(meter.week)}</span>} testId="performance-week" />
        <Row title="Since the app opened" subtitle={split(meter.session)} trailing={<span className="text-meta tabular-nums text-muted-foreground" data-testid="meter-session">{total(meter.session)}</span>} testId="performance-session" />
        <Row title="Reset counters" onClick={resetMeter} testId="performance-reset" />
      </RowGroup>
      <p className="px-4 text-meta text-muted-foreground">
        Counts what this phone receives from your computer: the live stream and requests. It is kept on this phone for two weeks and never sent anywhere. The figure on your mobile plan also includes the app itself, and is the one to trust for billing.
      </p>
    </div>
  );
}
