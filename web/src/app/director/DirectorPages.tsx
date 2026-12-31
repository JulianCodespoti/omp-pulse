/**
 * Director's side of the drawer: the rules it works by, how they changed, and
 * what came of the messages it wrote.
 */
import { ArrowUpRightIcon, BookmarkIcon, ChevronDownIcon, Clock3Icon, HistoryIcon, PencilLineIcon, PlusIcon, Settings2Icon, Undo2Icon, XIcon } from "lucide-react";
import { useState, type JSX } from "react";

import { cn } from "@/lib/utils";
import { haptic } from "@/platform/haptic";
import { relativeTime } from "../session-format";
import { EmptyState } from "../ui/EmptyState";
import { IconAction } from "../ui/IconAction";
import { Row, RowGroup, SwitchRow } from "../ui/Row";
import { BottomSheet } from "../ui/Sheet";
import { EventRow, Meter, Page, Toolbar, type PageProps } from "./DirectorPage";
import { useDirector } from "./DirectorScope";
import { FATE } from "./DraftCard";
import { Suggestion } from "./MemoryCard";
import { RuleSheet } from "./RuleSheet";
import { jobStanding, useDirectorJobs, useJobChange, type DirectorJob } from "./jobs";
import {
  changeVerb,
  KIND_LABEL,
  scopeLabel,
  undoChange,
  useDirectorDrafts,
  useDirectorMemory,
  useMemoryChange,
  versionBefore,
  type DirectorDraft,
  type DirectorRule,
  type RuleKind,
} from "./knowledge";

const KINDS: readonly RuleKind[] = ["prompting", "you", "fact"];

function WeeklyReview({ job }: { job?: DirectorJob }): JSX.Element {
  const { busy, change } = useJobChange();
  const action = !job ? "review" : job.state === "paused" ? "resume" : "pause";
  const score = job?.lastReview;
  return (
    <RowGroup testId="rule-review" footer="Samples the past week’s messages to suggest rules. Uses your model allowance. You choose what to keep.">
      <SwitchRow title="Weekly review" switchTestId="rule-review-toggle" disabled={busy} checked={action === "pause"}
        subtitle={job ? jobStanding(job, Date.now()) : "Mondays at 09:00"}
        onCheckedChange={() => void change(job?.id ?? "", action)} />
      {score ? (
        <div data-testid="rule-score" className="space-y-1 px-4 py-3 text-note tabular-nums text-muted-foreground">
          <p>{relativeTime(score.at)} · {score.messages} messages{score.partial ? " (limited sample)" : ""} · {score.suggestions} suggested</p>
          <p>Possible repeats: {score.repeats} · Wrong recalls: {score.wrong}</p>
          <p className="text-tertiary">From your messages, not an accuracy score.</p>
        </div>
      ) : null}
      {job?.runs ? <Row title={`${job.runs} ${job.runs === 1 ? "review" : "reviews"}`} subtitle={`${(job.tokens ?? 0).toLocaleString()} tokens`}
        trailing={job.cost > 0 ? `~$${job.cost.toFixed(2)}` : null} /> : null}
    </RowGroup>
  );
}

export function RulesPage({ active, toolbar }: PageProps): JSX.Element {
  const memory = useDirectorMemory(active);
  const jobs = useDirectorJobs(active);
  const review = jobs.data?.jobs.find(job => job.watch?.kind === "review");
  const conflict = (rule: DirectorRule) => review?.lastReview?.checks.find(check => check.id === rule.id && check.seq === rule.seq);
  const [open, setOpen] = useState<DirectorRule | "new" | "settings" | null>(null);
  const rules = memory.data?.rules ?? [];
  const waiting = rules.filter(rule => rule.state === "suggested");
  const inForce = rules.filter(rule => rule.state === "active");
  const { used = 0, limit = 6000, maxRules = 30, sharedChars = 0, syncError } = memory.data ?? {};
  const needsReview = inForce.filter(rule => rule.needsCheck || conflict(rule));
  return (
    <>
      <Page testId="director-rules" read={memory}>
        <Toolbar host={toolbar}>
          <IconAction Icon={Settings2Icon} label="Rule settings" data-testid="rules-configure" onClick={() => setOpen("settings")} />
          <IconAction Icon={PlusIcon} label="Add a rule" tone="accent" data-testid="rule-add" onClick={() => { haptic("light"); setOpen("new"); }} />
        </Toolbar>
        {syncError ? <p role="alert" className="break-words text-ui text-danger">{syncError}</p> : null}
        {needsReview.length > 0 ? (
          <RowGroup title="Needs review">
            {needsReview.map(rule => (
              <Row key={rule.id} testId="rule-check" onClick={() => setOpen(rule)} chevron title={rule.text}
                subtitle={<span className="text-warning">{rule.needsCheck ? "Paused after 90 days" : "Active · possible conflict"} · {scopeLabel(rule)}</span>} />
            ))}
          </RowGroup>
        ) : null}
        {waiting.length > 0 ? (
          <RowGroup title="Suggested">
            {waiting.map(rule => <div key={rule.id} className="px-4 py-3"><Suggestion rule={rule} onEdit={() => setOpen(rule)} /></div>)}
          </RowGroup>
        ) : null}
        {inForce.length === 0 && waiting.length === 0 ? <EmptyState testId="director-rules-empty" icon={<BookmarkIcon />} title="No rules yet" description="Tell Director what to remember." /> : null}
        {KINDS.map(kind => {
          const of = inForce.filter(rule => rule.kind === kind && !needsReview.includes(rule));
          return of.length > 0 ? (
            <RowGroup key={kind} title={KIND_LABEL[kind]}>
              {of.map(rule => <Row key={rule.id} testId="rule-row" onClick={() => setOpen(rule)} chevron title={rule.text} subtitle={scopeLabel(rule)} />)}
            </RowGroup>
          ) : null;
        })}
      </Page>
      {open === "settings" ? (
        <BottomSheet open title="Rule settings" testId="rules-settings" onOpenChange={show => { if (!show) setOpen(null); }}>
          <div className="director-sheet space-y-5 pb-4">
            {jobs.data ? <WeeklyReview job={review} /> : jobs.error ? <p role="alert" className="text-note text-danger">Could not load weekly review.</p> : null}
            <RowGroup title="Usage" testId="rule-budget" footer={`Shared rules add about ${Math.ceil(sharedChars / 4).toLocaleString()} tokens per new chat.`}>
              <Row title="Rules" trailing={`${inForce.length}/${maxRules}`} />
              <div className="space-y-2 px-4 py-3">
                <p className="flex justify-between gap-2 text-row">Characters <span className="tabular-nums text-tertiary">{used.toLocaleString()}/{limit.toLocaleString()}</span></p>
                <Meter value={used} max={limit} />
              </div>
            </RowGroup>
          </div>
        </BottomSheet>
      ) : open ? (
        <RuleSheet rule={open === "new" ? undefined : open} conflict={open === "new" ? undefined : conflict(open)?.quote} memory={memory.data} onClose={() => setOpen(null)} />
      ) : null}
    </>
  );
}

export function HistoryPage({ active }: PageProps): JSX.Element {
  const memory = useDirectorMemory(active);
  const { busy, change } = useMemoryChange();
  const changes = (memory.data?.changes ?? []).toReversed();
  return (
    <Page testId="director-history" read={memory}>
      {changes.length === 0 ? <EmptyState icon={<HistoryIcon />} title="No rule changes yet" /> : (
        <ol aria-label="Rule changes" className="px-1">
          {changes.map(version => {
            const before = versionBefore(memory.data, version.id, version.seq);
            const newest = memory.data?.rules.some(rule => rule.seq === version.seq);
            const gone = version.state === "removed" || version.state === "dismissed";
            const Icon = gone ? XIcon : version.state === "suggested" ? BookmarkIcon : before?.state === "active" ? PencilLineIcon : PlusIcon;
            return (
              <EventRow key={version.seq} testId="memory-change" marker={
                <Icon className={gone ? "text-tertiary" : version.by === "director" ? "text-primary-text" : "text-success"} />
              }>
                <div className="flex items-start gap-2">
                  <details className="group min-w-0 flex-1">
                    <summary className="min-h-11 cursor-pointer list-none rounded-sm [&::-webkit-details-marker]:hidden">
                      <span className="flex flex-wrap items-center gap-x-2 text-note text-tertiary">
                        <span className="text-muted-foreground">{changeVerb(version, before)}</span>
                        <span className="tabular-nums">{relativeTime(version.changed)}</span>
                        <ChevronDownIcon aria-hidden className="size-3.5 group-open:rotate-180" />
                      </span>
                      <span className={cn("mt-1 line-clamp-2 text-row group-open:line-clamp-none", gone && "text-tertiary line-through")}>{version.text}</span>
                      {newest ? <span className="mt-1 block text-meta text-tertiary">{scopeLabel(version)}
                        {before && scopeLabel(before) !== scopeLabel(version) ? ` · Undo: ${scopeLabel(before)}` : null}
                      </span> : null}
                    </summary>
                    <div className="mt-1 space-y-1 text-note text-tertiary">
                      {before && before.text !== version.text ? <p className="line-through">{before.text}</p> : null}
                      <p>{KIND_LABEL[version.kind]}{!newest && ` · ${scopeLabel(version)}`}</p>
                      {version.when || before?.when ? <p>{version.when || "Always"}</p> : null}
                    </div>
                  </details>
                  {newest ? (
                    <IconAction Icon={Undo2Icon} label="Undo" className="-mr-1.5 hover:bg-foreground/5" data-testid="memory-undo" disabled={busy} onClick={() => { haptic("light"); void change(undoChange(memory.data, version)); }} />
                  ) : null}
                </div>
              </EventRow>
            );
          })}
        </ol>
      )}
    </Page>
  );
}

export function DraftsPage({ active }: PageProps): JSX.Element {
  const read = useDirectorDrafts(active);
  const { drafts, score } = read.data ?? { drafts: [], score: { asked: 0, first: 0 } };
  // A replaced draft is in its conversation, above the one that took its place.
  const shown = drafts.filter(draft => draft.outcome?.fate !== "redrafted");
  return (
    <Page testId="director-drafts" read={read}>
      {shown.length === 0 ? <EmptyState icon={<PencilLineIcon />} title="No drafts yet" /> : (
        <>
          {score.asked > 0 ? (
            <div data-testid="director-score" className="flex items-center gap-3 text-note text-muted-foreground">
              <span>Sent on first try</span>
              <div className="min-w-6 flex-1"><Meter value={score.first} max={score.asked} /></div>
              <span className="font-medium tabular-nums text-foreground">{score.first}/{score.asked}</span>
            </div>
          ) : null}
          <RowGroup>
            {shown.map(draft => <DraftRow key={draft.id} draft={draft} />)}
          </RowGroup>
        </>
      )}
    </Page>
  );
}

function DraftRow({ draft }: { draft: DirectorDraft }): JSX.Element {
  const director = useDirector();
  const [open, setOpen] = useState(false);
  const { fate = "waiting", sent, reply, next } = draft.outcome ?? {};
  const dismissed = draft.dismissed && fate !== "sent" && fate !== "reworded";
  const pending = fate === "waiting" || (fate === "other" && draft.open === true);
  const { Icon, label } = dismissed ? { Icon: XIcon, label: "Dismissed" }
    : pending ? { Icon: Clock3Icon, label: "Waiting" } : FATE[fate];
  return (
    <article data-testid="draft-row" data-fate={fate}>
      <Row expanded={open} onClick={() => setOpen(!open)} title={<span className="font-medium">{draft.title || "Chat"}</span>}
        subtitle={<span className="flex items-center gap-1.5">
          <span className={cn("flex items-center gap-1", pending && !dismissed ? "text-warning" : fate === "sent" && "text-success")}>
            <Icon aria-hidden className="size-3.5 shrink-0" />{label}
          </span>
          <span className="tabular-nums">· {relativeTime(draft.at)}</span>
        </span>} />
      {open ? (
        <div className="flex flex-col gap-3 px-4 pb-3 text-ui">
          <p className="select-text whitespace-pre-wrap break-words">{draft.text}</p>
          {sent && sent !== draft.text ? <Said>{sent}</Said> : null}
          {reply ? <p className="whitespace-pre-wrap break-words text-muted-foreground">{reply}</p> : null}
          {next ? <Said>{next}</Said> : null}
          <IconAction Icon={ArrowUpRightIcon} label="Open chat" className="-mr-1.5 self-end" onClick={() => director?.openChat(draft.session)} />
        </div>
      ) : null}
    </article>
  );
}

/** Something the reader said, as their own bubble. */
function Said({ children }: { children: string }): JSX.Element {
  return (
    <p className="ml-auto w-fit max-w-[85%] whitespace-pre-wrap break-words rounded-[calc(1.125rem*var(--radius-scale,1))] rounded-br-md bg-primary-tint px-3.5 py-2 text-foreground">{children}</p>
  );
}
