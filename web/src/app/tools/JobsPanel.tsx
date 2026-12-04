import { TerminalIcon } from "lucide-react";
import { useCallback, useState } from "react";

import { EmptyState } from "@/app/ui/EmptyState";
import { Notice } from "@/app/ui/Notice";
import { Row, RowGroup } from "@/app/ui/Row";
import { SheetLoading } from "@/app/ui/Sheet";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { readPairingToken } from "@/platform/browser-storage";
import { listOmpJobs, writeOmpJob, type OmpJob, type OmpJobWrite } from "@/runtime/omp-admin";
import { DaemonApi } from "@/runtime/rpc-client";
import { formatAgo } from "./format";
import { JobLogs } from "./ops/JobLogs";
import { opsErrorText, useOpsAction, useOpsRead, type OpsActionState } from "./ops/requests";

const JOB_REFRESH_MS = 5_000;
const ACTION_TEXT = {
  stop: { pending: "Stopping", done: "Stopped" },
  kill: { pending: "Killing", done: "Killed" },
  restart: { pending: "Restarting", done: "Restarted" },
} satisfies Record<OmpJobWrite["action"], { pending: string; done: string }>;

type JobsPanelProps = { cwd: string; sessionPath?: string };

/** Mount only while the panel is open. Jobs are scoped by the absolute project directory. */
export function JobsPanel({ cwd, sessionPath }: JobsPanelProps) {
  return <JobScope key={JSON.stringify([cwd, sessionPath])} cwd={cwd} />;
}

function JobScope({ cwd }: { cwd: string }) {
  const [api] = useState(() => new DaemonApi(readPairingToken()));
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <div className="min-w-0 space-y-3">
      <RowGroup inset="sheet">
        <Row
          title="All projects"
          subtitle="Include jobs from other projects and chats"
          trailing={<Switch aria-label="All projects" checked={all} disabled={busy} onCheckedChange={setAll} />}
        />
      </RowGroup>
      <JobList key={all ? "all" : "project"} api={api} cwd={cwd} all={all} setBusy={setBusy} />
    </div>
  );
}

type JobListProps = { api: DaemonApi; cwd: string; all: boolean; setBusy: (busy: boolean) => void };
type JobOperation = { job: OmpJob; action: OmpJobWrite["action"] };
type KillTarget = Pick<OmpJob, "id" | "startedAt">;

function jobRank(state: string): number {
  const low = state.toLowerCase();
  if (low === "running" || low === "starting") return 0;
  if (low === "stopping") return 1;
  if (low === "failed") return 2;
  return 3;
}

function formatJobState(state: string): string {
  const trimmed = state.trim();
  return trimmed ? trimmed.charAt(0).toUpperCase() + trimmed.slice(1) : "";
}

function JobList({ api, cwd, all, setBusy }: JobListProps) {
  const [logsId, setLogsId] = useState<string | null>(null);
  const [kill, setKill] = useState<KillTarget | null>(null);
  const load = useCallback(async (signal: AbortSignal) => (await listOmpJobs(api, cwd, all, signal)).jobs, [api, cwd, all]);
  const list = useOpsRead(load, JOB_REFRESH_MS);
  const operation = useOpsAction(
    async ({ job, action }: JobOperation) => {
      setBusy(true);
      try {
        await writeOmpJob(api, { id: job.id, action, cwd });
      } finally {
        setBusy(false);
      }
    },
    list.refresh,
  );
  const pending = operation.state.kind === "pending";
  const locked = pending || list.refreshing;

  function run(job: OmpJob, action: OmpJobWrite["action"]) {
    if (locked) return;
    setKill(null);
    void operation.run({ job, action });
  }

  const rows = list.state;
  const feedback = <JobFeedback state={operation.state} />;
  const feedbackId = operation.state.kind === "idle" ? undefined : operation.state.request.job.id;
  const feedbackHasRow = rows.kind === "ready" && rows.value.some((job) => job.id === feedbackId);
  return (
    <>
      {feedbackHasRow ? null : feedback}
      {rows.kind === "loading" ? <SheetLoading label="Loading jobs and services…" />
        : rows.kind === "failed" ? (
          <Notice
            tone="danger"
            title="Jobs and services unavailable"
            action={list.refreshing ? undefined : { label: "Retry", onClick: list.refresh }}
          >
            {opsErrorText(rows.error)}
          </Notice>
        ) : rows.value.length === 0 ? (
          <EmptyState icon={<TerminalIcon />} title="No background jobs or services" description={all ? undefined : "None are listed for this project."} />
        ) : (
          <RowGroup inset="sheet" aria-label="Jobs and services">
            {[...rows.value]
              .sort((a, b) => {
                const rank = jobRank(a.state) - jobRank(b.state);
                if (rank !== 0) return rank;
                const at = typeof a.startedAt === "number" && Number.isFinite(a.startedAt) ? a.startedAt : -1;
                const bt = typeof b.startedAt === "number" && Number.isFinite(b.startedAt) ? b.startedAt : -1;
                return bt - at;
              })
              .map((job) => {
              const terminal = job.state === "exited" || job.state === "failed";
              const mayStop = !terminal && job.state !== "stopping";
              const lowState = job.state.toLowerCase();
              // A refresh can show another launch of this unit before the user confirms.
              const confirmKill = mayStop && kill !== null && kill.id === job.id && kill.startedAt === job.startedAt;
              const showLogs = logsId === job.id;
              return (
                <div key={job.id}>
                  <Row
                    title={job.label}
                    subtitle={[
                      job.kind,
                      job.startedAt !== undefined && Number.isFinite(job.startedAt) ? formatAgo(job.startedAt) : undefined,
                      all ? job.scope : undefined,
                    ].filter(Boolean).join(" · ")}
                    trailing={
                      <span className={
                        lowState === "running" || lowState === "starting"
                          ? "font-medium text-running"
                          : lowState === "failed"
                            ? "font-medium text-danger"
                            : undefined
                      }>
                        {formatJobState(job.state)}
                      </span>
                    }
                  />
                  <div role="group" aria-label={`${job.label} actions`} className="flex flex-wrap items-center gap-x-2 gap-y-2 px-4 pb-3">
                    <Button type="button" size="sm" variant="ghost" aria-expanded={showLogs} onClick={() => setLogsId(showLogs ? null : job.id)}>
                      {showLogs ? "Hide logs" : "Logs"}
                    </Button>
                    <Button type="button" size="sm" variant="ghost" disabled={locked || !mayStop} onClick={() => void run(job, "stop")}>Stop</Button>
                    <Button type="button" size="sm" variant="ghost" aria-expanded={confirmKill} disabled={locked || !mayStop} onClick={() => setKill(confirmKill ? null : { id: job.id, startedAt: job.startedAt })}>Kill</Button>
                    <Button type="button" size="sm" variant="ghost" disabled={locked} onClick={() => void run(job, "restart")}>Restart</Button>
                  </div>
                  {confirmKill ? (
                    <div role="group" aria-label="Confirm kill" className="space-y-2 px-4 pb-3">
                      <p className="text-ui font-medium [overflow-wrap:anywhere]">Kill {job.label}?</p>
                      <p className="text-meta text-muted-foreground">This forcibly stops the process. Work in progress may be lost.</p>
                      <div className="flex flex-wrap gap-2">
                        <Button type="button" onClick={() => setKill(null)}>Cancel</Button>
                        <Button type="button" variant="danger" disabled={locked} onClick={() => void run(job, "kill")}>Kill job</Button>
                      </div>
                    </div>
                  ) : null}
                  {job.id === feedbackId ? <div className="px-4 pb-3">{feedback}</div> : null}
                  {showLogs ? <div className="px-4 pb-3"><JobLogs target={{ api, cwd, id: job.id }} label={job.label} /></div> : null}
                </div>
              );
            })}
          </RowGroup>
        )}
    </>
  );
}

function JobFeedback({ state }: { state: OpsActionState<JobOperation, void> }) {
  if (state.kind === "idle") return null;
  const text = ACTION_TEXT[state.request.action];
  const label = state.request.job.label;
  if (state.kind === "pending") return <Notice tone="info">{text.pending} {label}…</Notice>;
  if (state.kind === "done") return <Notice tone="success">{text.done} {label}.</Notice>;
  return <Notice tone="danger" title={`Couldn’t ${state.request.action} ${label}`}>{opsErrorText(state.error)}</Notice>;
}
