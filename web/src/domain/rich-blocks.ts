/**
 * omp's rich blocks in a reply: `:::name Title` … `:::` containers and GitHub
 * `> [!NOTE]` callouts. Pure text in, a tree out; the renderer hands every run
 * of ordinary Markdown between them to Streamdown unchanged.
 *
 * The rules follow omp's own parser (packages/tui/src/text/markdown/directives.ts):
 * a closer ends the innermost block opened with as many colons, else the
 * innermost with fewer; an unclosed block runs to the end of its container;
 * colon lines inside code fences are code.
 */

export type CalloutName = "note" | "tip" | "important" | "warning" | "caution" | "insight";
type MemberName = "tab" | "column" | "card";
export type GroupName = "tabs" | "columns" | "cards";
export type RichBlockName = CalloutName | MemberName | "details" | "steps" | "stats" | "tree";

export type RichSegment =
  | { kind: "markdown"; text: string }
  | { kind: "block"; name: RichBlockName; title: string; body: string; closed: boolean }
  /** `loose`: formed from members written without their group. */
  | { kind: "group"; name: GroupName; members: RichSegment[]; loose: boolean };

const NAMES: Record<string, RichBlockName | GroupName> = {
  note: "note", info: "note", tip: "tip", hint: "tip", important: "important",
  warning: "warning", warn: "warning", caution: "caution", danger: "caution", error: "caution", insight: "insight",
  details: "details", fold: "details", tabs: "tabs", tab: "tab", columns: "columns", column: "column",
  cards: "cards", grid: "cards", card: "card", steps: "steps", timeline: "steps", stats: "stats", metrics: "stats", tree: "tree",
};
const GROUP_OF: Record<MemberName, GroupName> = { tab: "tabs", column: "columns", card: "cards" };
const MEMBER_OF: Record<GroupName, MemberName> = { tabs: "tab", columns: "column", cards: "card" };

export function isCallout(name: string): name is CalloutName {
  return name === "note" || name === "tip" || name === "important" || name === "warning" || name === "caution" || name === "insight";
}

/** Cheap gate: text without a match has no rich block and needs no parse. */
export const RICH_HINT_RE = /^ {0,3}(?:[-*+] +)?:{3,}[ \t]*[A-Za-z]|^ {0,3}>[ \t]*\[![A-Za-z]/m;

// A model sometimes opens a block as a list item (`- :::steps`). omp draws it
// inside the item; here it stands on its own, with its body dedented.
const OPENER = /^( {0,3}(?:[-*+] +)?)(:{3,})[ \t]*([A-Za-z][A-Za-z0-9-]*)(?=[ \t[]|$)(.*)$/;
const CLOSER = /^ *(:{3,})[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const ALERT = /^ {0,3}>[ \t]*\[!([A-Za-z][A-Za-z0-9-]*)\](.*)$/;
const QUOTED = /^ {0,3}>[ \t]?/;
/** A block marker still being typed: hidden until its line is complete. */
const PARTIAL_MARKER = /^ {0,3}(?:[-*+] +)?:{2,}[^\n]*$|^ {0,3}>[ \t]*\[(?:![^\]\n]*)?$/;

/** Index in `open` (colon counts, outermost first) of the block a closer ends, or -1. */
function closedIndex(open: readonly number[], colons: number): number {
  const same = open.lastIndexOf(colons);
  return same >= 0 ? same : open.findLastIndex((count) => count < colons);
}

/** Follow code fences line by line; true while `line` belongs to one. */
function fenceTracker(): (line: string) => boolean {
  let open: string | null = null;
  return (line) => {
    const marker = FENCE.exec(line);
    if (open !== null) {
      if (marker && marker[1]![0] === open[0] && marker[1]!.length >= open.length && !marker[2]!.trim()) open = null;
      return true;
    }
    if (!marker || (marker[1]![0] === "`" && marker[2]!.includes("`"))) return false;
    open = marker[1]!;
    return true;
  };
}

function dedent(lines: string[]): string {
  let shared = Infinity;
  for (const line of lines) if (line.trim()) shared = Math.min(shared, /^ */.exec(line)![0].length);
  return shared === 0 || shared === Infinity ? lines.join("\n") : lines.map((line) => line.slice(shared)).join("\n");
}

/**
 * Split `text` at its outermost rich blocks. `live`: the reply is still
 * arriving, so a half-typed marker on the last line is withheld. `inside`: the
 * text is the body of the group these members belong to.
 */
export function parseRichBlocks(text: string, live = false, inside?: MemberName): RichSegment[] {
  const lines = text.split("\n");
  if (live && PARTIAL_MARKER.test(lines.at(-1)!)) lines.pop();
  const segments: RichSegment[] = [];
  let plain: string[] = [];
  const flush = () => {
    if (plain.some((line) => line.trim())) segments.push({ kind: "markdown", text: plain.join("\n") });
    plain = [];
  };
  const inFence = fenceTracker();
  for (let at = 0; at < lines.length;) {
    const line = lines[at]!;
    if (inFence(line)) {
      plain.push(line);
      at++;
      continue;
    }
    const opener = OPENER.exec(line);
    const name = opener ? NAMES[opener[3]!.toLowerCase()] : undefined;
    if (opener && name) {
      flush();
      const open = [opener[2]!.length];
      const bodyFence = fenceTracker();
      const body: string[] = [];
      let closed = false;
      at++;
      for (; at < lines.length && !closed; at++) {
        const inner = lines[at]!;
        if (!bodyFence(inner)) {
          const closer = CLOSER.exec(inner);
          if (closer) {
            const index = closedIndex(open, closer[1]!.length);
            if (index === 0) {
              closed = true;
              continue;
            }
            if (index > 0) open.length = index;
          } else {
            const nested = OPENER.exec(inner);
            if (nested) open.push(nested[2]!.length);
          }
        }
        body.push(inner);
      }
      const title = opener[4]!.trim().replace(/^\[(.*)\]$/, "$1").trim();
      const content = dedent(body);
      if (name === "tabs" || name === "columns" || name === "cards") {
        segments.push({ kind: "group", name, loose: false, members: parseRichBlocks(content, live && !closed, MEMBER_OF[name]) });
      } else segments.push({ kind: "block", name, title, body: content, closed });
      continue;
    }
    const alert = ALERT.exec(line);
    const callout = alert ? NAMES[alert[1]!.toLowerCase()] : undefined;
    if (alert && callout && isCallout(callout)) {
      flush();
      const body: string[] = [];
      for (at++; at < lines.length && QUOTED.test(lines[at]!); at++) body.push(lines[at]!.replace(QUOTED, ""));
      segments.push({ kind: "block", name: callout, title: alert[2]!.trim(), body: body.join("\n"), closed: at < lines.length });
      continue;
    }
    plain.push(line);
    at++;
  }
  flush();
  return groupLoose(segments, inside);
}

/** Consecutive members outside a group form the group they were written for. */
function groupLoose(segments: RichSegment[], inside?: MemberName): RichSegment[] {
  const out: RichSegment[] = [];
  for (const segment of segments) {
    const group = segment.kind === "block" && segment.name !== inside ? GROUP_OF[segment.name as MemberName] : undefined;
    const last = out.at(-1);
    if (!group) out.push(segment);
    else if (last?.kind === "group" && last.name === group && last.loose) last.members.push(segment);
    else out.push({ kind: "group", name: group, loose: true, members: [segment] });
  }
  return out;
}

const ITEM = /^( {0,3})(?:[-*+]|\d{1,9}[.)])[ \t]+(.*)$/;

/**
 * The items of a `steps` or `stats` body, each with its continuation lines, or
 * null if it holds something else. Models sometimes leave the bullets out and
 * write one item per line.
 */
export function richItems(body: string): string[] | null {
  const written = body.split("\n").filter((line) => line.trim());
  if (written.length && !written.some((line) => ITEM.test(line))) {
    return written.every((line) => line.includes(" · ") || parseStep(line.trim()).state) ? written.map((line) => line.trim()) : null;
  }
  const items: string[][] = [];
  for (const line of body.split("\n")) {
    const item = ITEM.exec(line);
    if (item && item[1]!.length < 2) items.push([item[2]!]);
    else if (!line.trim()) items.at(-1)?.push("");
    else if (items.length === 0) return null;
    else items.at(-1)!.push(line);
  }
  return items.length ? items.map(([first, ...rest]) => `${first}\n${dedent(rest)}`.trim()) : null;
}

export type StepState = "done" | "failed" | "open";

/** `✓ Tests pass` → done. An item without a mark has none. */
export function parseStep(item: string): { state: StepState | null; text: string } {
  const match = /^(?:\*\*)?(✓|✔|✅|✗|✘|❌|○|◯|☐|\[[ xX]\])(?:\uFE0F)?[ \t]*/u.exec(item);
  if (!match) return { state: null, text: item };
  const mark = match[1]!;
  const bold = item.startsWith("**") ? "**" : "";
  return {
    state: /[✓✔✅]|\[[xX]\]/u.test(mark) ? "done" : /[✗✘❌]/u.test(mark) ? "failed" : "open",
    text: bold + item.slice(match[0].length),
  };
}

/** `240 → 61 ms · latency`: the figure, what it was before (in the same unit), and what it measures. */
export function parseStat(item: string): { value: string; before: string; label: string } {
  const [figure = "", ...labels] = item.split(/\s+·\s+/);
  const [first = "", ...rest] = figure.split(/\s*(?:→|->)\s*/);
  const after = rest.at(-1);
  return after === undefined
    ? { value: first.trim(), before: "", label: labels.join(" · ").trim() }
    : { value: after.trim(), before: /^[\d.,]+$/.test(first) ? first + (/^[\d.,]+(\s*[^\d\s(][^\s(]*)/.exec(after)?.[1] ?? "") : first.trim(), label: labels.join(" · ").trim() };
}
