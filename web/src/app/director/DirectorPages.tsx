/**
 * Director's side of the drawer: the rules it works by, how they changed, and
 * what came of the messages it wrote.
 */
import { ArrowUpRightIcon, BookmarkIcon, HistoryIcon, PencilLineIcon, PlusIcon, Undo2Icon, XIcon } from "lucide-react";
import { useState, type JSX } from "react";

import { cn } from "@/lib/utils";
import { haptic } from "@/platform/haptic";
import { relativeTime } from "../session-format";
import { EmptyState } from "../ui/EmptyState";
import { IconAction } from "../ui/IconAction";
import { SectionLabel } from "../ui/Sheet";
import { Page } from "./DirectorPage";
import { useDirector } from "./DirectorScope";
import { FateMark } from "./DraftCard";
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
      <IconAction Icon={PlusIcon} label="Add a rule" className="mr-1.5 text-muted-foreground" data-testid="rule-add" onClick={() => { haptic("light"); setOpen(true); }} />
      {open ? <RuleSheet onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function WeeklyReview({ job }: { job?: DirectorJob }): JSX.Element {
  const { busy, change } = useJobChange();
  const action = !job ? "review" : job.state === "paused" ? "resume" : "pause";
  const score = job?.lastReview;
  return (
    <section data-testid="rule-review" className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 className="text-ui text-foreground">Weekly review</h3>
          <p className="text-meta text-tertiary">{job ? jobStanding(job, Date.now()) : "Off · Mondays at 09:00"}</p>
        </div>
        <button type="button" data-testid="rule-review-toggle" disabled={busy} className="min-h-11 shrink-0 px-2 text-ui text-foreground disabled:opacity-50" onClick={() => void change(job?.id ?? "", action)}>
          {!job ? "Turn on" : action === "pause" ? "Pause" : "Resume"}
        </button>
      </div>
      <p className="text-meta text-muted-foreground">Director’s model checks a sample of your messages from the last seven days. It can suggest rules, never approve them. Uses model allowance.</p>
      {score ? (
        <div data-testid="rule-score" className="mt-1 text-meta tabular-nums text-muted-foreground">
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
            <SectionLabel>Check these</SectionLabel>
            {needsReview.map((rule) => (
              <button key={rule.id} type="button" data-testid="rule-check" onClick={() => setOpen(rule)} className="block min-h-11 w-full break-words py-2 text-left text-ui text-foreground">
                {rule.text}
                <span className="mt-0.5 block text-meta text-muted-foreground">{scopeLabel(rule)} · {rule.needsCheck ? "Paused after 90 days. Still true?" : `Still active. Possible conflict: “${conflict(rule)?.quote}”`}</span>
              </button>
            ))}
          </section>
        ) : null}
        {waiting.length > 0 ? (
          <section>
            <SectionLabel>Suggested</SectionLabel>
            <div className="divide-y divide-hairline rounded-xl bg-card px-4 [&>*]:py-3.5">
              {waiting.map((rule) => <Suggestion key={rule.id} rule={rule} onEdit={() => setOpen(rule)} />)}
            </div>
          </section>
        ) : null}
        {inForce.length === 0 && waiting.length === 0 ? <EmptyState testId="director-rules-empty" icon={<BookmarkIcon />} title="No rules yet" /> : null}
        {KINDS.map((kind) => {
          const of = inForce.filter((rule) => rule.kind === kind && !needsReview.includes(rule));
          return of.length > 0 ? (
            <section key={kind}>
              <SectionLabel>{KIND_LABEL[kind]}</SectionLabel>
              <div className="divide-y divide-hairline rounded-xl bg-card px-4">
                {of.map((rule) => (
                  <button key={rule.id} type="button" data-testid="rule-row" onClick={() => setOpen(rule)} className="block min-h-11 w-full break-words py-3.5 text-left text-ui text-foreground outline-none active:opacity-70 focus-visible:ring-2 focus-visible:ring-ring">
                    {rule.text}
                    <span className="mt-0.5 block text-meta text-tertiary">{scopeLabel(rule)}{rule.when ? ` · ${rule.when}` : ""}</span>
                  </button>
                ))}
              </div>
            </section>
          ) : null;
        })}
        <div data-testid="rule-budget" className="px-4 text-meta tabular-nums text-tertiary">
          <p>{inForce.length}/{maxRules} rules · {used.toLocaleString()}/{limit.toLocaleString()} characters</p>
          <p>Shared in every new omp chat: ~{Math.ceil(sharedChars / 4).toLocaleString()} tokens of rule text.</p>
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
      {changes.length === 0 ? <EmptyState icon={<HistoryIcon />} title="No changes yet" /> : (
        <ol className="-mt-3 divide-y divide-hairline">
          {changes.map((version) => {
            const before = versionBefore(memory.data, version.id, version.seq);
            const newest = memory.data?.rules.some((rule) => rule.seq === version.seq);
            const gone = version.state === "removed" || version.state === "dismissed";
            const Icon = gone ? XIcon : version.state === "suggested" ? BookmarkIcon : before && before.state === "active" ? PencilLineIcon : PlusIcon;
            const verb = changeVerb(version, before);
            return (
              <li key={version.seq} data-testid="memory-change" className="flex items-start gap-3 py-3.5">
                {/* Director's own changes stand out from yours. */}
                <span role="img" aria-label={verb} title={verb} className={cn("mt-0.5 shrink-0", version.by === "director" ? "text-primary-text" : "text-tertiary")}>
                  <Icon aria-hidden className="size-4" strokeWidth={1.75} />
                </span>
                <div className="min-w-0 flex-1">
                  {before && before.text !== version.text ? <p className="break-words text-ui text-tertiary line-through">{before.text}</p> : null}
                  <p className={cn("break-words text-ui", gone ? "text-tertiary line-through" : "text-foreground")}>{version.text}</p>
                  <p className="mt-0.5 break-words text-meta text-tertiary">{scopeLabel(version)}</p>
                  {before && (before.when ?? "") !== (version.when ?? "") ? <p className="mt-0.5 break-words text-meta text-tertiary">{version.when || "Always"}</p> : null}
                </div>
                <span className="pt-0.5 text-meta tabular-nums text-tertiary">{relativeTime(version.changed)}</span>
                {newest ? (
                  <IconAction Icon={Undo2Icon} label="Undo" className="-my-1.5 -mr-1.5" data-testid="memory-undo" disabled={busy} onClick={() => { haptic("light"); void change(undoChange(memory.data, version)); }} />
                ) : <span aria-hidden className="-mr-1.5 w-8 shrink-0" />}
              </li>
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
      {shown.length === 0 ? <EmptyState icon={<PencilLineIcon />} title="No drafts yet" /> : (
        <>
          {score.asked > 0 ? (
            <p data-testid="director-score" className="flex items-baseline gap-2 tabular-nums text-tertiary">
              <span className="text-[2.75rem] font-medium leading-none tracking-tight">
                <span className="text-primary-text">{score.first}</span>/{score.asked}
              </span>
              <span className="text-ui">first try</span>
            </p>
          ) : null}
          <div className="-mt-3 divide-y divide-hairline">{shown.map((draft) => <DraftRow key={draft.id} draft={draft} />)}</div>
        </>
      )}
    </Page>
  );
}

function DraftRow({ draft }: { draft: DirectorDraft }): JSX.Element {
  const director = useDirector();
  const [open, setOpen] = useState(false);
  const { fate = "waiting", sent, reply, next } = draft.outcome ?? {};
  const waits = fate === "waiting" || (fate === "other" && draft.open);
  return (
    <article data-testid="draft-row" data-fate={fate} className="py-3.5">
      <button type="button" aria-expanded={open} onClick={() => setOpen((is) => !is)} className="flex min-h-11 w-full flex-col justify-center gap-1 rounded-sm text-left outline-none active:opacity-70 focus-visible:ring-2 focus-visible:ring-ring">
        <span className="flex w-full items-center gap-3 text-meta text-tertiary">
          <span className="min-w-0 flex-1 truncate">{draft.title || "Chat"} · {relativeTime(draft.at)}</span>
          {waits ? <span role="img" aria-label="Waiting for you" title="Waiting for you" className="mx-1 size-2 rounded-full bg-warning" /> : <FateMark fate={fate} />}
        </span>
        <span className={cn("whitespace-pre-wrap break-words text-ui", !waits && (fate === "unused" || fate === "other") ? "text-tertiary" : "text-foreground", !open && "line-clamp-2")}>{draft.text}</span>
      </button>
      {open ? (
        // How it went on, as the chat itself would show it.
        <div className="mt-3 flex flex-col gap-2.5 text-ui">
          {sent ? <Said>{sent}</Said> : null}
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
    <p className="ml-auto w-fit max-w-[85%] whitespace-pre-wrap break-words rounded-[calc(1.125rem*var(--radius-scale,1))] rounded-br-md bg-surface-1 px-3.5 py-2 text-foreground">{children}</p>
  );
}
