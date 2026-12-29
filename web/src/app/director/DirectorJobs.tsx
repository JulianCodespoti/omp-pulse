/**
 * The jobs Director repeats: the list in its drawer, one job with what it has
 * found and cost, and how a job and its reports show in the conversation.
 */
import {
  ArrowUpRightIcon,
  BellIcon,
  CheckIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  RepeatIcon,
  SquareIcon,
  Trash2Icon,
  TriangleAlertIcon,
  Undo2Icon,
  type LucideIcon,
} from "lucide-react";
import { useState, type JSX, type ReactNode } from "react";

import { Spinner } from "@/components/ui/spinner";
import { formatCost } from "@/domain/usage-meter";
import { cn } from "@/lib/utils";
import { haptic } from "@/platform/haptic";
import { showToast } from "../Notices";
import { useNow } from "../parts/duration";
import { relativeTime } from "../session-format";
import { EmptyState } from "../ui/EmptyState";
import { IconAction } from "../ui/IconAction";
import { Row, RowGroup } from "../ui/Row";
import { BottomSheet, SectionLabel } from "../ui/Sheet";
import { Page } from "./DirectorPage";
import { useComputerOf } from "./computers";
import { useDirector } from "./DirectorScope";
import type { UiToolPart } from "./DotActionCard";
import { Draft } from "./DraftCard";
import { ShiftEditor, Supervision } from "./Supervision";
import { jobStanding, useDirectorJobs, useJobChange, type DirectorJob, type JobReport, type RunOutcome } from "./jobs";

/** Often enough for "in 12m". */
const CLOCK_MS = 15_000;

/** Pause it, or let it go on: the one control that every job has in sight. */
function PauseAction({ job, className }: { job: DirectorJob; className?: string }): JSX.Element {
  const { busy, change } = useJobChange();
  const paused = job.state === "paused";
  return (
    <IconAction
      Icon={paused ? PlayIcon : PauseIcon}
      label={paused ? `Resume ${job.title}` : `Pause ${job.title}`}
      className={className}
      data-testid={paused ? "job-resume" : "job-pause"}
      disabled={busy}
      onClick={() => { haptic("light"); void change(job.id, paused ? "resume" : "pause"); }}
    />
  );
}

export function JobsPage({ active }: { active: boolean }): JSX.Element {
  const read = useDirectorJobs(active);
  const now = useNow(active, CLOCK_MS);
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const jobs = read.data?.jobs ?? [];
  const shown = jobs.find((job) => job.id === open);
  return (
    <>
      <Page testId="director-jobs" read={read}>
        <button type="button" data-testid="job-add" onClick={() => setAdding(true)} className="flex min-h-11 items-center gap-2 self-start text-ui font-medium text-primary-text">
          <PlusIcon className="size-5" aria-hidden /> New chat job
        </button>
        {jobs.length === 0 ? <EmptyState testId="director-jobs-empty" icon={<RepeatIcon />} title="No jobs yet" /> : (
          <RowGroup aria-label="Jobs">
            {jobs.map((job) => (
              <Row
                key={job.id}
                testId="job-row"
                data-state={job.running ? "running" : job.state}
                leading={job.running ? <Spinner size={20} label={null} /> : <RepeatIcon className={job.state === "paused" ? "text-tertiary" : job.state === "active" ? "text-primary-text" : undefined} />}
                title={<span className={job.state === "paused" ? "text-tertiary" : undefined}>{job.title}</span>}
                subtitle={<span className="tabular-nums">{job.policy ? `${job.policy.mode} · ` : ""}{jobStanding(job, now)}</span>}
                onClick={() => setOpen(job.id)}
                actions={<PauseAction job={job} />}
              />
            ))}
          </RowGroup>
        )}
      </Page>
      {adding ? <ShiftEditor onClose={() => setAdding(false)} /> : null}
      {shown ? <JobSheet job={shown} onClose={() => setOpen(null)} /> : null}
    </>
  );
}

const OUTCOME: Record<RunOutcome, { Icon: LucideIcon; label: string }> = {
  told: { Icon: BellIcon, label: "Told you" },
  quiet: { Icon: CheckIcon, label: "Nothing to tell" },
  failed: { Icon: TriangleAlertIcon, label: "Failed" },
  stopped: { Icon: SquareIcon, label: "Stopped" },
};

/** One job: when, what it cost, what it does and what it found. */
function JobSheet({ job, onClose }: { job: DirectorJob; onClose: () => void }): JSX.Element {
  const { busy, change } = useJobChange();
  const now = useNow(true, CLOCK_MS);
  const [whole, setWhole] = useState(false);
  const cost = formatCost(job.cost);
  const [editing, setEditing] = useState(false);
  const remove = async () => {
    haptic("warning");
    if (!await change(job.id, "remove")) return;
    onClose();
    // One tap takes it away, so one tap brings it back, as it was.
    const back = job.state === "paused" ? "pause" : "resume";
    showToast("Removed", "info", { label: "Undo", onClick: () => void change(job.id, back) }, { kind: "undo" });
  };
  if (editing) return <ShiftEditor job={job} onClose={() => setEditing(false)} />;
  return (
    <BottomSheet
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      title="Job"
      testId="job-sheet"
      headerActions={
        <span className="mr-1.5 flex items-center gap-3">
          <IconAction Icon={Trash2Icon} label="Remove" data-testid="job-remove" disabled={busy} onClick={() => void remove()} />
          <IconAction Icon={RefreshCwIcon} label="Look now" data-testid="job-run" disabled={busy || job.running !== null} onClick={() => { haptic("light"); void change(job.id, "run"); }} />
          <PauseAction job={job} />
        </span>
      }
    >
      <div className="flex flex-col gap-5 pb-6">
        <div>
          <h3 className="break-words text-title font-semibold text-foreground">{job.title}</h3>
          <p data-testid="job-standing" className="mt-0.5 flex items-center gap-2 break-words text-ui tabular-nums text-tertiary">
            {jobStanding(job, now)}
            {job.running ? <Spinner size={14} label={null} /> : null}
          </p>
        </div>
        {job.looks > 0 ? (
          <p data-testid="job-looks" className="flex items-baseline gap-2 rounded-xl bg-card px-4 py-3.5 tabular-nums text-tertiary">
            <span className="text-[2.75rem] font-medium leading-none tracking-tight">
              <span className="text-primary-text">{job.runs}</span>/{job.looks}
            </span>
            <span className="min-w-0 flex-1 text-ui">looks used AI</span>
            {cost ? <span className="text-ui text-muted-foreground">{cost}</span> : null}
          </p>
        ) : null}
        <div className="flex flex-col gap-1.5 rounded-xl bg-card px-4 py-3">
          <button type="button" aria-expanded={whole} data-testid="job-task" onClick={() => setWhole((is) => !is)} className="rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <span className={cn("block whitespace-pre-wrap break-words text-ui text-muted-foreground", !whole && "line-clamp-3")}>{job.task}</span>
          </button>
        </div>
        {job.watch?.kind === "chats" ? <Supervision job={job} configure={() => setEditing(true)} /> : null}
        {job.log.length > 0 ? (
          <section>
            <SectionLabel>History</SectionLabel>
            <ol className="divide-y divide-hairline rounded-xl bg-card px-4">
              {job.log.map((run) => <RunRow key={run.at} run={run} now={now} />)}
            </ol>
          </section>
        ) : null}
      </div>
    </BottomSheet>
  );
}

/** What one run came to; a tap shows all of it. */
function RunRow({ run, now }: { run: DirectorJob["log"][number]; now: number }): JSX.Element {
  const [whole, setWhole] = useState(false);
  const { Icon, label } = OUTCOME[run.outcome];
  return (
    <li data-testid="job-run-row" data-outcome={run.outcome} className="flex items-start gap-3 py-3">
      <span role="img" aria-label={label} title={label} className={cn("mt-0.5 shrink-0", run.outcome === "failed" ? "text-danger" : run.outcome === "told" ? "text-primary-text" : "text-tertiary")}>
        <Icon aria-hidden className="size-4" strokeWidth={1.75} />
      </span>
      <button type="button" aria-expanded={whole} onClick={() => setWhole((is) => !is)} className="-my-3 min-h-11 min-w-0 flex-1 rounded-sm py-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <span className={cn("block whitespace-pre-line break-words text-ui", run.outcome === "told" ? "text-foreground" : "text-tertiary", !whole && "line-clamp-2")}>{run.text || label}</span>
      </button>
      <span className="pt-0.5 text-meta tabular-nums text-tertiary">{relativeTime(run.at, now)}</span>
    </li>
  );
}

/** Where a job is named in the conversation, a tap opens it. */
function JobName({ id, className, children }: { id: string | undefined; className?: string; children: ReactNode }): JSX.Element {
  const job = useDirectorJobs().data?.jobs.find((known) => known.id === id);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" data-testid="job-open" disabled={!job} onClick={() => { haptic("light"); setOpen(true); }} className={cn("relative min-w-0 rounded-sm text-left outline-none after:absolute after:inset-x-0 after:inset-y-[calc((100%-44px)/2)] after:content-[''] focus-visible:ring-2 focus-visible:ring-ring", className)}>
        {children}
      </button>
      {open && job ? <JobSheet job={job} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

/** A job Director set up or changed, as it is now, not as it was when this was said. */
export function JobCard({ part, live }: { part: UiToolPart; live: boolean }): JSX.Element {
  const jobs = useDirectorJobs();
  const { busy, change } = useJobChange();
  const now = useNow(true, CLOCK_MS);
  const [, id, state, title, when] = /^(j\d+) (\w+)\n(.+)\n(.+)/.exec(part.output ?? "") ?? [];
  const job = jobs.data?.jobs.find((known) => known.id === id);
  const args = (part.args ?? {}) as { title?: unknown };
  const failed = part.state === "error";
  // Not in the list, it was removed, here or since.
  const gone = !job && (state === "removed" || (id !== undefined && jobs.data !== undefined));
  const name = job?.title ?? title ?? (typeof args.title === "string" ? args.title : "Job");
  return (
    <section data-testid="director-job-card" data-state={failed ? "error" : gone ? "removed" : job?.state} aria-label={name} className="my-3 flex min-w-0 items-start gap-2.5">
      <RepeatIcon aria-hidden className={cn("mt-0.5 size-4 shrink-0", failed ? "text-danger" : job?.state === "active" ? "text-primary-text" : "text-tertiary")} strokeWidth={1.75} />
      <JobName id={id} className="flex flex-1 flex-col gap-0.5">
        <span className={cn("w-full break-words text-ui text-foreground", (gone || failed) && "text-tertiary", gone && "line-through")}>{name}</span>
        <span className="w-full break-words text-meta tabular-nums text-tertiary">{failed ? "Not saved" : job ? jobStanding(job, now) : when}</span>
      </JobName>
      {job ? <PauseAction job={job} className="-mr-1.5 -mt-1.5" />
        : gone && state === "removed" ? <IconAction Icon={Undo2Icon} label="Undo" className="-mr-1.5 -mt-1.5" data-testid="job-undo" disabled={busy} onClick={() => { haptic("light"); void change(id, "resume"); }} />
          : live && !part.output ? <Spinner size={14} label={null} className="mt-1" /> : null}
    </section>
  );
}

function ComputerOf({ path }: { path: string }): JSX.Element | null {
  const name = useComputerOf(path);
  return name ? <span className="shrink-0 font-normal text-tertiary">· {name}</span> : null;
}

/**
 * What a run found, in the conversation: which chat, why, and the message to
 * send it. `children` is what it says that is not about one chat.
 */
export function JobReportCard({ report, children }: { report: JobReport; children?: ReactNode }): JSX.Element {
  const director = useDirector();
  return (
    <section data-testid="director-job-report" aria-label={report.title} className="my-1 flex min-w-0 flex-col gap-3">
      <JobName id={report.job} className="-mb-1.5 flex min-h-6 items-center gap-2 self-start text-meta text-tertiary">
        <RepeatIcon aria-hidden className="size-3.5 shrink-0 text-primary-text" strokeWidth={2} />
        <span className="min-w-0 truncate">{report.title}</span>
      </JobName>
      {children}
      {report.chats.map((chat) => (
        <div key={chat.path} data-testid="job-report-chat" className="flex min-w-0 flex-col">
          <button
            type="button"
            aria-label={`Open ${chat.title}`}
            disabled={!director}
            onClick={() => { haptic("light"); director?.openChat(chat.path); }}
            className="relative flex min-w-0 max-w-full items-center gap-1 self-start rounded-sm text-left text-body font-medium text-foreground outline-none after:absolute after:inset-x-0 after:inset-y-[calc((100%-44px)/2)] after:content-[''] active:opacity-70 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="min-w-0 truncate">{chat.title}</span>
            <ComputerOf path={chat.path} />
            <ArrowUpRightIcon aria-hidden className="size-3.5 shrink-0 text-tertiary" />
          </button>
          <p className="mt-0.5 break-words text-body text-muted-foreground">{chat.why}</p>
          {chat.message ? <Draft id={chat.draft} path={chat.path} text={chat.message} title={chat.title} rules={chat.rules} reported /> : null}
        </div>
      ))}
    </section>
  );
}
