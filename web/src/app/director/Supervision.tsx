/** A chat job's permissions belong to the person using the phone, not to
 * Director or to a chat it reads. Keep them next to the evidence of each use. */
import { XIcon } from "lucide-react";
import { useState, type JSX } from "react";

import { Button } from "@/components/ui/button";
import { formatCost } from "@/domain/usage-meter";
import { cn } from "@/lib/utils";
import { Row, RowGroup, SwitchRow } from "../ui/Row";
import { Segmented } from "../ui/Segmented";
import { ChoiceChip } from "../ui/SelectRow";
import { BottomSheet, SectionLabel } from "../ui/Sheet";
import { useDirector } from "./DirectorScope";
import { PROGRESS, type Lane, useJobChange, useJobProjects, type Checkpoint, type DirectorJob, type Mode, type Move, type Policy, type Verdict } from "./jobs";

const MODES = [
  { value: "watch", label: "Watch" },
  { value: "supervise", label: "Supervise" },
  { value: "manage", label: "Manage" },
] as const;
const MOVES: { key: Move; label: string; manage?: boolean }[] = [
  { key: "verify", label: "Check against the brief" },
  { key: "redirect", label: "Refocus on the brief" },
  { key: "alternative", label: "Ask for an alternative" },
  { key: "recover", label: "Resume interrupted work" },
  { key: "launch", label: "Start one worker in a new Git worktree", manage: true },
  { key: "model", label: "Set the approved model", manage: true },
];
const FIELD = "block w-full min-w-0 rounded-xl bg-card px-3 py-2.5 text-body text-foreground outline-none placeholder:text-tertiary focus-visible:ring-2 focus-visible:ring-ring";
const BUTTON = "min-h-11 rounded-xl px-3 text-ui font-medium text-primary-text active:opacity-70 disabled:opacity-50";
const ROW = "flex min-h-11 items-center gap-3 text-ui text-foreground";
const LABEL = "flex min-w-0 flex-col gap-1 text-meta text-muted-foreground";
const when = (at: number) => new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const duration = (ms: number) => ms < 60_000 ? `${Math.ceil(ms / 1000)}s` : `${Math.round(ms / 60_000)} min`;
const localDate = (at: number) => at ? new Date(at - new Date(at).getTimezoneOffset() * 60_000).toISOString().slice(0, 16) : "";
const money = (amount: number) => formatCost(amount) || "$0";

export function ShiftEditor({ job, onClose }: { job?: DirectorJob; onClose: () => void }): JSX.Element {
  const { busy, change } = useJobChange();
  const { projects, sessions } = useJobProjects();
  const interval = !job || !!job.schedule?.every;
  const [revision] = useState(job?.shift?.started ?? 0);
  const [title, setTitle] = useState(job?.title ?? "Check running chats");
  const [task, setTask] = useState(job?.task ?? "Check for drift, blockers and work that needs a decision. Stay quiet if nothing needs me.");
  const [minutes, setMinutes] = useState(30);
  const [policy, setPolicy] = useState<Policy>(job?.policy ?? {
    mode: "watch", moves: [], events: interval, project: "", budget: 0, deadline: 0, limit: 0, model: "", brief: "", restrictions: "",
  });
  const [budget, setBudget] = useState(policy.budget ? String(policy.budget / 100) : "");
  const [deadline, setDeadline] = useState(localDate(policy.deadline));
  const update = (patch: Partial<Policy>) => setPolicy(previous => ({ ...previous, ...patch }));
  const lanes = policy.push;
  const workers = sessions.filter(s => s.cwd === policy.project && !s.continuedIn);
  const available = lanes ? workers.filter(w => !lanes.some(l => l.path === w.path)) : [];
  const editLane = (path: string, patch: Partial<Lane>) => update({
    push: lanes?.map(l => l.path === path ? { ...l, ...patch } : patch.integration ? { ...l, integration: false } : l),
  });
  const active = policy.mode !== "watch";
  const allowed = (move: Move) => policy.moves.includes(move);
  const select = (mode: Mode) => {
    // Switching away revokes, rather than hides, more powerful permissions.
    const moves = policy.moves.filter(key => mode === "manage" || (mode === "supervise" && key !== "launch" && key !== "model"));
    update({ mode, moves, push: undefined, limit: mode === "watch" ? 0 : policy.limit || 1 });
  };
  const cents = Math.round(Number(budget) * 100);
  const end = deadline ? new Date(deadline).getTime() : 0;
  const invalid = !title.trim() || (!lanes && !task.trim())
    || (lanes && (lanes.length < 2 || lanes.some(l => !l.check.trim() || !workers.some(w => w.path === l.path)))) || minutes < 5 || minutes > 10080 || !Number.isInteger(minutes)
    || (budget !== "" && !(cents > 0)) || (deadline !== "" && !(end > Date.now()))
    || (active && (!policy.project.trim() || !cents || !end || policy.limit < 1 || policy.limit > 12 || !Number.isInteger(policy.limit) || !policy.moves.length))
    || (allowed("launch") && !policy.brief.trim()) || (allowed("model") && !policy.model.includes("/"));
  const save = async () => {
    if (invalid || busy) return;
    const saved = await change(job?.id ?? "", job ? "change" : "create", {
      title, task: lanes ? "Check the selected workers. Hold integration until the other checks pass." : task,
      // Editing an existing job must preserve its days, hours and named chats.
      ...(job ? { revision } : { schedule: { every: minutes }, watch: { kind: "chats", of: [] } }),
      ...(lanes ? { watch: { kind: "chats" as const, of: lanes.map(l => l.path) } } : {}),
      policy: { ...policy, push: lanes?.map(l => ({ ...l, check: l.check.trim() })), project: policy.project.trim(), deadline: end, budget: cents,
        model: allowed("model") ? policy.model.trim() : "", brief: allowed("launch") ? policy.brief.trim() : "" },
    });
    if (saved) onClose();
  };
  return (
    <BottomSheet open title={job ? "Supervision" : "New chat job"} testId="shift-editor" onOpenChange={open => { if (!open) onClose(); }}
      footer={<Button variant="primary" data-testid="shift-save" disabled={busy || invalid} className="w-full" onClick={() => void save()}>
        {busy ? "Saving…" : job?.shift ? "Replace shift" : active ? "Allow selected actions" : "Save watch"}
      </Button>}>
      <div className="director-sheet flex flex-col gap-4 pb-4">
        <Segmented<Mode> aria-label="Supervision" testId="shift-mode" options={MODES} value={policy.mode} onChange={select} />
        {policy.mode === "supervise" && interval ? (
          <RowGroup>
            <SwitchRow title="Coordinate workers" switchTestId="push-enable" checked={!!lanes}
              onCheckedChange={checked => update({ push: checked ? [] : undefined, events: true, moves: [], limit: checked ? 3 : 1 })} />
          </RowGroup>
        ) : null}
        <p className="px-3 text-note text-tertiary">{lanes ? "Checks the last foreground Bash result locally. One request per worker to finish and run your command. Director can’t approve requests." : active ? "Director can only take selected actions. It can’t approve requests or write its own worker prompts." : "Reports and drafts only. You send."}</p>
        <label className={LABEL}>Job name<input className={FIELD} value={title} maxLength={60} onChange={e => setTitle(e.target.value)} /></label>
        {!lanes ? <label className={LABEL}>Goal<textarea rows={2} className={cn(FIELD, "field-sizing-content resize-none")} value={task} maxLength={4000} onChange={e => setTask(e.target.value)} /></label> : null}
        <label className={LABEL}>Project folder
          <input data-testid="shift-project" className={FIELD} placeholder={active ? "Full folder path" : "All watched chats"} list="shift-folders" value={policy.project} onChange={e => update({ project: e.target.value, push: lanes ? [] : undefined })} />
          <datalist id="shift-folders">{projects.map(path => <option key={path} value={path} />)}</datalist>
        </label>
        {lanes ? <section className="flex flex-col gap-3" data-testid="push-lanes">
          <SectionLabel>Workers · {lanes.length}/10</SectionLabel>
          <p className="text-meta text-muted-foreground">Choose at least two chats. Enter exact commands without shell operators. One worker can run last.</p>
          {lanes.map(lane => {
            const worker = workers.find(w => w.path === lane.path);
            const name = worker?.title || job?.shift?.board?.find(r => r.path === lane.path)?.title || lane.path;
            return <div key={lane.path} className="rounded-xl bg-card px-3 py-1">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-ui font-medium">{name}</span>
                <button type="button" aria-label={`Remove ${name}`} className={cn(BUTTON, "flex min-w-11 shrink-0 items-center justify-center")} onClick={() => update({ push: lanes.filter(l => l !== lane) })}><XIcon className="size-4" /></button>
              </div>
              {!worker ? <p className="text-meta text-muted-foreground">Not in recent project chats</p> : null}
              <input aria-label={`Check for ${name}`} className={cn(FIELD, "bg-background font-mono")} placeholder="npm test" maxLength={200} value={lane.check} onChange={e => editLane(lane.path, { check: e.target.value })} />
              <label className={ROW}><input type="checkbox" checked={lane.integration} className="size-5 accent-primary" onChange={e => editLane(lane.path, { integration: e.target.checked })} />Run last</label>
            </div>;
          })}
          {lanes.length < 10 && (!workers.length || available.length > 0) ? (
            <ChoiceChip testId="push-add" ariaLabel="Add worker" value="" disabled={!available.length}
              placeholder={workers.length ? "Add worker…" : "Choose a project with recent chats"}
              className="min-h-11 justify-between rounded-xl bg-card"
              options={available.map(w => ({ value: w.path, label: w.title || w.path }))}
              onChange={path => update({ push: [...lanes, { path, check: "", integration: false }] })} />
          ) : null}
        </section> : null}
        {active ? <section>
          <SectionLabel>Allowed actions</SectionLabel>
          <div className="mb-3 divide-y divide-hairline rounded-xl bg-card px-4 py-1">
            {MOVES.filter(m => lanes ? m.key === "verify" || m.key === "redirect" : !m.manage || policy.mode === "manage").map(({ key, label }) => (
              <label className={ROW} key={key}><input className="size-5 shrink-0 accent-primary" type="checkbox" checked={allowed(key)} data-testid={`move-${key}`}
                onChange={e => update({ moves: e.target.checked ? [...policy.moves, key] : policy.moves.filter(move => move !== key) })} />{lanes ? key === "verify" ? "Ask for missing or failed checks" : "Redirect a worker that ran another command" : label}</label>
            ))}
          </div>
          {allowed("launch") ? <label className={LABEL}>Exact first task<textarea className={FIELD} maxLength={2000} value={policy.brief} onChange={e => update({ brief: e.target.value })} /></label> : null}
          {allowed("model") ? <label className={LABEL}>Model for new or idle workers<input className={FIELD} placeholder="provider/id" value={policy.model} onChange={e => update({ model: e.target.value })} /></label> : null}
          <label className={LABEL}>Maximum actions (1–12)<input type="number" data-testid="shift-limit" min={1} max={12} className={FIELD} value={policy.limit || ""} onChange={e => update({ limit: Number(e.target.value) })} /></label>
          <p className="mt-2 text-meta text-muted-foreground">One action per review and user request. Workers retain their permissions, even in worktrees.</p>
        </section> : null}
        <label className={LABEL}>Guidance (not enforced)<textarea rows={2} className={FIELD} maxLength={600} placeholder="Leave the design for me to approve" value={policy.restrictions} onChange={e => update({ restrictions: e.target.value })} /></label>
        <label className={LABEL}>Budget · USD{active ? "" : " · optional"}<input type="number" data-testid="shift-budget" inputMode="decimal" min="0.01" step="0.01" className={FIELD} value={budget} onChange={e => setBudget(e.target.value)} /></label>
        <label className={LABEL}>Deadline · local{active ? "" : " · optional"}<input className={FIELD} data-testid="shift-end" type="datetime-local" value={deadline} onChange={e => setDeadline(e.target.value)} /></label>
        <p className="text-meta text-muted-foreground">Limits stop new actions and reviews. Ongoing work can exceed the estimate, which includes workers after intervention.</p>
        {job ? <p className="text-ui text-foreground">{job.when}{lanes ? "" : " · same chats"}{job.state === "paused" ? " · stays paused" : ""}</p>
          : <label className={LABEL}>Check every (minutes)<input type="number" className={FIELD} min={5} max={10080} value={minutes || ""} onChange={e => setMinutes(Number(e.target.value))} /></label>}
        {interval && !lanes ? <RowGroup>
          <SwitchRow title="Check milestones" subtitle="Plans, first results, blockers and completion" checked={policy.events} onCheckedChange={events => update({ events })} />
        </RowGroup> : null}
        <p className="text-meta text-muted-foreground">Stores 12 reviews with chat excerpts locally. {job?.shift ? "Replacing resets limits and clears shift history." : ""}</p>
      </div>
    </BottomSheet>
  );
}

const feedback: [Verdict, string][] = [["kept", "Kept"], ["reworked", "Reworked"], ["unnecessary", "Unnecessary"]];
const choices: [Verdict, string][] = [["first", "Plan"], ["second", "Alternative"], ["neither", "Neither"]];

function Evidence({ job, review }: { job: DirectorJob; review: Checkpoint }): JSX.Element {
  const { busy, change } = useJobChange();
  const target = { at: review.at, chat: review.path };
  const rate = (options: [Verdict, string][], selected: Verdict | null) => (
    <div className="flex flex-wrap gap-1">{options.map(([verdict, label]) => <button key={verdict} type="button" disabled={busy} aria-pressed={selected === verdict}
      className={cn(BUTTON, "aria-pressed:bg-background")} onClick={() => void change(job.id, "rate", { ...target, verdict })}>{label}</button>)}</div>
  );
  return (
    <details className="break-words text-ui" data-testid="shift-case">
      <summary className="cursor-pointer py-3">{review.title || "Chat"} · {when(review.at)}</summary>
      <div className="flex flex-col gap-2 whitespace-pre-wrap pb-4 text-muted-foreground">
        <p>{review.evidence}</p>
        <p>Director: {review.suggestion || "No draft"}</p>
        {review.next ? <p>Next request: {review.next}</p> : null}
        {review.reply ? <p>Worker: {review.reply}</p> : null}
        <p>{[review.elapsed != null ? duration(review.elapsed) : null, review.cost != null ? `${money(review.cost)} worker usage` : null].filter(Boolean).join(" · ")}</p>
        <p>What happened?</p>{rate(feedback, review.verdict)}
        {review.trials.map((trial, i) => <div key={i} className="rounded-xl bg-background p-3">
          <p className="mb-2 font-medium text-foreground">{i ? "Alternative" : "Original plan"} · {duration(trial.elapsed)} · {money(trial.cost)}</p>{trial.text}
        </div>)}
        {review.trials.length === 2 ? <><p>Which draft would you keep?</p>{rate(choices, review.choice)}</> : <>
          <p className="text-meta">Two private drafts from the same snapshot. No tools or live chats. Uses model allowance separately, even after the shift ends.</p>
          <button type="button" data-testid="shift-replay" className={BUTTON} disabled={busy || !!job.running || job.replaying} onClick={() => void change(job.id, "replay", target)}>
            {job.replaying ? "Comparing…" : review.trials.length ? "Finish comparison" : "Compare drafts"}
          </button>
        </>}
      </div>
    </details>
  );
}

export function SupervisionRow({ job, configure }: { job: DirectorJob; configure: () => void }): JSX.Element {
  const mode = MODES.find(m => m.value === job.policy?.mode)?.label ?? "Watch";
  return (
    <Row testId="job-configure" title="Supervision" chevron disabled={!!job.running || job.replaying} onClick={configure}
      subtitle={job.policy?.events ? "Checkpoints on" : undefined} trailing={job.policy?.push ? "Coding push" : mode} />
  );
}

export function Supervision({ job }: { job: DirectorJob }): JSX.Element | null {
  const director = useDirector();
  const { policy, shift } = job;
  if (!policy || !shift) return null;
  const rated = shift.cases.filter(c => c.verdict);
  return (
    <section className="flex flex-col gap-3">
      {shift.board?.length ? <div className="divide-y divide-hairline rounded-xl bg-card px-4" data-testid="push-board">
        {shift.board.map(row => {
          const lane = policy.push?.find(l => l.path === row.path);
          return <button key={row.path} type="button" disabled={!director} onClick={() => director?.openChat(row.path)} className="pressable block min-h-11 w-full py-3 text-left">
            <span className="flex flex-wrap items-baseline justify-between gap-x-2 text-ui">
              <span className="min-w-0 truncate font-medium">{row.title || "Worker"}</span>
              <span className={cn("text-note", row.state === "passed" ? "text-success" : row.state === "failed" ? "text-danger" : row.state === "decision" ? "text-warning" : "text-muted-foreground")}>{PROGRESS[row.state]}</span>
            </span>
            <span className="block break-all font-mono text-meta text-tertiary">{lane?.integration ? "Run last · " : ""}{lane?.check}</span>
          </button>;
        })}
      </div> : null}
      <div className="flex flex-col gap-1 break-words rounded-xl bg-card px-4 py-3 text-note tabular-nums text-muted-foreground">
        <p className="text-row text-foreground">{policy.project || "All watched chats"}</p>
        <p>{money(Math.max(0, job.cost - shift.base - shift.comparisons) + shift.workers)}{policy.budget ? ` of $${(policy.budget / 100).toFixed(2)}` : ""} estimated{policy.deadline ? ` · until ${when(policy.deadline)}` : ""}</p>
        <p>{policy.moves.length ? `${shift.actions.length}/${policy.limit} actions · ${policy.moves.join(", ")}` : "Reports and drafts only"}</p>
        {shift.actions.map(a => <button type="button" key={a.at} disabled={!a.path || !director} onClick={() => director?.openChat(a.path)} className="min-h-11 text-left text-primary-text">{when(a.at)} · {a.action} · {a.result}</button>)}
      </div>
      {shift.cases.length ? <>
        <SectionLabel>Reviews{rated.length ? ` · ${rated.filter(c => c.verdict === "kept").length}/${rated.length} kept` : ""}</SectionLabel>
        <div className="divide-y divide-hairline rounded-xl bg-card px-4">
          {shift.cases.map(review => <Evidence key={`${review.at}:${review.path}`} review={review} job={job} />)}
        </div>
      </> : null}
    </section>
  );
}
