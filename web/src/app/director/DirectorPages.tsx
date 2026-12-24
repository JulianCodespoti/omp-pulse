/**
 * Director's side of the drawer: the rules it works by, how they changed, and
 * what came of the messages it wrote.
 */
import { BookmarkIcon, HistoryIcon, PencilLineIcon, PlusIcon } from "lucide-react";
import { useState, type JSX, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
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
import { FATE_LABEL } from "./DraftCard";
import { RuleGrounds, SuggestionActions } from "./MemoryCard";
import { RuleSheet } from "./RuleSheet";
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
          <section className="flex flex-col gap-2">
            <SectionLabel>Should Director remember these?</SectionLabel>
            {waiting.map((rule) => (
              <div key={rule.id} data-testid="rule-suggestion" className="flex flex-col gap-2 rounded-xl bg-surface-1 px-3.5 py-3 ring-1 ring-inset ring-border-subtle">
                <p className="break-words text-ui text-foreground">{rule.text}</p>
                <RuleGrounds rule={rule} />
                {rule.why ? <p className="text-meta text-muted-foreground">{rule.why}</p> : null}
                <SuggestionActions rule={rule} onEdit={() => setOpen(rule)} />
              </div>
            ))}
          </section>
        ) : null}
        {empty ? (
          <EmptyState
            testId="director-rules-empty"
            icon={<BookmarkIcon />}
            title="Nothing remembered yet"
            description="Tell Director to remember something, or correct a draft and it will suggest what to learn from it."
            action={{ label: "Add a rule", onClick: add }}
          />
        ) : null}
        {KINDS.map((kind) => {
          const of = inForce.filter((rule) => rule.kind === kind);
          return of.length > 0 ? (
            <RowGroup key={kind} title={KIND_LABEL[kind]}>
              {of.map((rule) => (
                <Row key={rule.id} data-testid="rule-row" title={<span className="line-clamp-none">{rule.text}</span>} subtitle={rule.when ? `When: ${rule.when}` : undefined} chevron onClick={() => setOpen(rule)} />
              ))}
            </RowGroup>
          ) : null;
        })}
        {empty ? null : <div className="flex flex-col items-start gap-2">
          <Button data-testid="rule-add" onClick={add}>
            <PlusIcon aria-hidden className="size-4" />
            Add a rule
          </Button>
          {inForce.length > 0 ? (
            <p className="text-meta text-muted-foreground">
              Director reads these before every reply, in every conversation.
              {used > limit * 0.7 ? ` They take ${Math.round((used / limit) * 100)}% of the room there is.` : ""}
            </p>
          ) : null}
        </div>}
      </Page>
      {open ? <RuleSheet rule={open === "new" ? undefined : open} memory={memory.data} onClose={() => setOpen(null)} /> : null}
    </>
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
        <ol className="flex flex-col gap-4">
          {changes.map((version) => {
            const before = versionBefore(memory.data, version.id, version.seq);
            const newest = memory.data?.rules.some((rule) => rule.seq === version.seq);
            const gone = version.state === "removed" || version.state === "dismissed";
            return (
              <li key={version.seq} data-testid="memory-change" className="flex items-start gap-3">
                <div className="min-w-0 flex-1">
                  <p className="text-meta text-muted-foreground">{changeVerb(version, before)} · {relativeTime(version.changed)}</p>
                  {before && before.text !== version.text ? <p className="break-words text-ui text-muted-foreground line-through">{before.text}</p> : null}
                  <p className={cn("break-words text-ui", gone ? "text-muted-foreground" : "text-foreground")}>{version.text}</p>
                  {before && (before.when ?? "") !== (version.when ?? "") ? <p className="break-words text-meta text-muted-foreground">Now applies: {version.when || "always"}</p> : null}
                </div>
                {newest ? (
                  <Button size="sm" data-testid="memory-undo" disabled={busy} onClick={() => { haptic("light"); void change(undoChange(memory.data, version)); }}>Undo</Button>
                ) : null}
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
  return (
    <Page testId="director-drafts" read={read}>
      {drafts.length === 0 ? (
        <EmptyState icon={<PencilLineIcon />} title="No drafts yet" description="Ask Director what to say next in a chat. What you do with its answer is counted here." />
      ) : (
        <>
          <div data-testid="director-score">
            {score.asked > 0 ? (
              <p className="text-title font-semibold tabular-nums text-foreground">{score.first} of {score.asked} sent as first written</p>
            ) : (
              <p className="text-title font-semibold text-foreground">None sent yet</p>
            )}
            <p className="text-meta text-muted-foreground">Counted from what was really sent in each chat, over the last {drafts.length} {drafts.length === 1 ? "draft" : "drafts"}.</p>
          </div>
          <div className="flex flex-col gap-3">{drafts.map((draft) => <DraftRow key={draft.id} draft={draft} />)}</div>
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
    <article data-testid="draft-row" data-fate={fate} className="overflow-hidden rounded-xl bg-surface-1 ring-1 ring-inset ring-border-subtle">
      <button type="button" aria-expanded={open} onClick={() => setOpen((is) => !is)} className="flex w-full flex-col gap-1 px-3.5 py-3 text-left active:bg-surface-2">
        <span className="flex w-full items-baseline gap-2 text-meta text-muted-foreground">
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">{draft.title || "Chat"}</span>
          <span className="shrink-0">{fate === "waiting" ? "Waiting for you" : FATE_LABEL[fate]} · {relativeTime(draft.at)}</span>
        </span>
        <span className={cn("whitespace-pre-wrap break-words text-ui text-foreground", !open && "line-clamp-3")}>{draft.text}</span>
      </button>
      {open ? (
        <div className="flex flex-col gap-3 border-t border-hairline px-3.5 py-3">
          {sent ? <Said label="You sent">{sent}</Said> : null}
          {reply ? <Said label="The agent ended with">{reply}</Said> : null}
          {next ? <Said label="Then you said">{next}</Said> : null}
          <Button size="sm" className="self-start" onClick={() => director?.openChat(draft.session)}>Open chat</Button>
        </div>
      ) : null}
    </article>
  );
}

function Said({ label, children }: { label: string; children: string }): JSX.Element {
  return (
    <div>
      <p className="text-meta font-medium text-muted-foreground">{label}</p>
      <p className="whitespace-pre-wrap break-words text-ui text-foreground">{children}</p>
    </div>
  );
}
