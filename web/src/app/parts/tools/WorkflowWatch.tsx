import { ChevronDownIcon, CircleCheckIcon, CircleDashedIcon, CircleMinusIcon, CircleXIcon, type LucideIcon } from "lucide-react";

import type { UiWorkflowJob, UiWorkflowWatch } from "@/domain/messages";
import { RowGroup } from "@/app/ui/Row";
import { cn } from "@/lib/utils";

import { spokenDuration } from "../duration";

const STATE_LABELS: Readonly<Record<string, string>> = {
  action_required: "Action required", cancelled: "Cancelled", completed: "Completed", failure: "Failed",
  in_progress: "In progress", neutral: "Neutral", pending: "Pending", queued: "Queued", requested: "Requested",
  skipped: "Skipped", stale: "Stale", startup_failure: "Startup failed", success: "Passed", timed_out: "Timed out", waiting: "Waiting",
};

const MARKS: Readonly<Record<string, readonly [LucideIcon, string]>> = {
  success: [CircleCheckIcon, "text-success"],
  failure: [CircleXIcon, "text-danger"], startup_failure: [CircleXIcon, "text-danger"], timed_out: [CircleXIcon, "text-danger"],
  cancelled: [CircleMinusIcon, "text-tertiary"], skipped: [CircleMinusIcon, "text-tertiary"], neutral: [CircleMinusIcon, "text-tertiary"],
};

/** Still, also for a job that runs: a saved watch keeps the state it was last seen in. */
function StateMark({ status, conclusion }: { status?: string; conclusion?: string }) {
  const state = conclusion ?? status ?? "";
  const [Icon, tone] = Object.hasOwn(MARKS, state) ? MARKS[state] : [CircleDashedIcon, state === "in_progress" ? "text-running" : "text-tertiary"] as const;
  return <span className="flex size-[22px] shrink-0 items-center justify-center"><Icon aria-hidden className={cn("size-[21px]", tone)} strokeWidth={1.75} /></span>;
}

function Progress({ status, conclusion, durationSeconds }: { status?: string; conclusion?: string; durationSeconds?: number }) {
  const state = conclusion ?? status;
  const label = state && (Object.hasOwn(STATE_LABELS, state) ? STATE_LABELS[state] : state.replaceAll("_", " "));
  const duration = durationSeconds === undefined ? null : durationSeconds === 0 ? "0s"
    : spokenDuration(durationSeconds * 1000) ?? `${durationSeconds}s`;
  if (!state && !duration) return null;
  return (
    <span className="flex flex-wrap gap-x-2 text-meta tabular-nums text-muted-foreground">
      {label ? <span className={cn(state === "failure" && "text-danger")}>{label}</span> : null}
      {duration ? <span>{duration}</span> : null}
    </span>
  );
}

function WorkflowJob({ job }: { job: UiWorkflowJob }) {
  const steps = job.steps;
  const done = steps.filter((step) => step.status === "completed" || step.conclusion !== undefined).length;
  const heading = (
    <>
      <StateMark {...job} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="min-w-0 break-words text-foreground">{job.name}</span>
        <span className="flex flex-wrap gap-x-2">
          {steps.length ? <span className="text-meta tabular-nums text-tertiary">{done} of {steps.length}</span> : null}
          <Progress {...job} />
        </span>
      </span>
    </>
  );
  if (!steps.length) return <div className="flex min-h-[52px] min-w-0 items-center gap-3.5 px-4 py-2.5 text-row" data-testid="workflow-job">{heading}</div>;
  return (
    <details className="group min-w-0" data-testid="workflow-job">
      <summary className="flex min-h-[52px] min-w-0 cursor-pointer list-none items-center gap-3.5 px-4 py-2.5 text-row focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        {heading}
        <ChevronDownIcon aria-hidden className="size-[18px] shrink-0 text-tertiary transition-transform group-open:rotate-180 motion-reduce:transition-none" strokeWidth={1.75} />
      </summary>
      <ol className="m-0 list-none pb-3 pl-[52px] pr-4">
        {steps.map((step) => (
          <li key={step.number} data-testid="workflow-step" className="flex min-w-0 flex-wrap items-baseline gap-x-2 py-1 text-meta">
            <span className="shrink-0 tabular-nums text-tertiary">{step.number}.</span>
            <span className="min-w-0 flex-1 break-words">{step.name}</span>
            <Progress {...step} />
          </li>
        ))}
      </ol>
    </details>
  );
}

/** One watch may follow a specific run or all workflows for a commit. */
export function WorkflowWatch({ watch }: { watch: UiWorkflowWatch }) {
  return (
    <section data-testid="workflow-watch" className="flex min-w-0 flex-col gap-2" aria-label="GitHub Actions progress">
      {watch.repo ? <p className="m-0 break-all px-4 text-meta text-tertiary">{watch.repo}</p> : null}
      {watch.note ? <p className="m-0 break-words px-4 text-meta text-tertiary">{watch.note}</p> : null}
      {watch.runs.map((run) => (
        <section key={run.id} className="flex min-w-0 flex-col gap-2">
          <h3 className="m-0 flex flex-wrap items-baseline gap-x-2 break-words px-4 text-ui font-medium text-muted-foreground">
            <span>{run.name}</span><Progress {...run} />
          </h3>
          {run.jobs.length ? <RowGroup>{run.jobs.map((job) => <WorkflowJob key={job.id} job={job} />)}</RowGroup> : (
            <p className="m-0 px-4 text-meta text-tertiary">No jobs yet</p>
          )}
        </section>
      ))}
    </section>
  );
}
