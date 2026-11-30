import { ChevronRightIcon } from "lucide-react";

import type { UiWorkflowJob, UiWorkflowWatch } from "@/domain/messages";
import { cn } from "@/lib/utils";

import { spokenDuration } from "../duration";

const STATE_LABELS: Readonly<Record<string, string>> = {
  action_required: "Action required", cancelled: "Cancelled", completed: "Completed", failure: "Failed",
  in_progress: "In progress", neutral: "Neutral", pending: "Pending", queued: "Queued", requested: "Requested",
  skipped: "Skipped", stale: "Stale", startup_failure: "Startup failed", success: "Passed", timed_out: "Timed out", waiting: "Waiting",
};

function Progress({ status, conclusion, durationSeconds }: { status?: string; conclusion?: string; durationSeconds?: number }) {
  const state = conclusion ?? status;
  const label = state && (Object.hasOwn(STATE_LABELS, state) ? STATE_LABELS[state] : state.replaceAll("_", " "));
  const duration = durationSeconds === undefined ? null : durationSeconds === 0 ? "0s"
    : spokenDuration(durationSeconds * 1000) ?? `${durationSeconds}s`;
  if (!state && !duration) return null;
  return (
    <span className="flex flex-wrap gap-x-2 text-meta tabular-nums text-muted-foreground">
      {label ? <span className={cn(state === "success" && "text-success", state === "failure" && "text-danger")}>{label}</span> : null}
      {duration ? <span>{duration}</span> : null}
    </span>
  );
}

function WorkflowJob({ job }: { job: UiWorkflowJob }) {
  const steps = job.steps;
  const done = steps.filter((step) => step.status === "completed" || step.conclusion !== undefined).length;
  const heading = (
    <>
      <span className="min-w-0 flex-1 break-words font-medium text-foreground">{job.name}</span>
      {steps.length ? <span className="shrink-0 text-meta tabular-nums text-muted-foreground">{done} of {steps.length} steps</span> : null}
      <Progress {...job} />
    </>
  );
  if (!steps.length) return <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 px-3 py-2 text-ui" data-testid="workflow-job">{heading}</div>;
  return (
    <details className="group min-w-0 rounded-lg bg-surface-1" data-testid="workflow-job">
      <summary className="flex min-w-0 cursor-pointer list-none flex-wrap items-baseline gap-x-2 rounded-lg px-3 py-2 text-ui focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <ChevronRightIcon aria-hidden className="size-4 shrink-0 self-center text-muted-foreground group-open:rotate-90" />
        {heading}
      </summary>
      <ol className="m-0 list-none border-t border-hairline px-3 pb-2 pt-1">
        {steps.map((step) => (
          <li key={step.number} data-testid="workflow-step" className="flex min-w-0 flex-wrap items-baseline gap-x-2 py-1 text-meta">
            <span className="shrink-0 tabular-nums text-muted-foreground">{step.number}.</span>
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
      {watch.repo ? <p className="m-0 break-all text-meta text-muted-foreground">{watch.repo}</p> : null}
      {watch.note ? <p className="m-0 break-words text-meta text-muted-foreground">{watch.note}</p> : null}
      {watch.runs.map((run) => (
        <section key={run.id} className="flex min-w-0 flex-col gap-1">
          <h3 className="m-0 flex flex-wrap items-baseline gap-x-2 break-words text-ui font-medium">
            <span>{run.name}</span><Progress {...run} />
          </h3>
          {run.jobs.length ? run.jobs.map((job) => <WorkflowJob key={job.id} job={job} />) : (
            <p className="m-0 text-meta text-muted-foreground">No jobs reported yet.</p>
          )}
        </section>
      ))}
    </section>
  );
}
