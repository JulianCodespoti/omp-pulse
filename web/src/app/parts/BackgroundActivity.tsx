import { ActivityIcon, ChevronDownIcon, TerminalIcon } from "lucide-react";

import type { UiBackgroundReport } from "@/domain/messages";

function ReportRow({ report }: { report: UiBackgroundReport }) {
  const Icon = report.type === "service" ? ActivityIcon : TerminalIcon;
  const state = report.state === "running" ? "Running" : report.state === "finished" ? "Ended" : null;
  return (
    <li data-testid="background-activity-row" className="flex min-w-0 items-start gap-3 px-4 py-2 text-meta">
      <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 grow">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="break-all font-medium text-foreground">{report.type === "service" ? "Service" : "Job"} {report.id}</span>
          {state ? <span className="text-tertiary">{state}</span> : null}
        </div>
        {report.lines.length > 1 ? (
          <details className="group/report text-muted-foreground">
            <summary className="flex cursor-pointer list-none items-start justify-between gap-2 whitespace-pre-wrap break-words font-mono text-code [&::-webkit-details-marker]:hidden">
              <span className="min-w-0">{report.lines[0]}</span>
              <ChevronDownIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-tertiary transition-transform group-open/report:rotate-180" strokeWidth={1.5} />
            </summary>
            <pre className="my-1 whitespace-pre-wrap break-words font-mono text-code">{report.lines.slice(1).join("\n")}</pre>
          </details>
        ) : report.lines.length ? (
          <p className="m-0 whitespace-pre-wrap break-words font-mono text-code text-muted-foreground">{report.lines[0]}</p>
        ) : null}
        {report.omitted ? <div className="text-tertiary">{report.omitted} more {report.omitted === 1 ? "line" : "lines"}</div> : null}
        {report.reportingStopped ? <div className="text-tertiary">Reporting stopped</div> : null}
      </div>
    </li>
  );
}

/** `notify` matches sit between turns as recorded activity, not as model replies. */
export function BackgroundActivity({ reports }: { reports: readonly UiBackgroundReport[] }) {
  return (
    <ul aria-label="Background activity" className="not-prose m-0 flex list-none flex-col overflow-hidden rounded-xl bg-card p-0">
      {reports.map((report) => <ReportRow key={`${report.type}:${report.id}`} report={report} />)}
    </ul>
  );
}
