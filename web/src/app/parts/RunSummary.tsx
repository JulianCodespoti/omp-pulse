"use client";

import {
  BotIcon,
  BrainIcon,
  ChevronRightIcon,
  FilePenLineIcon,
  FileTextIcon,
  GlobeIcon,
  ImageIcon,
  ListChecksIcon,
  SearchIcon,
  TerminalIcon,
  TriangleAlertIcon,
  WrenchIcon,
  type LucideIcon,
} from "lucide-react";
import { memo, useMemo, useState, type ReactNode } from "react";

import type { UiMessage } from "@/domain/messages";
import { cn } from "@/lib/utils";
import { useAppearance } from "@/platform/appearance";

import { ImagePart } from "./ImagePart";
import { QuickReplies } from "./QuickReplies";
import { Thought } from "./Thought";
import { ToolPart } from "./ToolPart";
import { groupRunSteps, pendingQuickQuestion, summarizeRun, type PendingAsk, type RunKind, type RunStep } from "./run-summary";

const KIND_ICON: Record<RunKind, LucideIcon> = {
  read: FileTextIcon,
  commands: TerminalIcon,
  edited: FilePenLineIcon,
  searched: SearchIcon,
  web: GlobeIcon,
  delegated: BotIcon,
  planned: ListChecksIcon,
  used: WrenchIcon,
  steps: WrenchIcon,
};

/** The quiet line a run folds into: icon, one-line summary, chevron. A tap opens its steps in place. */
function RunRow({ icon: Icon, danger, children, expanded, onToggle, label, testId }: {
  icon: LucideIcon;
  danger?: boolean;
  children: ReactNode;
  expanded: boolean;
  onToggle: () => void;
  label: string;
  testId: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-expanded={expanded}
      onClick={onToggle}
      data-testid={testId}
      className="relative flex min-h-8 w-full min-w-0 items-center gap-2 rounded-lg text-left text-ui text-muted-foreground outline-none transition-colors duration-[var(--dur-fast)] after:absolute after:inset-x-0 after:-inset-y-1.5 after:content-[''] press-bounce focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Icon aria-hidden className={cn("size-4 shrink-0", danger && "text-danger")} />
      {children}
      <ChevronRightIcon aria-hidden className={cn("size-4 shrink-0 text-tertiary transition-transform duration-[var(--dur-disclosure)] ease-in-out", expanded && "rotate-90")} />
    </button>
  );
}

interface StepProps {
  step: RunStep;
  /** This is the newest step of a live run. */
  current: boolean;
  /** The run is still in flight. */
  live: boolean;
  liveMessageId?: string | null;
  sessionPath?: string | null;
  /** A pending quick question renders below the run instead of as a row. */
  hiddenCallId?: string;
  /** The failed call the turn ended on; every other failure in the run is routine. */
  finalFailureId: string | null;
  /** Calls whose screenshots are already in the chat flow. */
  inlineCalls: ReadonlySet<string>;
  /** A passive transcript cannot prove that a missing tool result means interruption. */
  toolResultUnknown?: boolean;
  latestThought?: boolean;
  /** Off inside a work group, whose live title is the one shimmering voice. */
  shimmer: boolean;
}

const EMPTY_INLINE_CALLS: ReadonlySet<string> = new Set();

function sameInlineCalls(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

/**
 * One thought and the calls it led to, flush in strict chronological order:
 * reasoning first, then the calls it issued below it. Keeping the same order
 * live and settled prevents incoming tool calls from inserting above the
 * thought and stops the layout from jumping when a step settles.
 */
const RunStepRows = memo(function RunStepRows({ step, current, live, liveMessageId, sessionPath, hiddenCallId, finalFailureId, inlineCalls, toolResultUnknown, latestThought, shimmer }: StepProps) {
  const thoughtLive = current && step.tools.length === 0;
  return (
    <div className="flex min-w-0 flex-col" data-testid="run-step" data-current={current ? "true" : undefined}>
      {step.thought ? <Thought thought={step.thought} live={thoughtLive} ms={step.thoughtMs} latest={latestThought} /> : null}
      {step.tools.map(({ part, messageId }) => part.callId === hiddenCallId ? null : (
        <ToolPart key={part.callId} part={part} sessionPath={sessionPath} live={live && (!liveMessageId || messageId === liveMessageId)} resultUnknown={toolResultUnknown && part.state === "running"} showImages={!!part.images?.length && !inlineCalls.has(part.callId)} routineFailure={part.callId !== finalFailureId} shimmer={shimmer} />
      ))}
    </div>
  );
}, (a, b) => {
  if (a.current !== b.current || a.live !== b.live || a.liveMessageId !== b.liveMessageId || a.sessionPath !== b.sessionPath || a.hiddenCallId !== b.hiddenCallId || a.finalFailureId !== b.finalFailureId || !sameInlineCalls(a.inlineCalls, b.inlineCalls) || a.toolResultUnknown !== b.toolResultUnknown || a.latestThought !== b.latestThought || a.shimmer !== b.shimmer) return false;
  // Steps are regrouped every frame; a step whose parts are the same objects has not changed.
  if (a.step.thought !== b.step.thought || a.step.thoughtMs !== b.step.thoughtMs || a.step.tools.length !== b.step.tools.length) return false;
  return a.step.tools.every((tool, index) => tool.part === b.step.tools[index]!.part && tool.messageId === b.step.tools[index]!.messageId);
});


/**
 * Thinking-and-tool messages, as one run, folded behind one quiet summary
 * row ("Read 3 files, ran 5 commands"). While the agent works the row stays
 * and the newest steps show under it, so the work can be followed as it
 * happens and nothing moves when the run settles. A tap opens every step in
 * place; a run that ended on a failure opens itself.
 */
export const RunSummary = memo(function RunSummary({
  messages,
  sessionPath,
  toolsLive,
  continued = false,
  reply = "",
  liveMessageId,
  pendingAsk,
  onOtherQuestion,
  onAnswerSent,
  toolResultUnknown,
  latestThought,
  defaultExpanded = false,
  extrasOnly = false,
  rowsOnly = false,
}: {
  messages: readonly UiMessage[];
  sessionPath?: string | null;
  toolsLive: boolean;
  /** The agent went on after this run (see summarizeRun's failure tone). */
  continued?: boolean;
  /** The message that continued the run; screenshots it names stay in view. */
  reply?: string;
  liveMessageId?: string | null;
  pendingAsk?: PendingAsk;
  onOtherQuestion?: () => void;
  onAnswerSent?: () => void;
  /** Agent transcripts: a call without a recorded result is neither running nor interrupted. */
  toolResultUnknown?: boolean;
  /** The run holds the newest thought (Thinking → "latest"): only its last thought opens. */
  latestThought?: boolean;
  /** Open until the reader chooses otherwise (the turn-work sheet shows every step). */
  defaultExpanded?: boolean;
  /** Only what sits around the rows (screenshots, a pending quick question): WorkRail draws the steps. */
  extrasOnly?: boolean;
  /** Only the rows: a work group holds them, and a sibling `extrasOnly` keeps the extras in the chat flow. */
  rowsOnly?: boolean;
}) {
  // null: the reader has not chosen, so a run that ended on a failure shows it.
  const [chosen, setChosen] = useState<boolean | null>(null);
  const { toolCalls } = useAppearance();
  const summary = useMemo(() => summarizeRun(messages, { continued, live: toolsLive, reply }), [messages, continued, toolsLive, reply]);
  const inlinePhotos = useMemo(() => summary.photos.filter((photo) => photo.inline), [summary]);
  const inlineCalls = useMemo(() => {
    const ids = inlinePhotos.flatMap((photo) => (photo.callId === null ? [] : [photo.callId]));
    return ids.length ? new Set(ids) : EMPTY_INLINE_CALLS;
  }, [inlinePhotos]);
  // Failures the agent went on past are counted, not alarmed: only the one
  // the turn ended on earns the danger icon and colour.
  const endedOnFailure = summary.finalFailureId !== null;
  const failedText = summary.failed ? (endedOnFailure ? `${summary.failed} failed` : `${summary.failed} ${summary.failed === 1 ? "error" : "errors"}`) : "";
  const expanded = chosen ?? (defaultExpanded || toolCalls === "expanded" || endedOnFailure);
  const open = !extrasOnly && (toolsLive || expanded);
  const steps = useMemo(() => (open ? groupRunSteps(messages) : null), [messages, open]);
  const lastThoughtStep = steps ? steps.findLastIndex((step) => !!step.thought) : -1;
  const pendingQuestion = useMemo(() => pendingQuickQuestion(messages, pendingAsk), [messages, pendingAsk]);
  const question = sessionPath && onOtherQuestion ? pendingQuestion : null;
  const KindIcon = endedOnFailure ? TriangleAlertIcon : summary.kind ? KIND_ICON[summary.kind] : summary.photos.length ? ImageIcon : BrainIcon;
  const outcome = [failedText, summary.interrupted ? (summary.interrupted === 1 ? "interrupted" : `${summary.interrupted} interrupted`) : ""].filter(Boolean).join(", ");
  if (extrasOnly && !inlinePhotos.length && !question) return null;
  return (
    <div className="flex min-w-0 flex-col" data-testid={extrasOnly ? "run-extras" : "run-summary"} data-live={toolsLive ? "true" : undefined} data-entry-id={extrasOnly ? undefined : messages[0]?.sourceEntryId}>
      {extrasOnly ? null : <RunRow
        icon={KindIcon}
        danger={endedOnFailure}
        expanded={expanded}
        onToggle={() => setChosen(!expanded)}
        label={`${expanded ? "Hide" : "Show"} steps: ${summary.label}${outcome ? ` · ${outcome}` : ""}`}
        testId="run-summary-toggle"
      >
        <span className="flex min-w-0 flex-1 items-baseline" data-testid="run-summary-label">
          <span className="min-w-0 truncate">{summary.label}</span>
          {failedText ? <span className={cn("shrink-0 whitespace-pre", endedOnFailure && "text-danger")}> · {failedText}</span> : null}
          {summary.interrupted ? <span className="shrink-0 whitespace-pre text-tertiary"> · {summary.interrupted === 1 ? "interrupted" : `${summary.interrupted} interrupted`}</span> : null}
        </span>
      </RunRow>}
      {steps ? (
        <div className={cn("ml-2 flex min-w-0 flex-col border-l border-hairline pl-3", expanded && !rowsOnly && "disclosure")} data-testid="run-steps-inline">
          {steps.map((step, index) => {
            // Steps only ever append, so position is the stable identity: it
            // survives the live message being renamed when it is committed.
            return (
              <RunStepRows
                key={index}
                step={step}
                current={toolsLive && index === steps.length - 1}
                live={toolsLive}
                liveMessageId={liveMessageId}
                sessionPath={sessionPath}
                hiddenCallId={question?.callId}
                finalFailureId={summary.finalFailureId}
                inlineCalls={inlineCalls}
                toolResultUnknown={toolResultUnknown}
                latestThought={!!latestThought && index === lastThoughtStep}
                shimmer={!rowsOnly}
              />
            );
          })}
        </div>
      ) : null}
      {/* INVARIANT: every photo renders exactly once. The newest screenshot (and
          any the reply names) sit in the chat flow; the others with their steps. */}
      {rowsOnly ? null : inlinePhotos.map((photo) => (
        <figure key={photo.key} className="m-0 max-w-[85%] pt-1" data-testid="run-photo">
          <ImagePart src={photo.src} mimeType={photo.mimeType} alt={photo.caption || "Agent screenshot"} />
          {photo.caption ? <figcaption className="text-meta text-muted-foreground [overflow-wrap:anywhere]">{photo.caption}</figcaption> : null}
        </figure>
      ))}
      {!rowsOnly && question && sessionPath && onOtherQuestion ? (
        <div className="pt-3">
          <QuickReplies key={question.callId} question={question} sessionPath={sessionPath} onOther={onOtherQuestion} onSent={() => onAnswerSent?.()} />
        </div>
      ) : null}
    </div>
  );
});
