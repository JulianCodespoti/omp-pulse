import type { ReactNode } from "react";

import type { ChartRow, TableChart as Chart } from "@/domain/table-chart";
import { cn } from "@/lib/utils";

// Up to four series. Tone, not hue, tells them apart: green and red mean
// passed and failed elsewhere in a reply. The first of two is the baseline.
const PAIR = ["bg-muted-foreground/45", "bg-primary-text"];
const SERIES = ["bg-primary-text", "bg-muted-foreground/70", "bg-primary-text/45", "bg-muted-foreground/35"];

/** One bar from the row's zero line; empty for zero or a missing value. */
function Bar({ value, row, tone }: { value: number | null; row: ChartRow; tone: string }) {
  if (!value || row.summary || row.max === row.min) return <span />;
  const span = row.max - row.min;
  const start = ((Math.min(0, value) - row.min) / span) * 100;
  return (
    <span aria-hidden className="relative block h-3 min-w-0">
      <span
        data-testid="chart-bar"
        className={cn("absolute inset-y-0 min-w-0.5 rounded-xs", tone)}
        style={{ left: `${start}%`, width: `${(Math.abs(value) / span) * 100}%` }}
      />
    </span>
  );
}

/**
 * A table's figures as horizontal bars. Every figure is real text beside its
 * bar, exactly as the table wrote it, so nothing depends on seeing the bars.
 */
export function TableChart({ chart }: { chart: Chart }): ReactNode {
  return (
    <div data-testid="table-chart" role="group" aria-label={`Chart${chart.label ? ` by ${chart.label}` : ""}`} className="flex flex-col gap-5 px-3 py-3 text-ui">
      {chart.panels.map((panel, index) => {
        const single = panel.series.length === 1;
        const tones = panel.series.length === 2 ? PAIR : SERIES;
        return (
          <section key={index} className="min-w-0">
            <div className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-meta text-muted-foreground">
              {panel.series.map((name, series) => (
                <span key={series} className="inline-flex min-w-0 items-center gap-1.5">
                  {single ? null : <span aria-hidden className={cn("size-2.5 shrink-0 rounded-xs", tones[series])} />}
                  <span className="min-w-0 [overflow-wrap:anywhere]">{name}</span>
                </span>
              ))}
            </div>
            <dl className="grid grid-cols-[fit-content(42%)_minmax(3rem,1fr)_auto] items-center gap-x-3 gap-y-1">
              {panel.rows.map((row, at) => (
                <div key={at} className={cn("col-span-full grid grid-cols-subgrid items-center gap-y-0.5", !single && at > 0 && "mt-2", row.summary && "font-medium")}>
                  <dt className={cn("min-w-0 leading-snug [overflow-wrap:anywhere]", !single && "col-span-full")}>{row.label}</dt>
                  {row.bars.map((bar, series) => (
                    <dd key={series} className={cn("grid grid-cols-subgrid items-center", single ? "col-span-2" : "col-span-full")}>
                      <span className={single ? "contents" : "col-span-2"}><Bar value={bar.value} row={row} tone={single ? "bg-primary-text" : tones[series]!} /></span>
                      {single ? null : <span className="sr-only">{panel.series[series]}</span>}
                      <span className="max-w-[24ch] text-right tabular-nums">{bar.text || "–"}</span>
                    </dd>
                  ))}
                </div>
              ))}
            </dl>
          </section>
        );
      })}
    </div>
  );
}
