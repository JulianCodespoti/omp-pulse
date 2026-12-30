/** A chat job's permissions belong to the person using the phone, not to
 * Director or to a chat it reads. Keep them next to the evidence of each use. */
import { useState, type JSX } from "react";

import { formatCost } from "@/domain/usage-meter";
import { cn } from "@/lib/utils";
import { Segmented } from "../ui/Segmented";
import { BottomSheet, SectionLabel } from "../ui/Sheet";
import { useDirector } from "./DirectorScope";
import { useJobChange, useJobProjects, type Checkpoint, type DirectorJob, type Mode, type Move, type Policy, type Verdict } from "./jobs";

const MODES = [
  { value: "watch", label: "Watch" },
  { value: "supervise", label: "Supervise" },
  { value: "manage", label: "Manage" },
] as const;
const MOVES: { key: Move; label: string; manage?: boolean }[] = [
  { key: "verify", label: "Ask for proof against the original request" },
  { key: "redirect", label: "Redirect work to the original goal" },
  { key: "alternative", label: "Request a rough alternative" },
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
  const projects = useJobProjects();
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
  const active = policy.mode !== "watch";
  const allowed = (move: Move) => policy.moves.includes(move);
  const select = (mode: Mode) => {
    // Switching away revokes, rather than hides, more powerful permissions.
    const moves = policy.moves.filter(key => mode === "manage" || (mode === "supervise" && key !== "launch" && key !== "model"));
    update({ mode, moves, limit: mode === "watch" ? 0 : policy.limit || 1 });
  };
  const cents = Math.round(Number(budget) * 100);
  const end = deadline ? new Date(deadline).getTime() : 0;
  const invalid = !title.trim() || !task.trim() || minutes < 5 || minutes > 10080 || !Number.isInteger(minutes)
    || (budget !== "" && !(cents > 0)) || (deadline !== "" && !(end > Date.now()))
    || (active && (!policy.project.trim() || !cents || !end || policy.limit < 1 || policy.limit > 12 || !Number.isInteger(policy.limit) || !policy.moves.length))
    || (allowed("launch") && !policy.brief.trim()) || (allowed("model") && !policy.model.includes("/"));
  const save = async () => {
    if (invalid || busy) return;
    const saved = await change(job?.id ?? "", job ? "change" : "create", {
      title, task,
      // Editing an existing job must preserve its days, hours and named chats.
      ...(job ? { revision } : { schedule: { every: minutes }, watch: { kind: "chats", of: [] } }),
      policy: { ...policy, project: policy.project.trim(), deadline: end, budget: cents,
        model: allowed("model") ? policy.model.trim() : "", brief: allowed("launch") ? policy.brief.trim() : "" },
    });
    if (saved) onClose();
  };
  return (
    <BottomSheet open title={job ? "Supervision" : "New chat job"} testId="shift-editor" onOpenChange={open => { if (!open) onClose(); }}
      footer={<button type="button" data-testid="shift-save" disabled={busy || invalid} className={cn(BUTTON, "w-full bg-card")} onClick={() => void save()}>
        {busy ? "Saving…" : job?.shift ? "Replace shift" : active ? "Allow selected actions" : "Save watch"}
      </button>}>
      <div className="director-sheet flex flex-col gap-4 pb-4">
        <Segmented<Mode> aria-label="Supervision" testId="shift-mode" options={MODES} value={policy.mode} onChange={select} />
        <p className="text-ui text-muted-foreground">{active ? "Only the actions you tick. Director can’t answer approvals or write its own instructions to a worker." : "Director reports gaps and drafts replies. You decide what to send."}</p>
        <label className={LABEL}>Job name<input className={FIELD} value={title} maxLength={60} onChange={e => setTitle(e.target.value)} /></label>
        <label className={LABEL}>What should be ready?<textarea rows={2} className={cn(FIELD, "field-sizing-content resize-none")} value={task} maxLength={4000} onChange={e => setTask(e.target.value)} /></label>
        <label className={LABEL}>Project on this computer
          <input data-testid="shift-project" className={FIELD} placeholder={active ? "Full folder path" : "All watched chats"} list="shift-folders" value={policy.project} onChange={e => update({ project: e.target.value })} />
          <datalist id="shift-folders">{projects.map(path => <option key={path} value={path} />)}</datalist>
        </label>
        {active ? <section>
          <SectionLabel>Allowed actions</SectionLabel>
          {MOVES.filter(m => !m.manage || policy.mode === "manage").map(({ key, label }) => (
            <label className={ROW} key={key}><input className="size-5 shrink-0 accent-primary" type="checkbox" checked={allowed(key)} data-testid={`move-${key}`}
              onChange={e => update({ moves: e.target.checked ? [...policy.moves, key] : policy.moves.filter(move => move !== key) })} />{label}</label>
          ))}
          {allowed("launch") ? <label className={LABEL}>Exact first task<textarea className={FIELD} maxLength={2000} value={policy.brief} onChange={e => update({ brief: e.target.value })} /></label> : null}
          {allowed("model") ? <label className={LABEL}>Model for new or idle workers<input className={FIELD} placeholder="provider/id" value={policy.model} onChange={e => update({ model: e.target.value })} /></label> : null}
          <label className={LABEL}>Maximum actions (1–12)<input type="number" data-testid="shift-limit" min={1} max={12} className={FIELD} value={policy.limit || ""} onChange={e => update({ limit: Number(e.target.value) })} /></label>
          <p className="mt-2 text-meta text-muted-foreground">One action per review and human request. Workers keep their own tools and permissions, including in a worktree.</p>
        </section> : null}
        <label className={LABEL}>Extra instructions (guidance, not enforced)<textarea rows={2} className={FIELD} maxLength={600} placeholder="Leave the design for me to approve" value={policy.restrictions} onChange={e => update({ restrictions: e.target.value })} /></label>
        <label className={LABEL}>Budget in USD{active ? "" : " (optional)"}<input type="number" data-testid="shift-budget" inputMode="decimal" min="0.01" step="0.01" className={FIELD} value={budget} onChange={e => setBudget(e.target.value)} /></label>
        <label className={LABEL}>Deadline on this phone{active ? "" : " (optional)"}<input className={FIELD} data-testid="shift-end" type="datetime-local" value={deadline} onChange={e => setDeadline(e.target.value)} /></label>
        <p className="text-meta text-muted-foreground">Limits stop new reviews and actions, not work in progress. Estimates include Director and worker usage after intervention. Costs can go over.</p>
        {job ? <p className="text-ui text-foreground">{job.when} · same chats{job.state === "paused" ? " · stays paused" : ""}</p>
          : <label className={LABEL}>Check every (minutes)<input type="number" className={FIELD} min={5} max={10080} value={minutes || ""} onChange={e => setMinutes(Number(e.target.value))} /></label>}
        {interval ? <label className={ROW}><input className="size-5 shrink-0 accent-primary" type="checkbox" checked={policy.events} onChange={e => update({ events: e.target.checked })} />Also check plans, first results, blockers and finishes as they happen</label> : null}
        <p className="text-meta text-muted-foreground">Keeps the last 12 local reviews, including excerpts from chats. {job?.shift ? "Replacing this shift resets its limits and clears its reviews and actions." : ""}</p>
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

export function Supervision({ job, configure }: { job: DirectorJob; configure: () => void }): JSX.Element {
  const director = useDirector();
  const { policy, shift } = job;
  const mode = MODES.find(m => m.value === policy?.mode)?.label ?? "Watch";
  const rated = shift?.cases.filter(c => c.verdict) ?? [];
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <h3 className="font-medium">{mode}{policy?.events ? " · checkpoints on" : ""}</h3>
        <button type="button" className={BUTTON} data-testid="job-configure" disabled={!!job.running || job.replaying} onClick={configure}>{shift ? "Edit shift" : "Set up supervision"}</button>
      </div>
      {policy && shift ? <>
        <div className="flex flex-col gap-1 break-words rounded-xl bg-card px-4 py-3 text-ui tabular-nums text-muted-foreground">
          <p>{policy.project || "All watched chats"}</p>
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
      </> : null}
    </section>
  );
}
