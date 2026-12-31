/**
 * The one ordered record of an open conversation.
 *
 * Everything the phone knows of a chat reaches the screen through `applyChange`:
 * the rows kept on the device, pages of the session file, lines as they are
 * written, the reply being streamed, tool progress, messages sent from here.
 * Until this module each of those had its own way into the list, some twenty
 * places that appended, merged or replaced it, and the order they happened to
 * arrive in was the order on screen: turns swapped, replies doubled or
 * vanished, a chat reloaded under its reader.
 *
 * What decides a row's place is where omp put it:
 *
 *   lines    an unbroken run of the session file, every branch included
 *   unsaved  replies that finished and messages omp has taken, in that order,
 *            whose line has not been read back yet
 *   live     the reply being written
 *   waiting  messages sent from this phone that omp has not taken yet
 *
 * A page speaks for the stretch of file it covers and for nothing else: rows
 * outside it stay, rows inside it that it does not contain go. A page that
 * does not touch the held run changes no row; `heard` then lies past `to`, and
 * the controller reads what is between them.
 */
import {
  applyToolResults, inheritSlot, mergeToolParts, resultOf, typedText,
  type Transcript, type UiMessage, type UiPart, type UiToolResult,
} from "../domain/messages";
import type { OmpEntry } from "../domain/protocol";
import { otherReply, sameReply } from "../domain/reply-identity";
import { predictedReplies } from "../domain/reply-offer";
import { filterAbandoned, GOTO_CUSTOM_TYPE, type BranchEntry } from "./branch-view";

export type ToolPart = Extract<UiPart, { kind: "tool" }>;

export interface TranscriptLine extends BranchEntry {
  /** The revision that came with these bytes, kept even in a cached page. */
  readonly replyRevision?: string;
  /** A side request, never a message. Keep it with the receipt across page joins. */
  readonly replyChoices?: readonly string[];
  /** What the line draws. Null for one that only holds its place in the tree, or whose row was shed. */
  readonly row: UiMessage | null;
  /**
   * What the line said was let go because the reader is far above it. The line
   * itself stays: which branch the conversation is on is decided at the newest
   * line. So does which reply it was, or news of it heard late would make a
   * copy, and what was sent, or a message would seem never to have run. A
   * tool's result is let go with the row that showed it.
   */
  readonly shed?: Partial<Pick<UiMessage, "role" | "responseKey" | "startKey" | "startedAt" | "createdAt">> & { readonly sent?: UiMessage };
  /** Byte offset of the line, where one is known: the first line of each page. The run can only be cut there. */
  readonly at?: number;
  /** Results that calls made above this line got below it. Their page can be let go and read again, and does not have them. */
  readonly results?: readonly UiToolResult[];
}

/** A stretch of the session file as it was read. */
export interface TranscriptPage {
  readonly lines: readonly TranscriptLine[];
  /** Byte offset of its first line; null at the beginning of the file. */
  readonly from: number | null;
  /** Byte offset just past its last line. */
  readonly to: number;
  /** The page was asked for as what follows, or what precedes, this line. */
  readonly after?: string;
  /** A forward read stopped short of the end of the file. */
  readonly more?: boolean;
  /** Null only for a backward read at a line with no id (e.g. a title). */
  readonly before?: string | null;
  /** The daemon sent it as the file grew: the file reaches this far now. A page can be from before a rewrite made it shorter. */
  readonly isNews?: boolean;
}

/** What else is known of the messages waiting here, to tell which of them omp took. */
export interface WaitingSends {
  /** Those the computer is not known to have, by id. */
  readonly unconfirmed?: ReadonlySet<string>;
  /** The words of everything sent from here, shown or not. */
  readonly words?: ReadonlySet<string>;
  /** When omp made a message of each that the computer has, on the phone's clock. */
  readonly made?: ReadonlyMap<string, readonly [from: number, to: number]>;
  /** A turn that finished before the new window began, on the computer's clock. */
  readonly completed?: ReadonlyMap<string, number>;
}

export type TranscriptChange =
  /**
   * `alone`: hold this page and nothing else from the file. `clockShift` is
   * the phone's clock minus the computer's, for telling a message just sent
   * from an older one with the same words.
   */
  | ({ type: "page"; page: TranscriptPage; alone?: boolean; clockShift?: number } & WaitingSends)
  /** Lines were lost or the file was rewritten: offsets heard before say nothing now. */
  | { type: "adrift" }
  /** The file goes on past the held run, too far to read while the reader is elsewhere. */
  | { type: "behind" }
  /** The reply being written, as it stands. `begins`: omp announced it as a new one. */
  | { type: "reply"; reply: UiMessage; begins?: boolean }
  | { type: "reply-end"; reply: UiMessage }
  /** The turn is over, with or without word of how its last reply ended. */
  | { type: "idle" }
  /** The child that supplied the pending replies is no longer the writer. */
  | { type: "child-ended" }
  | { type: "call"; part: ToolPart }
  | { type: "results"; results: readonly UiToolResult[] }
  /** `waits`: a turn was already running, so the reply after this one is not its answer. */
  | { type: "sent"; message: UiMessage; waits: boolean }
  /**
   * omp took a message, the user's own when `text` is given; the next reply answers it. `at`: when it was made, which for one
   * that waited in omp's queue is long before, on the computer's clock. `toldAt`: when omp told of it, on the phone's.
   */
  | ({ type: "taken"; text: string | null; startKey?: string; at?: number; clockShift?: number; toldAt?: number } & WaitingSends)
  /** Sent messages that came back: one per text, or by id. */
  | { type: "withdrawn"; texts?: readonly string[]; id?: string }
  | { type: "retry"; attempt: number }
  /** Let go of rows at one end, but never past `spare`, the entry on screen that is nearest to it. */
  | { type: "window"; max: number; keep: "newest" | "oldest"; spare?: string };

type Copy = UiMessage & {
  /** Drained by an idle frame or a new owner. Nobody said how it ended. */
  readonly unfinished?: boolean;
  /** The child that was writing this reply is no longer the writer. */
  readonly childEnded?: boolean;
  /** A line heard beyond a hole cannot replace its local copy until we read that far. */
  readonly acrossGap?: { id: string; at: number };
  /** The reply after this prompt began but the phone missed everything it said. */
  readonly answeredBy?: number;
};

export interface TranscriptRecord {
  readonly lines: readonly TranscriptLine[];
  readonly from: number | null;
  readonly to: number;
  /** The furthest offset the daemon has mentioned. */
  readonly heard: number;
  readonly adrift: boolean;
  readonly behind: boolean;
  readonly unsaved: readonly Copy[];
  readonly waiting: readonly UiMessage[];
  readonly live: UiMessage | null;
  /** The running turn answers something already: what waits here is not what the next reply is about. */
  readonly asked: boolean;
  /** Results heard outside the file, and progress, of calls whose reply is not held. */
  readonly results: readonly UiToolResult[];
  readonly calls: readonly ToolPart[];

  // Worked out from the above, in `present`.
  readonly leaf: string | null;
  readonly abandoned: ReadonlySet<string>;
  /** What was sent and the chat does not show: in turns a tree move left behind, or further down than the rows held. omp had it. */
  readonly left: readonly UiMessage[];
  /** Rows of `lines` on the branch, down to the first one shed. */
  readonly saved: readonly UiMessage[];
  /** Rows of `lines` on the branch below those. */
  readonly below: number;
  /** Index in `lines` of the last one with a known offset before the shed rows, where reading them back starts; -1 while none are. */
  readonly gap: number;
  /** A job report overtook the stream. Its reply is among the rows, not below them. */
  readonly liveInRows: boolean;
  /** What the chat shows above the separate streaming row, if any. */
  readonly messages: readonly UiMessage[];
}

export const EMPTY_TRANSCRIPT: TranscriptRecord = {
  lines: [], from: null, to: 0, heard: 0, adrift: false, behind: false,
  unsaved: [], waiting: [], live: null, asked: false, results: [], calls: [],
  leaf: null, abandoned: new Set(), left: [], saved: [], below: 0, gap: -1, liveInRows: false, messages: [],
};

const MAX_LOOSE_RESULTS = 500;
const MAX_LOOSE_CALLS = 64;
/** The two clocks can drift this far between frames; a row saved this much "before" the send is still its own. */
const CLOCK_SLACK_MS = 1_000;

/** Join entries of the session file to what they draw. */
export function pageOf(
  entries: readonly OmpEntry[], drawn: Pick<Transcript, "rows" | "orphanResults">,
  range: Omit<TranscriptPage, "lines">,
): TranscriptPage {
  return {
    ...range,
    lines: entries.map((entry, index) => ({
      id: entry.id, type: entry.type, customType: entry.customType, parentId: entry.parentId, activeLeafId: entry.activeLeafId,
      ...(typeof entry.replyRevision === "string" ? { replyRevision: entry.replyRevision } : {}),
      ...(entry.type === "model_usage" && typeof entry.composerPrediction === "string"
        ? { replyChoices: predictedReplies(entry.composerPrediction) } : {}),
      row: drawn.rows[index] ?? null,
      ...(index === 0 ? { at: range.from ?? 0, ...(drawn.orphanResults.length > 0 ? { results: drawn.orphanResults } : {}) } : {}),
    })),
  };
}

/** The last assistant answer owns the prediction. Later UI or usage records
 * move the leaf without answering it. Resolve against the joined branch, not
 * the last network packet, which may contain only those records. */
export function replyReceipt(held: TranscriptRecord): TranscriptLine | undefined {
  const tail = held.messages.at(-1);
  if (!held.leaf || held.below || held.behind || tail?.role !== "assistant" || !tail.sourceEntryId) return;
  const parent = tail.sourceEntryId;
  const lines = held.lines;
  let candidate: TranscriptLine | undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.id) continue;
    const active = !held.abandoned.has(line.id);
    if (line.id === parent) return active ? candidate : undefined;
    if (active && line.customType === GOTO_CUSTOM_TYPE) return;
    if (candidate || line.type !== "model_usage" || line.parentId !== parent || !line.replyChoices?.length) continue;
    // Desktop can append a UI marker during prediction. omp then leaves
    // the receipt off the chain, naming the marker it kept instead. A
    // marker from a different branch or the parent itself is not an offer.
    const marker = line.activeLeafId;
    if (marker === undefined || marker === line.id) {
      if (active) candidate = line;
    } else if (typeof marker === "string" && marker !== parent && !held.abandoned.has(marker)) {
      const at = lines.findLastIndex(row => row.id === marker);
      if (at >= 0 && at < i && at > lines.findLastIndex(row => row.id === parent)) candidate = line;
    }
  }
}

/** The run from the line at `cut` on. */
export function runFrom(lines: readonly TranscriptLine[], cut: number): readonly TranscriptLine[] {
  if (cut === 0) return lines;
  const [first, ...rest] = lines.slice(cut);
  // omp has every result of a reply before it writes the next one, so only the last reply above can have some below. How a
  // command in the background ended is written whenever that was.
  const above = lines.slice(0, cut), caller = above.findLast(({ row }) => !!row?.parts.some((part) => part.kind === "tool"));
  const known = above.flatMap((line) => line.row?.parts.flatMap((part) =>
    (part.kind === "tool" && (line === caller || part.late) ? resultOf(part) : null) ?? []) ?? []);
  return [{ ...first!, results: allResults(first!.results, known) }, ...rest];
}
function allResults(some: readonly UiToolResult[] | undefined, others: readonly UiToolResult[] | undefined): readonly UiToolResult[] | undefined {
  return some?.length && others?.length ? [...new Map([...some, ...others].map((result) => [result.callId, result] as const)).values()] : some ?? others;
}

export function applyChange(held: TranscriptRecord, change: TranscriptChange): TranscriptRecord {
  const next = reduce(held, change);
  return next === held ? held : present(held, next);
}

function reduce(held: TranscriptRecord, change: TranscriptChange): TranscriptRecord {
  switch (change.type) {
    case "page": return takePage(held, change);
    case "adrift": return held.adrift && held.heard === 0 ? held : { ...held, adrift: true, heard: 0 };
    case "behind": return held.behind ? held : { ...held, behind: true };
    case "reply": return takeReply(held, change.reply, change.begins === true);
    case "reply-end": return endReply(held, change.reply);
    case "idle": {
      const next = finishLive(held);
      return next.asked ? { ...next, asked: false } : next;
    }
    case "child-ended":
      return !held.unsaved.some(row => row.unfinished) ? held : {
        ...held, unsaved: held.unsaved.map(row => row.unfinished ? { ...row, childEnded: true } : row),
      };
    // A tool at work is work on something already asked, though the turn's own start was never heard.
    case "call": return takeCall(held.asked ? held : { ...held, asked: true }, change.part);
    case "results": return settleCalls(held, change.results);
    case "sent": {
      const { message, waits } = change;
      return [...held.waiting, ...held.unsaved].some((row) => row.id === message.id) ? held
        : { ...held, waiting: [...held.waiting, message], asked: waits };
    }
    case "taken": return takeMessage(held, change);
    case "withdrawn": return withdraw(held, change);
    case "retry": return markRetried(held, change.attempt);
    case "window": return trim(held, change);
  }
}

/** The copy of this reply the record holds unsaved: its row keeps its id, its place and what is known of its calls. */
export function heldReply(held: TranscriptRecord, reply: UiMessage, begins = false): UiMessage | null {
  const { live } = held;
  // An update that names nothing continues the reply being written; one that names another does not.
  if (live && (sameReply(live, reply) || (!begins && !otherReply(live, reply)))) return live;
  return held.unsaved.find((row) => sameReply(row, reply)) ?? null;
}

export function heldCall(held: TranscriptRecord, callId: string): ToolPart | undefined {
  const call = (row: UiMessage | null) => row?.parts.find((part): part is ToolPart => part.kind === "tool" && part.callId === callId);
  const found = call(held.live);
  if (found) return found;
  for (let i = held.unsaved.length - 1; i >= 0; i--) {
    const part = call(held.unsaved[i]!);
    if (part) return part;
  }
  for (let i = held.lines.length - 1; i >= 0; i--) {
    const part = call(held.lines[i]!.row);
    if (part) return part;
  }
  return held.calls.find((part) => part.callId === callId);
}

/** A message sent from this phone, shown before the file has it. */
export function isSentHere(row: UiMessage): boolean {
  return row.role === "user" && !row.sourceEntryId && row.id.startsWith("local:");
}
/** Whether what omp took or saved, `at` on the phone's clock, is this sent message: the same words, and not from before they were sent. */
function isSame(sent: UiMessage, text: string, at = Infinity): boolean {
  return sent.text.trim() === text.trim() && at + CLOCK_SLACK_MS >= (sent.createdAt?.getTime() ?? 0);
}
/**
 * Which of the messages sent from here this one is. One the computer is known
 * to have goes before one that may never have reached it: sent twice because
 * the first send was lost, the second is the one omp took. One that omp made
 * into a message at `madeAt` goes before both, in other words too when it is a
 * command: a prompt template stands for more. One it got later is not it.
 */
function sentAs(
  rows: readonly (Copy | null)[], text: string, at: number | undefined, madeAt: number | undefined, { unconfirmed, words, made }: WaitingSends,
): number {
  const span = (row: UiMessage) => madeAt === undefined ? undefined : made?.get(row.id);
  const exact = rows.findLastIndex((row) => {
    const during = row && !row.acrossGap && span(row);
    return !!during && during[0] <= madeAt! && madeAt! <= during[1] && (isSame(row, text, at) || row.text.startsWith("/") && !words?.has(text.trim()));
  });
  if (exact >= 0) return exact;
  let doubtful = -1;
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    if (!row || row.acrossGap || !isSentHere(row) || !isSame(row, text, at) || madeAt! < (span(row)?.[0] ?? -Infinity)) continue;
    if (!unconfirmed?.has(row.id)) return index;
    if (doubtful < 0) doubtful = index;
  }
  return doubtful;
}

// ---- pages ---------------------------------------------------------------------

interface Joined {
  readonly lines: readonly TranscriptLine[];
  readonly from: number | null;
  readonly to: number;
  /** Indexes in `lines` the record did not hold. */
  readonly added: readonly number[];
  /** From here on `lines` is newer than everything the record held. */
  readonly newer: number;
  /** `to` was read from the file now, and not carried over from before lines were lost or moved. */
  readonly isCurrent: boolean;
}

/**
 * On a busy desktop the news that omp took a prompt can queue behind hundreds
 * of later writes. Keep its actual place if we see the line across a hole,
 * or jumping past it puts the prompt back below the newest reply. Remember
 * only the id and write time, once per taken message, never the page.
 */
function seenAcrossGap(copies: readonly Copy[], lines: readonly TranscriptLine[]): readonly Copy[] {
  if (!copies.some(isSentHere)) return copies;
  let next = copies;
  for (const { id, row } of lines) {
    if (!id || !row?.createdAt) continue;
    const text = typedText(row);
    if (text === null || next.some((copy) => copy.acrossGap?.id === id)) continue;
    const at = row.createdAt.getTime();
    // A skill has no startKey. Its request and timestamp, not its expanded text, identify it.
    const index = next.findIndex((copy) => isSentHere(copy) && !copy.acrossGap && (sameReply(copy, row)
      || row.customType === "skill-prompt" && copy.startedAt === at && copy.text === text));
    if (index >= 0) next = next.with(index, { ...next[index]!, acrossGap: { id, at } });
  }
  return next;
}

function takePage(held: TranscriptRecord, { page, alone, clockShift = 0, ...sends }: Extract<TranscriptChange, { type: "page" }>): TranscriptRecord {
  const heard = page.isNews ? Math.max(held.heard, page.to) : held.heard;
  // Rows from a copy that does not know where they stand end at 0, as an empty record does: any page read takes over from
  // them. Not lines the file has just gained: before its first page, they showed an empty chat.
  const joined = alone || (held.to === 0 && !page.isNews) ? hold(held, page) : join(held, page);
  if (!joined) {
    const unsaved = seenAcrossGap(held.unsaved, page.lines);
    // The newest lines of the file as it is now touch none of these. It goes on past these then, and where they end says nothing.
    if (!page.isNews && page.after === undefined && page.before === undefined) return { ...held, unsaved, heard: Math.max(heard, page.to), adrift: true };
    return heard === held.heard && unsaved === held.unsaved ? held : { ...held, unsaved, heard };
  }
  const next = settleCalls(settleCopies({
    ...held, lines: joined.lines, from: joined.from, to: joined.to, heard, adrift: held.adrift && !joined.isCurrent,
    // Publish the gap with its rows. Clearing it even briefly put live
    // replies under a partial page and let a resync skip the rest. A page
    // overtaken by another read says nothing about what still follows.
    behind: !joined.isCurrent ? held.behind : page.more === true || (!alone && held.behind && joined.to < heard),
  }, joined, clockShift, sends, alone === true && page.from !== null), resultsFor(joined.lines));
  // What is written below rows the reader has left behind waits there with them.
  const gap = next.lines.findIndex((line) => line.shed);
  return gap < 0 ? next : { ...next, lines: next.lines.map((line, index) => index > gap ? shed(line) : line) };
}

/** The page by itself. Rows it shares with the held run keep their identity, so they are not drawn again. */
function hold(held: TranscriptRecord, page: TranscriptPage): Joined {
  const known = new Map<string, TranscriptLine>();
  for (const line of held.lines) if (line.id !== undefined) known.set(line.id, line);
  const added: number[] = [];
  let newer = 0;
  const lines = page.lines.map((line, index) => {
    const prior = line.id === undefined ? undefined : known.get(line.id);
    if (prior) newer = index + 1;
    else added.push(index);
    return prior ? renewLine(line, prior) : line;
  });
  return { lines, from: page.from, to: page.to, added, newer, isCurrent: true };
}

/** The held run with the page laid over it, or null when lines neither has lie between them. */
function join(held: TranscriptRecord, page: TranscriptPage): Joined | null {
  const known = new Map<string, number>();
  held.lines.forEach((line, index) => { if (line.id !== undefined) known.set(line.id, index); });
  /** First and last line both have: where they are held, and where they are on the page. */
  let first = Infinity, last = -1, head = -1, tail = -1;
  page.lines.forEach((line, index) => {
    const at = line.id === undefined ? undefined : known.get(line.id);
    if (at === undefined) return;
    if (head < 0) head = index;
    tail = index;
    first = Math.min(first, at);
    last = Math.max(last, at);
  });

  if (head < 0) {
    const { length } = held.lines, whole = page.lines.map((_, index) => index);
    if (page.after !== undefined ? page.after === held.lines.at(-1)?.id : page.isNews && !held.adrift && (page.from ?? 0) === held.to) {
      // Pruning can put a different reply at exactly the same byte, even
      // with the same last 64 bytes the watcher checks. An unknown parent
      // could be a move further back or a hole. Let the read after our last
      // id decide before filterAbandoned throws away the entire held run.
      if (page.isNews && length > 0) {
        for (const index of whole) {
          const { id, parentId } = page.lines[index]!;
          if (typeof parentId === "string" && parentId && !known.has(parentId)) return null;
          if (id) known.set(id, length + index);
        }
      }
      return {
        lines: whole.length > 0 ? [...held.lines, ...page.lines] : held.lines,
        from: held.from, to: page.to, added: whole.map((index) => length + index), newer: length, isCurrent: true,
      };
    }
    // Only an earlier-page request can prepend. A new tail can happen to end
    // at the cached start after a rewrite, putting new replies above old ones.
    const firstId = held.lines[0]?.id;
    if (page.before === null ? firstId === undefined && page.to === held.from : page.before !== undefined && page.before === firstId) {
      return {
        lines: whole.length > 0 ? [...page.lines, ...held.lines] : held.lines,
        from: page.from, to: held.to, added: whole, newer: Infinity, isCurrent: false,
      };
    }
    return null;
  }

  // Lines without an id (a title line) cannot be compared, so they say nothing about what lies around them.
  const above = first > 0 && !page.lines.slice(0, head).some((line) => line.id !== undefined);
  const under = last < held.lines.length - 1 && !page.lines.slice(tail + 1).some((line) => line.id !== undefined);
  const lines = above ? held.lines.slice(0, first) : [];
  const added: number[] = [];
  let newer = Infinity;
  for (let index = above ? head : 0; index < (under ? tail + 1 : page.lines.length); index++) {
    const line = page.lines[index]!;
    const at = line.id === undefined ? undefined : known.get(line.id);
    if (at === undefined) {
      if (index > tail) newer = Math.min(newer, lines.length);
      added.push(lines.length);
    }
    lines.push(at === undefined ? line : renewLine(line, held.lines[at]!));
  }
  // The page ends where the next held line starts.
  if (under) lines.push({ ...held.lines[last + 1]!, at: page.to }, ...held.lines.slice(last + 2));
  return { lines, from: above ? held.from : page.from, to: under ? held.to : page.to, added, newer, isCurrent: !under };
}

function renewLine(next: TranscriptLine, prior: TranscriptLine): TranscriptLine {
  return { ...next, row: next.row && prior.row ? renew(next.row, prior.row) : next.row, at: next.at ?? prior.at, results: allResults(prior.results, next.results) };
}

/**
 * The newer copy of a row in the older one's place: same slot on screen, same
 * Markdown policy, and what only this phone saw of its calls and its retry.
 * An unchanged row stays the same object, so reading a page again draws nothing.
 */
function renew(next: UiMessage, prior: UiMessage): UiMessage {
  let row = inheritSlot(mergeToolParts(next, prior), prior);
  if (prior.eagerMarkdown && !row.eagerMarkdown) row = { ...row, eagerMarkdown: true };
  if (prior.retry && !row.retry) row = { ...row, retry: prior.retry };
  return alike(row, prior) ? prior : row;
}

/** Same content, treating an absent field and an undefined one alike. */
function alike(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (a instanceof Date || b instanceof Date) return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => alike(item, b[index]));
  }
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>;
  for (const key in left) if (!alike(left[key], right[key])) return false;
  for (const key in right) if (right[key] !== undefined && !(key in left)) return false;
  return true;
}

/**
 * Let the lines just read take over from the copies the phone was showing in
 * their place. The run has no holes, so a copy it goes on past without is not
 * coming: omp keeps an empty failed reply to itself. `cut`: the run starts
 * below what was held, and a copy older than its first row stands above it. A
 * message omp took has no other place than here until its line is read.
 */
function settleCopies(
  held: TranscriptRecord, { added, newer }: Joined, clockShift: number, sends: WaitingSends, cut: boolean,
): TranscriptRecord {
  const { live } = held, ends = held.unsaved.length;
  if (!live && ends === 0 && held.waiting.length === 0) return held;
  /** In the order omp writes them; each leaves once its line is held. */
  const copies: (Copy | null)[] = [...held.unsaved, ...held.waiting, live];
  const claimed = new Map<number, UiMessage>();
  /** On omp's clock: when the newest saved reply began, and when the newest message was taken. */
  let replied = -Infinity, taken = -Infinity;
  let answered = -1, { asked } = held;
  for (const index of added) {
    const row = held.lines[index]!.row;
    if (!row) continue;
    const typed = typedText(row);
    let at = -1;
    if (typed === null) {
      if (index >= newer) replied = Math.max(replied, row.startedAt ?? -Infinity);
      at = copies.findIndex((copy) => copy !== null && sameReply(copy, row));
      if (at >= 0) answered = Math.max(answered, Math.min(at, ends));
    } else {
      const savedAt = row.createdAt && row.createdAt.getTime() + clockShift;
      if (index >= newer) {
        taken = Math.max(taken, row.createdAt?.getTime() ?? -Infinity);
        // Either omp took the first message waiting here, or another went before it.
        const first = held.waiting[0];
        if (first && isSame(first, first.text, savedAt)) asked = true;
      }
      // One sent here can be further up as well: read back to, or left behind by a tree move and never shown.
      at = copies.findIndex((copy) => copy !== null && (copy.acrossGap ? copy.acrossGap.id === row.sourceEntryId : sameReply(copy, row)));
      const madeAt = row.startedAt ?? row.createdAt?.getTime();
      if (at < 0) at = sentAs(copies, typed, savedAt, madeAt && madeAt + clockShift, sends);
    }
    if (at < 0) continue;
    claimed.set(index, renew(row, copies[at]!));
    copies[at] = null;
  }
  const start = cut ? held.lines.find((line) => line.row?.createdAt)?.row?.createdAt : undefined;
  const isPast = (copy: Copy): boolean => {
    if (copy.role === "assistant") return copy.startedAt !== undefined
      && (copy.startedAt < replied || copy.startedAt + (copy === live ? 0 : copy.duration ?? 0) < taken);
    if (!start) return false;
    if (copy.acrossGap) return copy.acrossGap.at < start.getTime();
    // The frame saying omp took this prompt may itself have waited behind
    // a long run of work. Its answer and receipt share the file's clock.
    const by = Math.min(copy.answeredBy ?? Infinity, sends.completed?.get(copy.id) ?? Infinity);
    if (copy.startedAt !== undefined && copy.startedAt <= by && by < start.getTime()) return true;
    return copy.takenAt !== undefined && copy.takenAt + CLOCK_SLACK_MS < start.getTime() + clockShift;
  };
  const past = copies.map((copy) => copy !== null && isPast(copy));
  // omp saves a message before the reply to it: one it took is in the file by then, in other words or further up.
  answered = Math.max(answered, Math.min(ends, copies.findLastIndex((copy, index) => copy?.role === "assistant" && past[index])));
  const unsaved: Copy[] = [], waiting: UiMessage[] = [];
  copies.slice(0, -1).forEach((copy, index) => {
    if (!copy) return;
    if (index >= ends) waiting.push(copy);
    else if (!past[index] && !(index < answered && isSentHere(copy))) unsaved.push(copy);
  });
  const last = copies.at(-1) ?? null;
  return {
    ...held, asked, live: past.at(-1) ? null : last,
    lines: claimed.size === 0 ? held.lines : held.lines.map((line, index) => claimed.has(index) ? { ...line, row: claimed.get(index)! } : line),
    unsaved: unsaved.length === ends ? held.unsaved : unsaved,
    waiting: waiting.length === held.waiting.length ? held.waiting : waiting,
  };
}

// ---- the running turn ------------------------------------------------------------

/**
 * Whether there is nothing more to hold of this reply. The file has it, or it
 * began before every reply held, so its line is further up: events can queue
 * behind the page that already covers them. Or it is empty and the file has a
 * later one: omp writes no empty failure, so one held then would stand under
 * the retry for good. Nor can one stand under a message omp took since: it is
 * written before that, or never will be, as when its process died.
 * Looks no further back than a reply that started before it.
 */
function isSettled({ lines, from }: TranscriptRecord, reply: UiMessage): boolean {
  const isEmpty = !reply.text && reply.parts.length === 0;
  let later = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!, row = line.row ?? line.shed;
    if (line.row && typedText(line.row) !== null && line.row.createdAt && line.row.createdAt.getTime() > reply.startedAt!) return true;
    if (row?.role !== "assistant") continue;
    if (sameReply(row, reply)) return true;
    if (!row.startKey || !reply.startKey) continue;
    if (row.startedAt! < reply.startedAt!) return later && isEmpty;
    later = true;
  }
  return later && (from !== null || isEmpty);
}

/** A reply as this phone heard it, in the place of the copy it goes on from. */
function heardReply(reply: UiMessage, copy: UiMessage | null): UiMessage {
  const row = reply.eagerMarkdown ? reply : { ...reply, eagerMarkdown: true };
  return copy ? renew(row, copy) : row;
}

function takeReply(held: TranscriptRecord, reply: UiMessage, begins: boolean): TranscriptRecord {
  const { live } = held;
  const copy = heldReply(held, reply, begins);
  // The same reply, further on: the path every token takes.
  if (copy && copy === live) return placeCalls({ ...held, live: heardReply(reply, copy) }, reply);
  // The last reply's end was lost: what was heard of it is all there is until its line arrives.
  const next = finishLive(held);
  if (isSettled(next, reply)) return next;
  // A copy means the reply was taken for finished and was not.
  return placeCalls({ ...next, unsaved: next.unsaved.filter((row) => row !== copy), asked: true, live: heardReply(reply, copy) }, reply);
}

function endReply(held: TranscriptRecord, reply: UiMessage): TranscriptRecord {
  const copy = heldReply(held, reply);
  const next = held.live && held.live !== copy ? finishLive(held) : { ...held, live: null };
  if (isSettled(next, reply)) return next;
  const final = heardReply(reply, copy);
  const unsaved = copy && next.unsaved.includes(copy) ? next.unsaved.map((row) => row === copy ? final : row) : [...next.unsaved, final];
  return placeCalls({ ...next, unsaved, asked: true }, reply);
}

function finishLive(held: TranscriptRecord): TranscriptRecord {
  const { live } = held;
  if (!live) return held;
  const said = live.text || live.parts.length > 0 || live.errorMessage;
  if (!said) {
    // There is nothing to draw, but losing the start as well put the
    // preceding prompt below a whole later page of replies on waking.
    const at = live.startedAt;
    const unsaved = at === undefined || !held.unsaved.some(isSentHere) ? held.unsaved : held.unsaved.map(row =>
      isSentHere(row) && row.answeredBy === undefined && row.startedAt !== undefined && row.startedAt <= at
        ? { ...row, answeredBy: at } : row);
    return { ...held, live: null, unsaved };
  }
  // Even message_start carries stopReason: "stop". An idle frame draining
  // the stream is not message_end. Keep that distinction until its line
  // arrives, without losing an error that omp never writes to the file.
  const copy = live.errorMessage || live.stopReason === "error" || live.stopReason === "aborted"
    ? live : { ...live, unfinished: true };
  return { ...held, live: null, unsaved: [...held.unsaved, copy] };
}

function takeMessage(held: TranscriptRecord, { text, startKey, at, clockShift = 0, toldAt, ...sends }: Extract<TranscriptChange, { type: "taken" }>): TranscriptRecord {
  // Other messages (a background job reporting) can come while a reply is written.
  if (text === null) return held.asked ? held : { ...held, asked: true };
  // Its line can overtake the news of it. Heard again, it would claim the next message waiting with the same words.
  if (startKey && held.lines.some(({ row, shed }) => (row ?? shed)?.startKey === startKey)) return held;
  // omp takes the user's only once the reply before it is done.
  const next = finishLive(held);
  const made = at === undefined ? undefined : at + clockShift;
  const mine = sentAs(next.waiting, text, made, made, sends);
  if (mine < 0) return next.asked ? next : { ...next, asked: true };
  const row = next.waiting[mine]!;
  return {
    ...next, asked: true, waiting: next.waiting.toSpliced(mine, 1),
    unsaved: [...next.unsaved, { ...row, startedAt: at, ...(startKey ? { startKey } : {}), ...(toldAt !== undefined ? { takenAt: toldAt } : {}) }],
  };
}

function withdraw(held: TranscriptRecord, { texts = [], id }: Extract<TranscriptChange, { type: "withdrawn" }>): TranscriptRecord {
  const left = new Map<string, number>();
  for (const text of texts) if (text.trim()) left.set(text.trim(), (left.get(text.trim()) ?? 0) + 1);
  const stays = (row: UiMessage): boolean => {
    if (row.id === id) return false;
    const count = isSentHere(row) ? left.get(row.text.trim()) ?? 0 : 0;
    if (count > 0) left.set(row.text.trim(), count - 1);
    return count === 0;
  };
  // omp still had these in its queue, so the ones it has not taken go first.
  const waiting = held.waiting.filter(stays), unsaved = held.unsaved.filter(stays);
  return waiting.length === held.waiting.length && unsaved.length === held.unsaved.length ? held : { ...held, waiting, unsaved };
}

function markRetried(held: TranscriptRecord, attempt: number): TranscriptRecord {
  const isReply = (row: UiMessage) => row.role === "assistant";
  const failed = held.unsaved.findLast(isReply) ?? held.saved.findLast(isReply);
  if (!failed?.errorMessage || failed.retry || failed.stopReason === "aborted") return held;
  const marked: UiMessage = { ...failed, retry: { status: "superseded", attempt } };
  return {
    ...held,
    unsaved: held.unsaved.map((row) => row === failed ? marked : row),
    lines: held.lines.map((line) => line.row === failed ? { ...line, row: marked } : line),
  };
}

// ---- tool calls --------------------------------------------------------------------

function takeCall(held: TranscriptRecord, part: ToolPart): TranscriptRecord {
  const has = (row: UiMessage | null) => !!row?.parts.some((other) => other.kind === "tool" && other.callId === part.callId);
  const put = (row: UiMessage): UiMessage => ({ ...row, parts: row.parts.map((other) => other.kind === "tool" && other.callId === part.callId ? part : other) });
  if (has(held.live)) return { ...held, live: put(held.live!) };
  const at = held.unsaved.findLastIndex(has);
  if (at >= 0) return { ...held, unsaved: held.unsaved.with(at, put(held.unsaved[at]!)) };
  const on = held.lines.findLastIndex(({ row }) => has(row));
  if (on >= 0) return { ...held, lines: held.lines.with(on, { ...held.lines[on]!, row: put(held.lines[on]!.row!) }) };
  // The reply that made the call is still on its way, or above the window. A row of
  // its own would stand beside the real one once that arrived.
  return { ...held, calls: [...held.calls.filter((other) => other.callId !== part.callId), part].slice(-MAX_LOOSE_CALLS) };
}

/** Hand progress heard early to the replies that have now arrived; `within` when only that one can be new. */
function placeCalls(held: TranscriptRecord, within?: UiMessage): TranscriptRecord {
  if (within && !within.parts.some((part) => part.kind === "tool" && held.calls.some((call) => call.callId === part.callId))) return held;
  let next = held;
  for (const part of held.calls) {
    const loose = { ...next, calls: next.calls.filter((other) => other !== part) };
    const known = heldCall(loose, part.callId);
    if (known) next = known.state === "running" ? takeCall(loose, part) : loose;
  }
  return next;
}

/** What the held lines record of calls their rows still show running, here or in the background. */
function resultsFor(lines: readonly TranscriptLine[]): UiToolResult[] {
  const open = new Set<string>();
  for (const { row } of lines) for (const part of row?.parts ?? []) if (part.kind === "tool" && (part.state === "running" || part.job)) open.add(part.callId);
  return open.size === 0 ? [] : lines.flatMap(({ results }) => results?.filter(({ callId }) => open.has(callId)) ?? []);
}

function settleCalls(held: TranscriptRecord, results: readonly UiToolResult[]): TranscriptRecord {
  const next = placeCalls(held);
  if (results.length === 0 && next.results.length === 0) return next;
  const left = new Map([...next.results, ...results].map((result) => [result.callId, result] as const));
  const settle = (row: UiMessage): UiMessage => {
    const mine = row.parts.flatMap((part) => part.kind === "tool" ? left.get(part.callId) ?? [] : []);
    if (mine.length === 0) return row;
    for (const { callId } of mine) left.delete(callId);
    const settled = applyToolResults([row], mine).messages[0]!;
    return alike(settled, row) ? row : settled;
  };
  // A result follows its call closely: newest first finds it soonest.
  const live = next.live && settle(next.live);
  const unsaved = next.unsaved.toReversed().map(settle).toReversed();
  let lines: TranscriptLine[] | null = null;
  for (let i = next.lines.length - 1; i >= 0 && left.size > 0; i--) {
    const line = next.lines[i]!, row = line.row && settle(line.row);
    if (row !== line.row) (lines ??= next.lines.slice())[i] = { ...line, row };
  }
  return {
    ...next, live, lines: lines ?? next.lines, unsaved: unsaved.every((row, index) => row === next.unsaved[index]) ? next.unsaved : unsaved,
    results: results.length === 0 && left.size === next.results.length ? next.results : [...left.values()].slice(-MAX_LOOSE_RESULTS),
  };
}

// ---- the window ----------------------------------------------------------------------

/** Let go of rows at the end the reader is furthest from until `max` are left. Whole pages go, so it can be fewer. */
function trim(held: TranscriptRecord, { max, keep, spare }: Extract<TranscriptChange, { type: "window" }>): TranscriptRecord {
  let over = held.saved.length - max;
  if (over <= 0) return held;
  const shown = (line: TranscriptLine) => line.row !== null && !held.abandoned.has(line.id ?? "");
  if (keep === "newest") {
    let cut = 0;
    for (let i = 0; i < held.lines.length; i++) {
      const line = held.lines[i]!;
      if (line.at !== undefined) {
        cut = i;
        if (over <= 0) break;
      }
      if (spare !== undefined && line.id === spare) break;
      if (shown(line)) over--;
    }
    return cut === 0 ? held : { ...held, lines: runFrom(held.lines, cut), from: held.lines[cut]!.at! };
  }
  let cut = held.lines.length;
  for (let i = held.lines.length - 1; i > 0; i--) {
    const line = held.lines[i]!;
    if (spare !== undefined && line.id === spare) break;
    if (shown(line)) over--;
    if (line.at === undefined) continue;
    cut = i;
    if (over <= 0) break;
  }
  return held.lines.slice(cut).some((line) => line.row)
    ? { ...held, lines: held.lines.map((line, index) => index >= cut ? shed(line) : line) } : held;
}

/** When the newest message of the lines held was written, on whichever branch, on the computer's clock. */
export function writtenAt({ lines }: TranscriptRecord): number {
  for (let i = lines.length - 1; i >= 0; i--) {
    const { row, shed } = lines[i]!, at = (row ?? shed)?.createdAt;
    if (at) return at.getTime();
  }
  return -Infinity;
}

function shed(line: TranscriptLine): TranscriptLine {
  if (line.shed) return line;
  if (!line.row) return { ...line, shed: {} };
  const { role, responseKey, startKey, startedAt, createdAt } = line.row;
  return { ...line, row: null, shed: { role, responseKey, startKey, startedAt, createdAt, ...(typedText(line.row) !== null ? { sent: line.row } : {}) } };
}

// ---- what the chat shows ----------------------------------------------------------------

function beforeNote(reply: UiMessage, note: UiMessage | undefined): boolean {
  return reply.role === "assistant" && reply.startedAt !== undefined && !!note?.customType && typedText(note) === null
    && reply.startedAt < (note.createdAt?.getTime() ?? -Infinity);
}

/** A bundle can contain job reports written after the reply whose frames are
 * still in the socket queue. Keep both in order until the file settles the
 * reply. Never move a saved row past another saved row. */
function withReplies(saved: readonly UiMessage[], replies: readonly UiMessage[]): readonly UiMessage[] {
  if (!replies.length) return saved;
  if (!saved.at(-1)?.customType) return [...saved, ...replies];
  const tail: UiMessage[] = [];
  let end = saved.length;
  for (let i = replies.length - 1; i >= 0; i--) {
    const reply = replies[i]!;
    while (end > 0 && beforeNote(reply, saved[end - 1])) tail.push(saved[--end]!);
    tail.push(reply);
  }
  return [...saved.slice(0, end), ...tail.reverse()];
}

/** Work out what `held` shows. A list that comes out as it was stays the same array, so nothing is drawn for it. */
function present(before: TranscriptRecord, held: TranscriptRecord): TranscriptRecord {
  let { leaf, abandoned, left, saved, below, gap } = held;
  if (held.lines !== before.lines) {
    const branch = filterAbandoned(held.lines);
    leaf = branch.leaf;
    abandoned = new Set(branch.dropped);
    below = 0;
    gap = held.lines.findIndex((line) => line.shed);
    while (gap > 0 && held.lines[gap]!.at === undefined) gap--;
    left = unchanged(before.left, gap < 0 && abandoned.size === 0 ? [] : held.lines.flatMap(({ id, row, shed }) =>
      shed?.sent ?? (row && id && abandoned.has(id) && typedText(row) !== null ? row : [])));
    const rows: UiMessage[] = [];
    for (const line of branch.kept) {
      if (line.shed?.role || (below > 0 && line.row)) below++;
      else if (line.row) rows.push(line.row);
    }
    // Results alone can be left to read back: the call they answer is the last row held.
    if (gap >= 0) below = Math.max(below, 1);
    saved = unchanged(before.saved, rows);
  }
  const short = below > 0 || held.behind;
  const { live } = held;
  const liveInRows = !short && live !== null && beforeNote(live, saved.at(-1))
    && (!!live.text || live.parts.length > 0 || !!live.errorMessage || live.stopReason === "error");
  // The normal stream updates only the live bubble, not the list on every token.
  if (!liveInRows && !before.liveInRows && held.lines === before.lines && held.unsaved === before.unsaved
    && held.waiting === before.waiting && held.behind === before.behind) return held;
  // A job can report, or a shell command finish, while a reply is streaming,
  // so that line alone cannot settle the reply. Once the child is gone, a
  // later one in the file and no saved copy leave nothing to show below it.
  // Either can arrive first.
  if (held.unsaved.some((row) => row.childEnded)) {
    const later = saved.findLast((row) => (row.customType || row.execution) && row.createdAt)?.createdAt;
    if (later) {
      const unsaved = held.unsaved.filter((row) => !row.childEnded || row.startedAt === undefined
        || row.startedAt + (row.duration ?? 0) >= later.getTime());
      if (unsaved.length !== held.unsaved.length) held = { ...held, unsaved };
    }
  }
  // Newer rows cannot stand right under a window that stops short of them. What omp has not taken is not among them.
  const rows = short ? saved : withReplies(saved, liveInRows ? [...held.unsaved, live] : held.unsaved);
  const messages = unchanged(before.messages, held.waiting.length ? [...rows, ...held.waiting] : rows);
  return { ...held, leaf, abandoned, left, saved, below, gap, liveInRows, messages };
}

function unchanged(before: readonly UiMessage[], rows: readonly UiMessage[]): readonly UiMessage[] {
  return rows.length === before.length && rows.every((row, index) => row === before[index]) ? before : rows;
}
