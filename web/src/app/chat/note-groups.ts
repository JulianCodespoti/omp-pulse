/**
 * Notes that follow each other share one row.
 *
 * An extension can leave a note each time the agent stops: a chat that was sent on a few times ended in four or five of them,
 * more of the screen than the answer above had left. What stands between two notes keeps them apart, and so does the line that
 * folds a turn's earlier steps.
 */
import { JOB_REPORT, type UiMessage } from "@/domain/messages";
import type { TimelineItem } from "@/domain/timeline";
import type { StepFolds } from "./step-folds";

/** These are drawn as cards of their own (MessageParts). */
const CARDS: ReadonlySet<string> = new Set(["async-notify", "advisor", JOB_REPORT]);

export interface NoteGroups {
  /** Where each row is drawn, at its first note, with all of its notes. */
  readonly notes: ReadonlyMap<number, readonly UiMessage[]>;
  /** The other notes, which have no row. */
  readonly joined: ReadonlySet<number>;
}

const noteOf = (item: TimelineItem | undefined): UiMessage | null =>
  item?.kind === "message" && item.message.role === "assistant" && item.message.customType !== undefined
    && !CARDS.has(item.message.customType) && item.message.parts.every(({ kind }) => kind === "text") ? item.message : null;

export function groupNotes(timeline: readonly TimelineItem[], { starts, hidden }: Pick<StepFolds, "starts" | "hidden">): NoteGroups {
  const notes = new Map<number, UiMessage[]>();
  const joined = new Set<number>();
  let first = 0;
  timeline.forEach((item, index) => {
    const note = noteOf(item);
    if (!note || hidden.has(index)) return;
    const group = joined.has(index - 1) || notes.has(index - 1) ? notes.get(first) : undefined;
    if (group && group[0]!.customType === note.customType && !starts.has(index)) {
      group.push(note);
      joined.add(index);
    } else {
      notes.set(first = index, [note]);
    }
  });
  return { notes, joined };
}
