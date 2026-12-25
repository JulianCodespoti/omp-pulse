/**
 * Which steps of a long turn are drawn.
 *
 * An agent that narrates every step leaves a sentence and a "Worked for 1s" line per step, and a dozen of them push everything
 * that matters off the screen. A turn with more than FOLD_STEPS_AFTER narrated steps keeps its newest KEEP_STEPS and folds the
 * older ones behind one line ("9 earlier steps"), as it goes: the line counts up as steps arrive. A tap opens them in place.
 *
 * An answer is never behind the line, wherever in the turn it is, and what an extension notes in the chat counts for no step.
 *
 * What is in view stays in view until the agent goes on, and for a reader who has scrolled up even then. An older page makes a
 * turn longer too. The plan used to be made afresh for it, and the steps being read went behind the line, a whole screen of them
 * at a time, on every page that landed.
 */
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { TranscriptViewport } from "@/components/ai-elements/transcript-viewport";
import { slotOf } from "@/domain/messages";
import { hasReplyActions, isAnswer } from "@/domain/reply-actions";
import type { TimelineItem } from "@/domain/timeline";

/** A turn with more narrated steps than this folds the older ones into one line. */
export const FOLD_STEPS_AFTER = 6;
/** The newest narrated steps a folded turn keeps in view (its final reply is always one of them). */
export const KEEP_STEPS = 3;

export interface StepFold {
  /** The same for as long as the fold is there, at whichever end steps are added: a tap on a line that was made anew went nowhere. */
  readonly key: string;
  /** Narrated steps behind the line. */
  readonly count: number;
  readonly open: boolean;
}

/** The steps that have been drawn, by the messages in them, and the fold each was in. Null: in view. */
export type Steps = ReadonlyMap<string, StepFold | null>;

export interface StepFolds {
  /** Where each line is drawn: the first item of the folded stretch. */
  readonly starts: ReadonlyMap<number, StepFold>;
  /** Rows that are not drawn: a closed fold's whole stretch, its first item included. */
  readonly hidden: ReadonlySet<number>;
  readonly steps: Steps;
}

type Step = Extract<TimelineItem, { kind: "message" | "run" }>;

const NONE: Steps = new Map();

const isPrompt = (item: TimelineItem): boolean => item.kind === "message" && item.message.role === "user";
/** A marker, a retry or the turn's edit summary is none. It stays where it is and ends the stretch. */
const isStep = (item: TimelineItem): item is Step =>
  item.kind === "run" || (item.kind === "message" && item.message.role === "assistant");
const isNarration = (step: Step): boolean => step.kind === "message" && hasReplyActions(step.message);

/** Undefined for a step that is drawn for the first time. An older page can bring calls that go in front of a run's first. */
function foldOf(step: Step, steps: Steps): StepFold | null | undefined {
  if (step.kind === "message") return steps.get(slotOf(step.message));
  for (const message of step.messages) {
    const fold = steps.get(slotOf(message));
    if (fold !== undefined) return fold;
  }
  return undefined;
}

/** Where the steps begin that the turn from `from` on keeps in view: at its start, when it is short. */
function firstKept(timeline: readonly TimelineItem[], from: number): number {
  const narrated: number[] = [];
  for (let i = from; i < timeline.length && !isPrompt(timeline[i]!); i++) {
    const item = timeline[i]!;
    if (isStep(item) && isNarration(item)) narrated.push(i);
  }
  return narrated.length > FOLD_STEPS_AFTER ? narrated[narrated.length - KEEP_STEPS]! : from;
}

/** @param hold leave every step that is in `before` as it was, and fold only among those that are new */
export function planStepFolds(timeline: readonly TimelineItem[], before: Steps = NONE, hold = false): StepFolds {
  const starts = new Map<number, StepFold>();
  const hidden = new Set<number>();
  // Of the rows a long chat drops and reads again, too.
  const steps = new Map(hold ? before : NONE);
  const keys = new Set<string>();

  // The steps from `start` on that are alike: in view (`open` is null), or in one fold.
  let start = 0;
  let open = null as boolean | null;
  let key = undefined as string | undefined;
  let count = 0;
  const end = (to: number, next: boolean | null): void => {
    let fold: StepFold | null = null;
    // A line in place of one step makes nothing shorter.
    if (open !== null && count >= 2) {
      const first = timeline[start] as Step;
      key ??= first.kind === "message" ? slotOf(first.message) : first.key;
      while (keys.has(key)) key += "'";
      keys.add(key);
      fold = { key, count, open };
      starts.set(start, fold);
    }
    for (; start < to; start++) {
      const step = timeline[start] as Step;
      if (fold && !fold.open) hidden.add(start);
      if (step.kind === "message") steps.set(slotOf(step.message), fold);
      else for (const message of step.messages) steps.set(slotOf(message), fold);
    }
    open = next;
    key = undefined;
    count = 0;
  };

  let kept = 0;
  for (let i = 0; i < timeline.length; i++) {
    const item = timeline[i]!;
    if (i === 0 || isPrompt(timeline[i - 1]!)) kept = firstKept(timeline, i);
    if (!isStep(item)) {
      end(i, null);
      start = i + 1;
      continue;
    }
    const was = foldOf(item, before);
    // Steps that follow on an opened fold join it: opened while the turn was running, it stays open as more arrive.
    const now: boolean | null = item.kind === "message" && isAnswer(item.message) ? null : hold && was !== undefined ? was && was.open : i >= kept ? null : open === true || was?.open === true;
    if (now !== open || (hold && was && key !== undefined && was.key !== key)) end(i, now);
    if (now === null) continue;
    key ??= was?.key;
    if (isNarration(item)) count++;
  }
  end(timeline.length, null);
  return { starts, hidden, steps };
}

/** The last row behind the closed line at `start`, or null when its steps are drawn. */
export function foldedUntil({ starts, hidden }: StepFolds, start: number): number | null {
  if (!hidden.has(start)) return null;
  let last = start;
  while (hidden.has(last + 1) && !starts.has(last + 1)) last++;
  return last;
}

/** The steps after a tap on the line of a fold. */
export function tapFold(steps: Steps, key: string): Steps {
  let tapped: StepFold | undefined;
  return new Map(Array.from(steps, ([id, fold]) => [id, fold?.key === key ? (tapped ??= { ...fold, open: !fold.open }) : fold]));
}

/** The agent has gone on since `steps` were drawn. */
function wentOn(timeline: readonly TimelineItem[], steps: Steps): boolean {
  const newest = timeline.findLast(isStep);
  const message = newest?.kind === "run" ? newest.messages.at(-1) : newest?.message;
  return message !== undefined && !steps.has(slotOf(message));
}

/**
 * The folds of the chat on the screen.
 *
 * @param left which steps were in view when the reader left `chat` in the middle, asked for when they come back to it
 */
export function useStepFolds(timeline: readonly TimelineItem[], chat: string | null, viewport: RefObject<TranscriptViewport | null>, left: () => Steps | undefined) {
  const [tapped, setTapped] = useState<Steps | null>(null);
  const drawn = useRef({ chat: null as string | null, steps: NONE, tapped });
  const folds = useMemo(() => {
    const last = drawn.current;
    if (last.chat !== chat) return planStepFolds(timeline, left(), true);
    const steps = tapped && tapped !== last.tapped ? tapped : last.steps;
    return planStepFolds(timeline, steps, viewport.current?.isReading() === true || !wentOn(timeline, steps));
    // `left` is of the moment the chat is opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timeline, chat, tapped, viewport]);
  useLayoutEffect(() => {
    drawn.current = { chat, steps: folds.steps, tapped };
  }, [chat, folds, tapped]);
  const toggle = useCallback((key: string) => setTapped(tapFold(drawn.current.steps, key)), []);
  /** Opens the fold a step is behind. False when it is behind none. */
  const show = useCallback((slot: string): boolean => {
    const fold = drawn.current.steps.get(slot);
    if (!fold || fold.open) return false;
    toggle(fold.key);
    return true;
  }, [toggle]);
  return { folds, drawn, toggle, show };
}
