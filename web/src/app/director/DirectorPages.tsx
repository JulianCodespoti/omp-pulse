/**
 * Director's side of the drawer: the rules it works by, how they changed, and
 * what came of the messages it wrote.
 */
import { ArrowUpRightIcon, BookmarkIcon, CheckIcon, ChevronDownIcon, ChevronRightIcon, Clock3Icon, HistoryIcon, PencilLineIcon, PlusIcon, Undo2Icon, XIcon } from "lucide-react";
import { useState, type JSX } from "react";

import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { haptic } from "@/platform/haptic";
import { relativeTime } from "../session-format";
import { EmptyState } from "../ui/EmptyState";
import { IconAction } from "../ui/IconAction";
import { EventRow, Meter, Page, SectionTitle } from "./DirectorPage";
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

type PageProps = { active: boolean };
const KINDS: readonly RuleKind[] = ["prompting", "you", "fact"];

/** In the drawer's title bar while the rules show. */
export function AddRule(): JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <>
      <IconAction Icon={PlusIcon} label="Add a rule" className="mr-1.5 bg-primary-tint text-primary-text hover:bg-primary-text/25" data-testid="rule-add" onClick={() => { haptic("light"); setOpen(true); }} />
      {open ? <RuleSheet onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function WeeklyReview({ job }: { job?: DirectorJob }): JSX.Element {
  const { busy, change } = useJobChange();
  const action = !job ? "review" : job.state === "paused" ? "resume" : "pause";
  const score = job?.lastReview;
  return (
    <section data-testid="rule-review" className="director-panel flex flex-col gap-3 p-4">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 className="text-row font-medium">Weekly review</h3>
          <p className="text-meta text-tertiary">{job ? jobStanding(job, Date.now()) : "Off · Mondays at 09:00"}</p>
        </div>
        <Switch aria-label="Weekly review" data-testid="rule-review-toggle" disabled={busy} checked={action === "pause"}
          onCheckedChange={() => void change(job?.id ?? "", action)} />
      </div>
      <p className="text-note text-tertiary">Director samples the last seven days of messages to suggest rules. You decide which to keep. Uses your model allowance.</p>
      {score ? (
        <div data-testid="rule-score" className="space-y-1 border-t border-hairline pt-3 text-note tabular-nums text-muted-foreground">
          <p>{relativeTime(score.at)} · {score.messages} messages{score.partial ? " (limited sample)" : ""} · {score.suggestions} suggested</p>
          <p>Possible repeats: {score.repeats} · Wrong recalls: {score.wrong}</p>
          <p className="text-tertiary">Reported in your messages, not an accuracy score.</p>
        </div>
      ) : null}
      {job?.runs ? <p className="text-meta tabular-nums text-tertiary">Total: {(job.tokens ?? 0).toLocaleString()} tokens over {job.runs} {job.runs === 1 ? "run" : "runs"}{job.cost > 0 ? ` · $${job.cost.toFixed(2)} estimated` : ""}</p> : null}
    </section>
  );
}

export function RulesPage({ active }: PageProps): JSX.Element {
  const memory = useDirectorMemory(active);
  const jobs = useDirectorJobs(active);
  const review = jobs.data?.jobs.find((job) => job.watch?.kind === "review");
  const conflict = (rule: DirectorRule) => review?.lastReview?.checks.find((check) => check.id === rule.id && check.seq === rule.seq);
  const [open, setOpen] = useState<DirectorRule | null>(null);
  const rules = memory.data?.rules ?? [];
  const waiting = rules.filter((rule) => rule.state === "suggested");
  const inForce = rules.filter((rule) => rule.state === "active");
  const { used = 0, limit = 6000, maxRules = 30, sharedChars = 0, syncError } = memory.data ?? {};
  const needsReview = inForce.filter((rule) => rule.needsCheck || conflict(rule));
  return (
    <>
      <Page testId="director-rules" read={memory}>
        {syncError ? <p role="alert" className="break-words text-ui text-danger">{syncError}</p> : null}
        {needsReview.length > 0 ? (
          <section>
            <SectionTitle count={needsReview.length}>Needs review</SectionTitle>
            <div className="director-panel divide-y divide-hairline overflow-hidden">
              {needsReview.map((rule) => (
                <button key={rule.id} type="button" data-testid="rule-check" onClick={() => setOpen(rule)} className="director-row block w-full p-4 text-left text-ui font-medium">
                  {rule.text}
                  <span className="mt-1.5 block text-note font-normal text-warning">{scopeLabel(rule)} · {rule.needsCheck ? "Paused after 90 days. Still true?" : `Still active. Possible conflict: “${conflict(rule)?.quote}”`}</span>
                </button>
              ))}
            </div>
          </section>
        ) : null}
        {waiting.length > 0 ? (
          <section>
            <SectionTitle count={waiting.length}>Suggested</SectionTitle>
            <div className="director-panel director-emphasis divide-y divide-hairline px-4 [&>*]:py-4">
              {waiting.map((rule) => <Suggestion key={rule.id} rule={rule} onEdit={() => setOpen(rule)} />)}
            </div>
          </section>
        ) : null}
        {inForce.length === 0 && waiting.length === 0 ? <EmptyState testId="director-rules-empty" icon={<BookmarkIcon />} title="No rules yet" description="Tap + to add a rule or tell Director what to remember." className="director-panel" /> : null}
        {KINDS.map((kind) => {
          const of = inForce.filter((rule) => rule.kind === kind && !needsReview.includes(rule));
          return of.length > 0 ? (
            <section key={kind}>
              <SectionTitle count={of.length}>{KIND_LABEL[kind]}</SectionTitle>
              <div className="director-panel divide-y divide-hairline overflow-hidden">
                {of.map((rule) => (
                  <button key={rule.id} type="button" data-testid="rule-row" onClick={() => setOpen(rule)} className="director-row flex w-full items-center gap-3 p-4 text-left">
                    <span className="min-w-0 flex-1">
                      <span className="block text-ui font-medium leading-snug">{rule.text}</span>
                      <span className="mt-1.5 block text-note text-tertiary">{scopeLabel(rule)}{rule.when ? ` · ${rule.when}` : ""}</span>
                    </span>
                    <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-tertiary" />
                  </button>
                ))}
              </div>
            </section>
          ) : null;
        })}
        <div data-testid="rule-budget" className="space-y-2.5 px-1 text-meta tabular-nums text-tertiary">
          <p>{inForce.length}/{maxRules} rules · {used.toLocaleString()}/{limit.toLocaleString()} characters</p>
          <Meter value={used} max={limit} />
          <p>Shared rules use about {Math.ceil(sharedChars / 4).toLocaleString()} tokens per new omp chat.</p>
        </div>
        {jobs.data ? <WeeklyReview job={review} /> : jobs.error ? <p className="text-meta text-danger">Could not load the weekly review.</p> : null}
      </Page>
      {open ? <RuleSheet rule={open} conflict={conflict(open)?.quote} memory={memory.data} onClose={() => setOpen(null)} /> : null}
    </>
  );
}

export function HistoryPage({ active }: PageProps): JSX.Element {
  const memory = useDirectorMemory(active);
  const { busy, change } = useMemoryChange();
  const changes = (memory.data?.changes ?? []).toReversed();
  return (
    <Page testId="director-history" read={memory}>
      {changes.length === 0 ? <EmptyState className="director-panel" icon={<HistoryIcon />} title="No rule changes yet" /> : (
        <ol aria-label="Rule changes" className="px-1">
          {changes.map((version) => {
            const before = versionBefore(memory.data, version.id, version.seq);
            const newest = memory.data?.rules.some((rule) => rule.seq === version.seq);
            const gone = version.state === "removed" || version.state === "dismissed";
            const Icon = gone ? XIcon : version.state === "suggested" ? BookmarkIcon : before && before.state === "active" ? PencilLineIcon : PlusIcon;
            const verb = changeVerb(version, before);
            return (
              <EventRow key={version.seq} testId="memory-change" marker={
                <Icon className={gone ? "text-tertiary" : version.by === "director" ? "text-primary-text" : "text-success"} />
              }>
                <div className="flex min-h-8 items-center gap-2">
                  <span className="text-ui font-semibold">{verb}</span>
                  <span className="text-meta tabular-nums text-tertiary">{relativeTime(version.changed)}</span>
                  {newest ? (
                    <IconAction Icon={Undo2Icon} label="Undo" className="ml-auto hover:bg-foreground/5" data-testid="memory-undo" disabled={busy} onClick={() => { haptic("light"); void change(undoChange(memory.data, version)); }} />
                  ) : null}
                </div>
                {before && before.text !== version.text ? <p className="mb-1 text-note text-tertiary line-through">{before.text}</p> : null}
                <p className={cn("text-ui", gone ? "text-tertiary line-through" : "text-foreground")}>{version.text}</p>
                <p className="mt-1.5 text-meta text-tertiary">{KIND_LABEL[version.kind]} · {scopeLabel(version)}</p>
                {before && (before.when ?? "") !== (version.when ?? "") ? <p className="mt-0.5 text-note text-muted-foreground">{version.when || "Always"}</p> : null}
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
  const shown = drafts.filter((draft) => draft.outcome?.fate !== "redrafted");
  return (
    <Page testId="director-drafts" read={read}>
      {shown.length === 0 ? <EmptyState icon={<PencilLineIcon />} title="No drafts yet" className="director-panel" description="Ask Director to draft a message for one of your chats." /> : (
        <>
          {score.asked > 0 ? (
            <div data-testid="director-score" className="director-panel director-emphasis flex items-center gap-4 p-4">
              <span className="relative grid size-14 shrink-0 place-items-center text-primary-text">
                <svg viewBox="0 0 40 40" aria-hidden className="absolute inset-0 -rotate-90 fill-none stroke-current" strokeWidth="3">
                  <circle cx="20" cy="20" r="18" opacity=".16" />
                  <circle cx="20" cy="20" r="18" pathLength="1" strokeDasharray={`${score.first / score.asked} 1`} />
                </svg>
                <CheckIcon className="size-5" aria-hidden />
              </span>
              <div>
                <p className="text-large-title font-semibold tracking-tight tabular-nums">{score.first}<span className="text-tertiary">/{score.asked}</span></p>
                <p className="text-note text-muted-foreground">Sent on the first try</p>
              </div>
            </div>
          ) : null}
          <section>
            <SectionTitle count={shown.length}>Recent drafts</SectionTitle>
            <div className="space-y-3">{shown.map((draft) => <DraftRow key={draft.id} draft={draft} />)}</div>
          </section>
        </>
      )}
    </Page>
  );
}

function DraftRow({ draft }: { draft: DirectorDraft }): JSX.Element {
  const director = useDirector();
  const [open, setOpen] = useState(false);
  const { fate = "waiting", sent, reply, next } = draft.outcome ?? {};
  const waits = fate === "waiting" || (fate === "other" && draft.open === true);
  const { Icon, label } = waits ? { Icon: Clock3Icon, label: "Waiting for you" } : FATE[fate];
  return (
    <article data-testid="draft-row" data-fate={fate} className="director-panel overflow-hidden">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="director-row flex min-h-11 w-full flex-col gap-2 p-4 text-left">
        <span className="flex w-full items-center gap-2 text-meta tabular-nums text-tertiary">
          <span className={cn("mr-auto flex items-center gap-1.5 font-medium", waits ? "text-warning" : fate === "sent" ? "text-success" : "text-muted-foreground")}>
            <Icon aria-hidden className="size-4 shrink-0" />{label}
          </span>
          {relativeTime(draft.at)}
          <ChevronDownIcon aria-hidden className={cn("size-4 shrink-0 motion-safe:transition-transform", open && "rotate-180")} />
        </span>
        <span className="text-row font-medium">{draft.title || "Chat"}</span>
        <span className={cn("w-full whitespace-pre-wrap text-ui leading-relaxed text-muted-foreground", !open && "line-clamp-3")}>{draft.text}</span>
      </button>
      {open ? (
        // How it went on, as the chat itself would show it.
        <div className="mx-4 flex flex-col gap-3 border-t border-hairline py-4 text-ui">
          {sent && sent !== draft.text ? <Said>{sent}</Said> : null}
          {reply ? <p className="whitespace-pre-wrap break-words text-muted-foreground">{reply}</p> : null}
          {next ? <Said>{next}</Said> : null}
          <IconAction Icon={ArrowUpRightIcon} label="Open chat" className="-mb-1.5 -mr-1.5 self-end" onClick={() => director?.openChat(draft.session)} />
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
