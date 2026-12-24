/**
 * Director's side of the drawer: the rules it works by, how they changed, and
 * what came of the messages it wrote.
 */
import { BookmarkIcon, CheckIcon, HistoryIcon, PencilLineIcon, PlusIcon } from "lucide-react";
import { useState, type JSX, type ReactNode } from "react";

import { ScrollArea } from "@/components/ui/scroll-area";
import { cn } from "@/lib/utils";
import { haptic } from "@/platform/haptic";
import { relativeTime } from "../session-format";
import { EmptyState } from "../ui/EmptyState";
import { Notice } from "../ui/Notice";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { Row, RowGroup, RowSkeleton } from "../ui/Row";
import { SectionLabel } from "../ui/Sheet";
import { useDirector } from "./DirectorScope";
import { dotInkStyle } from "./director-state";
import { FATE_LABEL } from "./DraftCard";
import { SuggestionActions } from "./MemoryCard";
import { RuleSheet } from "./RuleSheet";
import { TextAction } from "./TextAction";
import {
  changeVerb,
  KIND_LABEL,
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

/** The page's frame, and the two things a page can be before it has its data. */
function Page({ testId, read, children }: {
  testId: string;
  read: { data: unknown; error: unknown; reload: () => void };
  children: ReactNode;
}): JSX.Element {
  return (
    <ScrollArea data-testid={testId} className="min-h-0 flex-1">
      <div className="flex flex-col gap-5 px-4 pb-6 pt-4">
        {read.data !== undefined ? children
          : read.error ? (
            <Notice tone="danger" action={{ label: "Try again", onClick: read.reload }}>{humanizeDaemonError(read.error)}</Notice>
          ) : (
            <div className="-mx-4"><RowSkeleton subtitle /><RowSkeleton subtitle /><RowSkeleton subtitle /></div>
          )}
      </div>
    </ScrollArea>
  );
}

export function RulesPage({ active }: PageProps): JSX.Element {
  const memory = useDirectorMemory(active);
  const [open, setOpen] = useState<DirectorRule | "new" | null>(null);
  const rules = memory.data?.rules ?? [];
  const waiting = rules.filter((rule) => rule.state === "suggested");
  const inForce = rules.filter((rule) => rule.state === "active");
  const { used = 0, limit = 1 } = memory.data ?? {};
  const add = () => { haptic("light"); setOpen("new"); };
  const empty = inForce.length === 0 && waiting.length === 0;
  return (
    <>
      <Page testId="director-rules" read={memory}>
        {waiting.length > 0 ? (
          <section>
            <SectionLabel>Suggested</SectionLabel>
            <div className="divide-y divide-hairline">
              {waiting.map((rule) => <Suggestion key={rule.id} rule={rule} onEdit={() => setOpen(rule)} />)}
            </div>
          </section>
        ) : null}
        {empty ? (
          <div className="flex flex-col items-center">
            <EmptyState
              testId="director-rules-empty"
              icon={<BookmarkIcon />}
              title="Nothing remembered yet"
              description="Tell Director to remember something, or correct a draft and it will suggest what to learn from it."
            />
            <TextAction tone="accent" data-testid="rule-add" onClick={add}>Add a rule</TextAction>
          </div>
        ) : null}
        {KINDS.map((kind) => {
          const of = inForce.filter((rule) => rule.kind === kind);
          return of.length > 0 ? (
            <RowGroup key={kind} title={KIND_LABEL[kind]}>
              {of.map((rule) => (
                <Row key={rule.id} data-testid="rule-row" title={<span className="line-clamp-none">{rule.text}</span>} subtitle={rule.when} onClick={() => setOpen(rule)} />
              ))}
            </RowGroup>
          ) : null;
        })}
        {empty ? null : (
          <div className="flex flex-col items-start gap-3">
            <TextAction data-testid="rule-add" onClick={add}>
              <PlusIcon aria-hidden className="size-4" strokeWidth={1.75} />
              Add a rule
            </TextAction>
            {inForce.length > 0 ? (
              <p className="text-meta text-tertiary">
                Director reads these before every reply, in every conversation.
                {used > limit * 0.7 ? ` They take ${Math.round((used / limit) * 100)}% of the room there is.` : ""}
              </p>
            ) : null}
          </div>
        )}
      </Page>
      {open ? <RuleSheet rule={open === "new" ? undefined : open} memory={memory.data} onClose={() => setOpen(null)} /> : null}
    </>
  );
}

/** A rule waiting for a yes, with the reason for it one tap away. */
function Suggestion({ rule, onEdit }: { rule: DirectorRule; onEdit: () => void }): JSX.Element {
  const [why, setWhy] = useState(false);
  return (
    <div data-testid="rule-suggestion" className="flex flex-col gap-1 py-4 first:pt-2">
      <p className="break-words text-ui text-foreground">{rule.text}</p>
      {rule.when ? <p className="break-words text-meta text-tertiary">{rule.when}</p> : null}
      {why ? (
        <div className="mt-1.5 flex flex-col gap-1 text-meta text-muted-foreground">
          {rule.quote ? <p>You said “{rule.quote}”</p> : null}
          {rule.why ? <p>{rule.why}</p> : null}
        </div>
      ) : null}
      <div className="mt-1">
        <SuggestionActions rule={rule} onEdit={onEdit}>
          {rule.quote || rule.why ? <TextAction data-testid="rule-why" aria-expanded={why} className="ml-auto text-tertiary" onClick={() => setWhy((is) => !is)}>{why ? "Hide why" : "Why"}</TextAction> : null}
        </SuggestionActions>
      </div>
    </div>
  );
}

export function HistoryPage({ active }: PageProps): JSX.Element {
  const memory = useDirectorMemory(active);
  const { busy, change } = useMemoryChange();
  const changes = (memory.data?.changes ?? []).toReversed();
  return (
    <Page testId="director-history" read={memory}>
      {changes.length === 0 ? (
        <EmptyState icon={<HistoryIcon />} title="No changes yet" description="Everything Director learns, changes or forgets is listed here, and can be undone." />
      ) : (
        <ol className="-mt-2 divide-y divide-hairline">
          {changes.map((version) => {
            const before = versionBefore(memory.data, version.id, version.seq);
            const newest = memory.data?.rules.some((rule) => rule.seq === version.seq);
            const gone = version.state === "removed" || version.state === "dismissed";
            return (
              <li key={version.seq} data-testid="memory-change" className="flex flex-col gap-0.5 py-3.5">
                <div className="flex min-h-7 items-center gap-5">
                  <p className="min-w-0 flex-1 text-meta text-tertiary">{changeVerb(version, before)} · {relativeTime(version.changed)}</p>
                  {newest ? (
                    <TextAction data-testid="memory-undo" className="text-tertiary" disabled={busy} onClick={() => { haptic("light"); void change(undoChange(memory.data, version)); }}>Undo</TextAction>
                  ) : null}
                </div>
                {before && before.text !== version.text ? <p className="break-words text-ui text-tertiary line-through">{before.text}</p> : null}
                <p className={cn("break-words text-ui", gone ? "text-tertiary line-through" : "text-foreground")}>{version.text}</p>
                {before && (before.when ?? "") !== (version.when ?? "") ? <p className="mt-0.5 break-words text-meta text-tertiary">Now applies: {version.when || "always"}</p> : null}
              </li>
            );
          })}
        </ol>
      )}
    </Page>
  );
}

export function DraftsPage({ active }: PageProps): JSX.Element {
  const director = useDirector();
  const read = useDirectorDrafts(active);
  const { drafts, score } = read.data ?? { drafts: [], score: { asked: 0, first: 0 } };
  return (
    <Page testId="director-drafts" read={read}>
      {drafts.length === 0 ? (
        <EmptyState icon={<PencilLineIcon />} title="No drafts yet" description="Ask Director what to say next in a chat. What you do with its answer is counted here." />
      ) : (
        <>
          <div data-testid="director-score" className="pb-1">
            {score.asked > 0 ? (
              <p className="tabular-nums text-muted-foreground">
                <span className="text-[2.75rem] font-medium leading-none tracking-tight" style={dotInkStyle(director?.accent)}>{score.first}</span>
                <span className="text-ui"> of {score.asked} sent as first written</span>
              </p>
            ) : (
              <p className="text-title text-foreground">None sent yet</p>
            )}
            <p className="mt-2 text-meta text-tertiary">Counted from what you really sent, over the last {drafts.length} {drafts.length === 1 ? "draft" : "drafts"}.</p>
          </div>
          <div className="divide-y divide-hairline border-t border-hairline">{drafts.map((draft) => <DraftRow key={draft.id} draft={draft} />)}</div>
        </>
      )}
    </Page>
  );
}

function DraftRow({ draft }: { draft: DirectorDraft }): JSX.Element {
  const director = useDirector();
  const [open, setOpen] = useState(false);
  const { fate = "waiting", sent, reply, next } = draft.outcome ?? {};
  return (
    <article data-testid="draft-row" data-fate={fate} className="py-3.5">
      <button type="button" aria-expanded={open} onClick={() => setOpen((is) => !is)} className="flex w-full flex-col gap-1 rounded-sm text-left outline-none active:opacity-70 focus-visible:ring-2 focus-visible:ring-ring">
        <span className="flex w-full items-center gap-3 text-meta text-tertiary">
          <span className="min-w-0 flex-1 truncate">{draft.title || "Chat"} · {relativeTime(draft.at)}</span>
          <span className="flex shrink-0 items-center gap-1" style={fate === "sent" ? dotInkStyle(director?.accent) : undefined}>
            {fate === "sent" ? <CheckIcon aria-hidden className="size-3.5" /> : null}
            {fate === "waiting" ? "Waiting for you" : FATE_LABEL[fate]}
          </span>
        </span>
        <span className={cn("whitespace-pre-wrap break-words text-ui", fate === "redrafted" || fate === "unused" ? "text-muted-foreground" : "text-foreground", !open && "line-clamp-2")}>{draft.text}</span>
      </button>
      {open ? (
        <div className="mt-3 flex flex-col items-start gap-3">
          {sent ? <Said label="You sent">{sent}</Said> : null}
          {reply ? <Said label="The agent ended with">{reply}</Said> : null}
          {next ? <Said label="Then you said">{next}</Said> : null}
          <TextAction tone="accent" onClick={() => director?.openChat(draft.session)}>Open chat</TextAction>
        </div>
      ) : null}
    </article>
  );
}

function Said({ label, children }: { label: string; children: string }): JSX.Element {
  return (
    <div>
      <p className="text-meta text-tertiary">{label}</p>
      <p className="whitespace-pre-wrap break-words text-ui text-muted-foreground">{children}</p>
    </div>
  );
}
