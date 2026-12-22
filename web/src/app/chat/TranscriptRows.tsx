/**
 * The transcript's row vocabulary, shared by the chat and an agent's own
 * conversation (tools/AgentConversation) so both read as the same kind of
 * thread: one message row, the Bubbles sender line, and the turn grouping the
 * footer follows.
 */
import { memo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ChevronRightIcon } from "lucide-react";
import { Message, MessageContent } from "@/components/ai-elements/message";
import { cn } from "@/lib/utils";
import { useAppearance } from "@/platform/appearance";
import { hasReplyActions } from "@/domain/reply-actions";
import { wroteFile } from "@/domain/made-files";
import { messageStartMs, slotOf, type UiMessage } from "@/domain/messages";
import { hasStreamed } from "@/domain/stream-pacing";
import type { TimelineItem } from "@/domain/timeline";
import type { QueuedPrompt } from "@/runtime/offline-queue";
import type { UserRowStatus } from "@/runtime/user-row-status";
import { BubbleInfo, messageInfo, useBubbleInfo } from "../parts/Bubble";
import { MessageParts } from "../parts/MessageParts";
import { useUndoableDiscard, type UndoableDiscard } from "../parts/QueuedMessage";
import { USER_BUBBLE } from "../parts/prose";
import { pendingQuickQuestion, summarizeRun, type PendingAsk } from "../parts/run-summary";
import { toolKind } from "../parts/tools/describe";
import { shortModel } from "../session-format";
import { thinkingLabel } from "./ModelPill";

// The transcript's `Switched to …` divider names models exactly as the composer's chip does.
export const TIMELINE_NAMES = { model: shortModel, thinking: thinkingLabel };

/** A finished turn's footer: how long it took, and its reply's Copy and ⋯. */
export interface TurnSummary {
  startedAt?: number;
  endedAt?: number;
  stopped: boolean;
  error: boolean;
  /** The turn's final prose reply, which Copy and ⋯ act on. */
  reply: UiMessage | null;
  /** The turn's messages that saved a file with `write`, for the files it made. */
  writes: readonly UiMessage[];
}

const NO_WRITES: readonly UiMessage[] = [];

/**
 * Group the timeline into turns (a user message up to the next one) and key
 * each turn's summary by its LAST assistant-side item, which the footer
 * follows. A turn with no assistant activity yet has no footer.
 */
export function summarizeTurns(timeline: readonly TimelineItem[]): Map<number, TurnSummary> {
  const out = new Map<number, TurnSummary>();
  let startedAt: number | undefined;
  let lastIndex = -1;
  let last: UiMessage | null = null;
  let reply: UiMessage | null = null;
  let writes: UiMessage[] = [];
  const close = (): void => {
    if (lastIndex < 0 || !last) return;
    const ended = (last.completedAt ?? last.createdAt)?.getTime();
    out.set(lastIndex, {
      startedAt,
      endedAt: ended !== undefined && Number.isFinite(ended) ? ended : undefined,
      stopped: last.stopReason === "aborted",
      error: last.stopReason === "error" || !!last.errorMessage,
      reply,
      writes,
    });
  };
  timeline.forEach((item, index) => {
    if (item.kind === "message" && item.message.role === "user") {
      close();
      const at = item.message.createdAt?.getTime();
      startedAt = at !== undefined && Number.isFinite(at) ? at : undefined;
      lastIndex = -1;
      last = null;
      reply = null;
      writes = [];
      return;
    }
    const messages = item.kind === "message" ? [item.message] : item.kind === "run" || item.kind === "edits" ? item.messages : null;
    if (!messages || messages.length === 0) return;
    lastIndex = index;
    last = messages.at(-1)!;
    for (const message of messages) {
      if (hasReplyActions(message)) reply = message;
      // An `edits` item repeats messages its run already gave.
      if (wroteFile(message) && !writes.includes(message)) writes.push(message);
    }
  });
  close();
  return out;
}

/**
 * An assistant message's own thoughts and tool calls, projected out of a
 * message that also carries prose: that prose-bearing message stays in the
 * flow, its work goes to the chip's sheet as a run of its own. `reply` and
 * `continued` mirror a run's, for RunSummary's failure tone.
 */
export interface MessageWork {
  kind: "message-work";
  key: string;
  messages: UiMessage[];
  continued: boolean;
  reply: string;
}

export type WorkItem = Extract<TimelineItem, { kind: "run" | "edits" }> | MessageWork;

/** One settled turn's tool work, folded into the single chip that heads its assistant side. */
export interface TurnWork {
  items: WorkItem[];
  hasEditSummary: boolean;
  summary: TurnSummary | undefined;
  /** The turn ended on a failure (it errored, or its last call failed with nothing after). */
  failed: boolean;
}

/**
 * DeepSeek's grouping: each stretch of a turn's work (its thoughts, calls and
 * edits between two pieces of prose) is ONE group, keyed where it happened (a
 * prose message: after its text; a run or edit: in its place) in `steps`.
 * `folded`: every run/edits index whose row moved into a group; `workHidden`:
 * message rows that stay but show prose only (their thoughts and calls moved
 * into the group after them). A stretch carries its own duration (first call
 * to the next prose). `worked`: the turns (keyed like `summarizeTurns`) that
 * have a group, whose footers leave the duration to it.
 */
export interface FoldedTurnWork {
  folded: Set<number>;
  workHidden: Set<number>;
  steps: Map<number, TurnWork>;
  preSteps: Map<number, TurnWork>;
  worked: Set<number>;
}

/**
 * Keys of the runs in turns with more than `limit` tool calls. A turn's work
 * arrives as many runs (markers split them) most of them short; the ones that
 * share a long turn are drawn as sections too, so the turn reads as one list.
 */
export function longTurnRuns(timeline: readonly TimelineItem[], limit: number): Set<string> {
  const out = new Set<string>();
  let keys: string[] = [];
  let calls = 0;
  const close = () => {
    if (calls > limit) for (const key of keys) out.add(key);
    keys = [];
    calls = 0;
  };
  for (const item of timeline) {
    if (item.kind === "message" && item.message.role === "user") close();
    else if (item.kind === "run") {
      keys.push(item.key);
      for (const message of item.messages) calls += message.parts.filter((part) => part.kind === "tool").length;
    } else if (item.kind === "message") calls += item.message.parts.filter((part) => part.kind === "tool").length;
  }
  close();
  return out;
}

const itemsFailed = (items: readonly WorkItem[]): boolean =>
  items.some((item) => (item.kind === "run" || item.kind === "message-work") && summarizeRun(item.messages, { continued: item.continued, reply: item.reply }).finalFailureId !== null);

const timeOf = (date: Date | undefined): number | undefined => {
  const at = date?.getTime();
  return at !== undefined && Number.isFinite(at) ? at : undefined;
};

/**
 * How long one stretch of work took, as a summary the chip labels like a turn's.
 * Post-prose work starts at its first tool call (after the prose was written);
 * runs and pre-prose thinking start at the model's real start time (`startedAt`
 * / `completedAt - duration`) when present, else first tool / `createdAt`.
 * Ends where the next prose landed (`endedAt`), else at its last call's end.
 * Undefined when no positive span is known (identical timestamps never invent "1s").
 */
function stretchSummary(items: readonly WorkItem[], endedAt: number | undefined): TurnSummary | undefined {
  let startedAt: number | undefined;
  let lastEnd: number | undefined;
  for (const item of items) {
    const postProse = item.kind === "message-work" && item.key.startsWith("work:");
    for (const message of item.messages) {
      const tools = message.parts.filter((part) => part.kind === "tool");
      const firstToolStart = tools.find((part) => part.startedAt !== undefined)?.startedAt;
      if (startedAt === undefined) {
        if (postProse) {
          startedAt = firstToolStart ?? timeOf(message.createdAt);
        } else {
          const msgStart = messageStartMs(message);
          startedAt = msgStart !== undefined && firstToolStart !== undefined
            ? Math.min(msgStart, firstToolStart)
            : msgStart ?? firstToolStart ?? timeOf(message.createdAt);
        }
      }
      for (const part of tools) if (part.endedAt !== undefined) lastEnd = Math.max(lastEnd ?? 0, part.endedAt);
    }
  }
  const end = endedAt ?? lastEnd;
  return startedAt !== undefined && end !== undefined && end > startedAt
    ? { startedAt, endedAt: end, stopped: false, error: false, reply: null, writes: NO_WRITES }
    : undefined;
}

// Projections per message, split around its prose so thoughts/calls BEFORE text
// join the pre-reply stretch while calls AFTER text start the next stretch.
const PRE_WORK_OF = new WeakMap<UiMessage, UiMessage | null>();
const POST_WORK_OF = new WeakMap<UiMessage, UiMessage | null>();

function splitWorkOf(message: UiMessage): { pre: UiMessage | null; post: UiMessage | null } {
  if (message.role !== "assistant") return { pre: null, post: null };
  let pre = PRE_WORK_OF.get(message);
  let post = POST_WORK_OF.get(message);
  if (pre === undefined || post === undefined) {
    const firstText = message.parts.findIndex((part) => part.kind === "text" && part.text.trim() !== "");
    if (firstText < 0) {
      const parts = message.parts.filter((part) => part.kind === "thinking" || part.kind === "tool");
      pre = null;
      post = parts.length ? { ...message, parts, text: "", errorMessage: undefined } : null;
    } else {
      let preParts = message.parts.slice(0, firstText).filter((part) => part.kind === "thinking" || part.kind === "tool");
      let postParts = message.parts.slice(firstText + 1).filter((part) => part.kind === "thinking" || part.kind === "tool");
      // Reasoning, a sentence, then a bare shell call (every Freehand step) is one step: the reasoning
      // says what the call is for, so it travels with the call and titles it, instead of leaving a
      // "Thought for 4s" group above the sentence and a "Worked for 2s" group below it.
      const lead = postParts[0];
      if (!message.eagerMarkdown && preParts.length && preParts.every((part) => part.kind === "thinking")
        && lead?.kind === "tool" && !lead.intent?.trim() && toolKind(lead.name) === "bash") {
        postParts = [...preParts, ...postParts];
        preParts = [];
      }
      pre = preParts.length ? { ...message, parts: preParts, text: "", errorMessage: undefined } : null;
      post = postParts.length ? { ...message, parts: postParts, text: "", errorMessage: undefined } : null;
    }
    PRE_WORK_OF.set(message, pre);
    POST_WORK_OF.set(message, post);
  }
  return { pre, post };
}

/**
 * The Summary tool-call mode: each turn's `run` and `edits` items leave the
 * flow (`folded`) and reappear in their stretch's group (`steps`); a prose
 * message's own thoughts and calls move to the group after its text
 * (`workHidden`). `live`: the newest turn is in flight, so it keeps its live
 * groups inline and folds only when it settles. `pendingAsk`: the run (or
 * message) holding that open question is never folded.
 */
function sameTurnWork(a: TurnWork | undefined, b: TurnWork): boolean {
  if (!a || a.failed !== b.failed || a.hasEditSummary !== b.hasEditSummary || a.items.length !== b.items.length) return false;
  if (
    a.summary?.startedAt !== b.summary?.startedAt ||
    a.summary?.endedAt !== b.summary?.endedAt ||
    a.summary?.stopped !== b.summary?.stopped ||
    a.summary?.error !== b.summary?.error
  ) return false;
  for (let i = 0; i < a.items.length; i++) {
    const ai = a.items[i]!;
    const bi = b.items[i]!;
    if (ai.kind !== bi.kind || ai.key !== bi.key || ai.messages.length !== bi.messages.length) return false;
    if (ai.kind !== "edits" && bi.kind !== "edits" && (ai.continued !== bi.continued || ai.reply !== bi.reply)) return false;
    for (let j = 0; j < ai.messages.length; j++) if (ai.messages[j] !== bi.messages[j]) return false;
  }
  return true;
}

export function foldTurnWork(timeline: readonly TimelineItem[], summaries: ReadonlyMap<number, TurnSummary>, live: boolean, pendingAsk?: PendingAsk, previous?: FoldedTurnWork | null): FoldedTurnWork {
  const folded = new Set<number>();
  const workHidden = new Set<number>();
  const steps = new Map<number, TurnWork>();
  const preSteps = new Map<number, TurnWork>();
  const worked = new Set<number>();
  let last = -1;
  // Each stretch tracks: key index, its work items, when the prose that closed it landed,
  // whether it draws BEFORE a prose message, and the exact timeline indexes it owns
  // (run indexes to fold, prose message indexes whose inline work moves into this stretch).
  type Stretch = {
    key: number;
    items: WorkItem[];
    endedAt?: number;
    beforeProse?: boolean;
    runIndexes: number[];
    hiddenIndexes: number[];
  };
  let stretches: Stretch[] = [];
  const close = (newest: boolean): void => {
    const nonEmpty = stretches.filter((s) => s.items.length > 0);
    if (nonEmpty.length) {
      // While the newest turn is live, ONLY its trailing still-open stretch (no prose after it)
      // stays unfolded for live streaming/preview. Every earlier stretch already closed by prose
      // or a marker folds identically to a settled turn — avoiding stacked "Worked for 1s" +
      // "Worked for 38s" duplicate chips and layout jumps when the turn settles.
      let tailOpen: Stretch | null = null;
      if (live && newest) {
        const candidate = nonEmpty.at(-1)!;
        if (candidate.endedAt === undefined) tailOpen = candidate;
      }
      // If a prose message contributes its post-text calls to `tailOpen`, keep its pre-text work
      // unfolded too (ChatMessageRow hides all work on a message in `workHidden`), so live
      // streaming never hides active calls or duplicates pre-text thinking.
      const tailHiddenSet = new Set(tailOpen?.hiddenIndexes ?? []);
      // Rows that streamed in this visit already own their work inline.
      // Moving it to a summary on commit would destroy the reader's place.
      const toFold = nonEmpty.filter((s) => s !== tailOpen && !s.hiddenIndexes.some((idx) => {
        const row = timeline[idx];
        return tailHiddenSet.has(idx) || (row?.kind === "message" && row.message.eagerMarkdown);
      }));

      if (toFold.length) {
        const lastStretch = nonEmpty.at(-1)!;
        const lastItem = lastStretch.items.at(-1)!;
        if (!tailOpen && lastItem.kind === "message-work" && lastStretch.hiddenIndexes.at(-1) === last) {
          lastStretch.items[lastStretch.items.length - 1] = { ...lastItem, continued: false };
        }
        const summary = summaries.get(last);
        if (!tailOpen) worked.add(last);
        for (const stretch of toFold) {
          for (const index of stretch.runIndexes) folded.add(index);
          for (const index of stretch.hiddenIndexes) workHidden.add(index);
          const final = !tailOpen && stretch === lastStretch;
          const timed = stretchSummary(stretch.items, stretch.endedAt ?? (final ? summary?.endedAt : undefined));
          // The turn's own stop or failure belongs to the stretch it ended in.
          const group: TurnWork = {
            items: stretch.items,
            hasEditSummary: timeline[last]?.kind === "edits" && !(live && newest),
            summary: timed && final ? { ...timed, stopped: !!summary?.stopped } : timed,
            failed: itemsFailed(stretch.items) || (final && !!summary?.error),
          };
          const prevMap = stretch.beforeProse ? previous?.preSteps : previous?.steps;
          const prevGroup = prevMap?.get(stretch.key);
          (stretch.beforeProse ? preSteps : steps).set(stretch.key, sameTurnWork(prevGroup, group) ? prevGroup! : group);
        }
      }
    }
    last = -1;
    stretches = [];
    splitNext = false;
  };
  // A marker (compaction, a background job, a retry, a day) ends the stretch before it too: the work after it
  // is the next group in sequence, so a long run of tools reads as groups that finish one after another.
  let splitNext = false;
  const stretchAt = (index: number): Stretch => {
    if (!stretches.length || (splitNext && stretches.at(-1)!.items.length)) {
      stretches.push({ key: index, items: [], runIndexes: [], hiddenIndexes: [] });
    }
    splitNext = false;
    return stretches.at(-1)!;
  };
  timeline.forEach((item, index) => {
    if (item.kind === "message" && item.message.role === "user") {
      // An unsent local echo at the very end of a live transcript (e.g. a refused follow-up)
      // must not prematurely close and re-fold the still-active turn above it.
      const isTrailingUnsentEcho =
        live &&
        !item.message.sourceEntryId &&
        item.message.id.startsWith("local:") &&
        timeline.slice(index + 1).every((after) => after.kind === "message" && after.message.role === "user" && !after.message.sourceEntryId && after.message.id.startsWith("local:"));
      if (isTrailingUnsentEcho) return;
      close(false);
      return;
    }
    // EditSummary is already a single compact row after the final reply; never fold it into a
    // second phantom "Worked for …" chip. Still advance `last` so `worked` matches `summarizeTurns`.
    if (item.kind === "edits") {
      last = index;
      return;
    }
    const messages = item.kind === "message" ? [item.message] : item.kind === "run" ? item.messages : null;
    if (!messages || messages.length === 0) {
      if (stretches.length) splitNext = true;
      return;
    }
    last = index;
    if (item.kind === "message") {
      const hasProse = Boolean(item.message.text.trim());
      const { pre, post } = splitWorkOf(item.message);
      const hasQuestion = pendingQuickQuestion([item.message], pendingAsk) !== null;
      if (pre && !hasQuestion) {
        const preOwn: MessageWork = { kind: "message-work", key: `prework:${item.message.id}`, messages: [pre], continued: true, reply: "" };
        if (!stretches.length || (splitNext && stretches.at(-1)!.items.length)) {
          stretches.push({ key: index, items: [], beforeProse: hasProse, runIndexes: [], hiddenIndexes: [] });
          splitNext = false;
        }
        const target = stretches.at(-1)!;
        target.items.push(preOwn);
        target.hiddenIndexes.push(index);
      }
      // Prose ends the stretch before it; the message's own calls (written after its text) open the next.
      if (hasProse) {
        const open = stretches.at(-1);
        if (open) {
          // If this message's pre-prose thinking joined `open`, end at its completion/persistence
          // time so the thinking duration is covered; otherwise end at response start (or createdAt).
          const endMs = pre && !hasQuestion
            ? timeOf(item.message.completedAt ?? item.message.createdAt)
            : messageStartMs(item.message) ?? timeOf(item.message.createdAt);
          open.endedAt = endMs;
        }
        stretches.push({ key: index, items: [], runIndexes: [], hiddenIndexes: [] });
      }
      if (!post || hasQuestion) return;
      const own: MessageWork = { kind: "message-work", key: `work:${slotOf(item.message)}`, messages: [post], continued: true, reply: "" };
      const target = stretchAt(index);
      target.items.push(own);
      if (!target.hiddenIndexes.includes(index)) target.hiddenIndexes.push(index);
    } else if (item.kind === "run") {
      // The run holding the pending question stays in the flow: its quick replies render only inline.
      if (pendingQuickQuestion(item.messages, pendingAsk) !== null) return;
      const target = stretchAt(index);
      target.items.push(item);
      target.runIndexes.push(index);
    }
  });
  close(true);
  return { folded, workHidden, steps, preSteps, worked };
}

/** A turn with more narrated steps than this folds the older ones into one line. */
export const FOLD_STEPS_AFTER = 6;
/** The newest narrated steps a folded turn keeps in view (its final reply is always one of them). */
export const KEEP_STEPS = 3;

export interface StepFold {
  /** Stable while the turn grows: the first folded item's own identity. */
  key: string;
  /** Narrated steps behind the line. */
  count: number;
  open: boolean;
}

export interface StepFolds {
  /** Where each line is drawn: the first item of the folded stretch. */
  starts: Map<number, StepFold>;
  /** Rows that are not drawn: a closed fold's whole stretch, its first item included. */
  hidden: Set<number>;
}

const isNarration = (item: TimelineItem): boolean =>
  item.kind === "message" && item.message.role === "assistant" && item.message.text.trim() !== "";
const isStepItem = (item: TimelineItem): boolean =>
  item.kind === "run" || (item.kind === "message" && item.message.role === "assistant");

/**
 * An agent that narrates every step leaves a sentence and a "Worked for 1s" line per step, and a dozen of
 * them push everything that matters off the screen. A turn with more than `after` narrated steps keeps its
 * newest `keep` and folds the older ones behind one line ("9 earlier steps"), as it goes: the line counts up
 * as steps arrive and the rows it replaces leave from above the reader's place. A tap opens them in place.
 * Only steps fold; a marker, a retry or the turn's edit summary stays where it is and ends the stretch.
 */
export function planStepFolds(
  timeline: readonly TimelineItem[],
  open: ReadonlySet<string>,
  after = FOLD_STEPS_AFTER,
  keep = KEEP_STEPS,
): StepFolds {
  const starts = new Map<number, StepFold>();
  const hidden = new Set<number>();
  let from = 0;
  const fold = (start: number, end: number): void => {
    const narrated: number[] = [];
    for (let i = start; i < end; i++) if (isNarration(timeline[i]!)) narrated.push(i);
    if (narrated.length <= after) return;
    const firstKept = narrated[narrated.length - keep]!;
    // The stretch to fold: the steps before the first one kept, up to anything that is not a step.
    let stretchStart = start;
    let stretchCount = 0;
    for (let i = start; i < firstKept; i++) {
      const item = timeline[i]!;
      if (!isStepItem(item)) {
        if (stretchCount >= 2) emit(stretchStart, i, stretchCount);
        stretchStart = i + 1;
        stretchCount = 0;
      } else if (isNarration(item)) {
        stretchCount++;
      }
    }
    if (stretchCount >= 2) emit(stretchStart, firstKept, stretchCount);
  };
  const emit = (start: number, end: number, count: number): void => {
    const first = timeline[start]!;
    const key = `fold:${first.kind === "message" ? slotOf(first.message) : "key" in first ? first.key : String(start)}`;
    const isOpen = open.has(key);
    starts.set(start, { key, count, open: isOpen });
    if (!isOpen) for (let i = start; i < end; i++) hidden.add(i);
  };
  for (let i = 0; i <= timeline.length; i++) {
    const item = timeline[i];
    if (i === timeline.length || (item!.kind === "message" && item!.message.role === "user")) {
      fold(from, i);
      from = i + 1;
    }
  }
  return { starts, hidden };
}

/** The line a fold leaves in the flow. */
export function FoldedSteps({ fold, onToggle }: { fold: StepFold; onToggle: (key: string) => void }) {
  return (
    <button
      type="button"
      data-testid="folded-steps"
      aria-expanded={fold.open}
      onClick={() => onToggle(fold.key)}
      // The visual is 28px tall; the pseudo-element extends the hit area to 44px, as a work group's title does.
      className="relative inline-flex h-7 max-w-full items-center gap-1 rounded-md text-ui text-muted-foreground outline-none after:absolute after:inset-x-0 after:-inset-y-2 after:content-[''] focus-visible:ring-2 focus-visible:ring-ring active:text-foreground"
    >
      <span className="min-w-0 truncate">{fold.open ? "Hide earlier steps" : `${fold.count} earlier steps`}</span>
      <ChevronRightIcon aria-hidden className={cn("size-4 shrink-0 transition-transform duration-[var(--dur-disclosure)] motion-reduce:transition-none", fold.open && "rotate-90")} />
    </button>
  );
}

// INVARIANT: helper for content-visibility intrinsic size.
// `contain-intrinsic-size: auto <len>` uses <len> ONLY before the element has
// ever been laid out; after layout `auto` remembers the real height. An
// underestimate (80px vs 500px) makes scrollHeight report too small while rows
// are off-screen, so prepending or jumping converges late and needs a
// multi-frame settle loop (342px drift measured on a 50-row prepend). A
// representative fallback keeps scrollHeight close to truth while still
// benefits from `content-visibility:auto` skipping layout/paint.
function intrinsicSizeForMessage(message: UiMessage): string {
  const isUser = message.role === "user";
  if (isUser) {
    // User bubbles are short at 390px width; 100px covers a one-liner plus
    // padding at the 16px body size.
    const len = message.text.length;
    if (len > 600) return "auto 240px";
    if (len > 240) return "auto 170px";
    return "auto 100px";
  }
  // Assistant turns are typically 420-850px (16px markdown, tool cards, code
  // blocks, gap-6 rhythm) at this 390px viewport. Vary cheaply by part count /
  // text length so a one-line ack does not pay a tool-heavy report's estimate.
  const parts = message.parts.length;
  const len = message.text.length;
  if (parts > 5 || len > 1600) return "auto 760px";
  if (parts > 3 || len > 900) return "auto 600px";
  return "auto 440px";
}

/**
 * Owns the undo window of a user turn that carries delivery rows. Discarding
 * a failed send hides the whole turn at once (bubble and everything drawn
 * with it) while its `local:` echo is still in the store, so the turn looks
 * removed rather than sent; Undo shows it again in place, and the commit
 * drops the echo. A discard of another command's pill under a canonical row
 * hides only that pill (MessageParts reads `hidden` for it).
 */
function UndoableTurn({ echoId, children }: { echoId: string | null; children: (undoable: UndoableDiscard) => ReactNode }) {
  const undoable = useUndoableDiscard();
  return echoId !== null && undoable.hidden.has(echoId) ? null : <>{children(undoable)}</>;
}

export const ChatMessageRow = memo(
  function ChatMessageRow({
    isStreaming,
    message,
    animate,
    nearTail,
    bindings,
    sessionPath,
    rowStatus,
    localPendingEntry,
    onOpenPath,
    toolsLive,
    finalReply,
    latestThought,
    onRetry,
    retryDisabled,
    toolResultUnknown,
    hideWork,
  }: {
    message: UiMessage;
    isStreaming?: boolean;
    animate: boolean;
    /** Among the newest rows: they are still arriving, and are laid out at once (see `content-visibility` below). */
    nearTail?: boolean;
    sessionPath: string | null;
    bindings: {
      onTouchStart?: (e: React.TouchEvent) => void;
      onTouchEnd?: (e: React.TouchEvent) => void;
      onMouseDown?: (e: React.MouseEvent) => void;
      onContextMenu?: (e: React.MouseEvent) => void;
      [k: string]: unknown;
    };
    rowStatus?: UserRowStatus;
    localPendingEntry?: QueuedPrompt;
    onOpenPath?: (path: string) => void;
    /** This is the newest assistant turn and that turn is still in flight. */
    toolsLive: boolean;
    /** The newest assistant message with text: its reply is never collapsed. */
    finalReply: boolean;
    latestThought: boolean;
    /** Set only on the newest failed turn (src/domain/failed-turn.ts). */
    onRetry?: () => void;
    retryDisabled?: boolean;
    /** Agent transcripts: a call without a recorded result is neither running nor interrupted. */
    toolResultUnknown?: boolean;
    /** Summary mode: this settled turn's thoughts and tool calls live in its "Worked for" chip, so only the prose shows here. */
    hideWork?: boolean;
  }) {
    const isUser = message.role === "user";
    const intrinsic = intrinsicSizeForMessage(message);
    const appearance = useAppearance();
    const bubbles = appearance.messageStyle === "bubbles";
    // The saved copy of a reply that just streamed here replaces the live row in place: its text is
    // already on screen, so fading it up again flashed the whole reply. Decided once, at mount: the
    // record expires, and a class that appeared later would start the entrance then.
    const [continuesStream] = useState(() => !isUser && hasStreamed(message.text));
    const info = useBubbleInfo();
    const turn = (undoable?: UndoableDiscard) => (
      <Message
        {...bindings}
        style={{ containIntrinsicSize: intrinsic } as React.CSSProperties}
        className={cn(
          // Message owns the bubble widths (user 85%, assistant full).
          // Not for a row that is arriving: `content-visibility: auto` starts an
          // element skipped, standing in for it at `contain-intrinsic-size` (440px
          // for a reply) until the next frame decides it is on screen. Every new
          // reply was a 440px block for a frame or two, the transcript below it
          // jumping down and back, and the follow scroll chasing both. A row that
          // has arrived is laid out, and `auto` then remembers its real height.
          !(animate || nearTail) && "[content-visibility:auto]",
          // Entrance is reserved for turns that ARRIVE at the live edge.
          // Animating on every mount broke history paging: a prepended page
          // mounts 50 rows at opacity 0, and scroll anchoring skips invisible
          // elements when picking an anchor, so the viewport jumped by the full
          // height of the page just inserted. pop-in for the user's own bubble
          // (it should feel sent), fade-up for the assistant.
          animate &&
            (isUser
              ? "origin-bottom-right motion-safe:animate-[pop-in_var(--dur-spring)_var(--ease-spring)] motion-reduce:animate-none"
              : !continuesStream && "motion-safe:animate-[fade-up_var(--dur-base)_var(--ease-smooth)] motion-reduce:animate-none"),
        )}
        data-entry-id={message.sourceEntryId ?? undefined}
        data-testid="chat-message"
        from={message.role}
      >
        <MessageContent
          className={cn(
            // Variant-matched so these beat MessageContent's own
            // `group-[.is-user]:` rules instead of losing on specificity.
            // Assistant turns are full-bleed prose; MessageContent defaults to
            // `w-fit`, which made a tool card narrower than the text above it.
            "group-[.is-assistant]:w-full",
            bubbles && USER_BUBBLE,
          )}
          onClick={bubbles && isUser ? info.onClick : undefined}
          data-reply-id={isUser ? undefined : message.id}
          data-bubble-tap={bubbles && isUser ? "" : undefined}
        >
          <MessageParts
            isStreaming={isStreaming}
            message={message}
            toolsLive={toolsLive}
            finalReply={finalReply}
            latestThought={latestThought}
            sessionPath={sessionPath}
            rowStatus={rowStatus}
            localPendingEntry={localPendingEntry}
            undoable={undoable}
            onOpenPath={onOpenPath}
            onRetry={onRetry}
            retryDisabled={retryDisabled}
            toolResultUnknown={toolResultUnknown}
            hideWork={hideWork}
          />
        </MessageContent>
        {bubbles && isUser ? <BubbleInfo text={messageInfo(message)} open={info.open} className="self-end" /> : null}
      </Message>
    );
    const echoId = isUser && !message.sourceEntryId && message.id.startsWith("local:") ? message.id.slice("local:".length) : null;
    // Every user row has the same owner, whether or not it carries delivery rows right now: the
    // echo of a send is swapped for its saved copy when the turn ends, and a row that changed
    // from owned to plain at that moment was remounted (its bubble flashing in again).
    return isUser ? <UndoableTurn echoId={echoId}>{turn}</UndoableTurn> : turn();
  },
  (previous, next) =>
    previous.message === next.message &&
    previous.animate === next.animate &&
    previous.nearTail === next.nearTail &&
    previous.bindings === next.bindings &&
    previous.sessionPath === next.sessionPath &&
    previous.rowStatus === next.rowStatus &&
    previous.localPendingEntry === next.localPendingEntry &&
    previous.onOpenPath === next.onOpenPath &&
    previous.toolsLive === next.toolsLive &&
    previous.finalReply === next.finalReply &&
    previous.latestThought === next.latestThought &&
    previous.onRetry === next.onRetry &&
    previous.retryDisabled === next.retryDisabled &&
    previous.toolResultUnknown === next.toolResultUnknown &&
    previous.hideWork === next.hideWork,
);

/**
 * Message style → Bubbles: who is speaking, once at the start of each agent
 * turn. It names the model too, so it replaces the model-change marker.
 */
export function SenderLine({ model }: { model?: string }) {
  return (
    // Indented to the bubbles: the avatar sits beside each bubble, the name above the first.
    <div className="mb-0.5 min-w-0 truncate pl-8 text-meta text-muted-foreground" data-testid="sender-line">
      {model ? `omp · ${shortModel(model)}` : "omp"}
    </div>
  );
}

// The model that opens an assistant turn, keyed by the turn's first
// assistant-side item: only on the first turn of the loaded transcript and
// where the model differs from the previous assistant turn's, so a session
// on one model names it once. Never on consecutive assistant messages.
// `tailOpen`: the newest turn has no assistant item yet, so the live reply
// opens it; `tailModel`: the model it would have to differ from.
export function turnHeads(timeline: readonly TimelineItem[]): { turnModels: Map<number, string>; turnStarts: Map<number, string | undefined>; tailOpen: boolean; tailModel: string | undefined } {
  const heads = new Map<number, string>();
  // Every turn's first assistant-side item, with that turn's model (sender line).
  const starts = new Map<number, string | undefined>();
  let open = true;
  let previous: string | undefined;
  timeline.forEach((item, index) => {
    if (item.kind === "message" && item.message.role === "user") {
      open = true;
      return;
    }
    const messages = item.kind === "message" ? [item.message] : item.kind === "run" || item.kind === "edits" ? item.messages : null;
    if (!messages || messages.length === 0) return;
    if (open) {
      open = false;
      const model = messages.find((message) => message.model)?.model;
      starts.set(index, model ?? previous);
      // The header names the current model; the transcript marks only a change.
      if (model && previous !== undefined && model !== previous) heads.set(index, model);
    }
    for (const message of messages) if (message.role === "assistant" && message.model) previous = message.model;
  });
  return { turnModels: heads, turnStarts: starts, tailOpen: open, tailModel: previous };
}

function subscribeSheetOpen(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-sheet-open"] });
  return () => observer.disconnect();
}
const sheetOpenNow = () => Boolean(document.documentElement.dataset.sheetOpen);

/**
 * A turn's liveness as the fold sees it: once live, it stays live while any
 * sheet is open. Settling folds the turn's tool rows into its chip, which
 * unmounts them, and a tool sheet opened from the live turn closed under the
 * reader the moment the turn ended.
 */
export function useLiveWhileSheetOpen(live: boolean): boolean {
  const sheetOpen = useSyncExternalStore(subscribeSheetOpen, sheetOpenNow, () => false);
  const held = useRef(false);
  held.current = live || (held.current && sheetOpen);
  return held.current;
}
