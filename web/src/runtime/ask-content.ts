// What an agent wrote around its questions: the paragraphs, lists, tables,
// code and pictures that say what is asked and why.
//
// The daemon reads them out of the question's HTML and sends them as typed
// blocks (src/sessions/jsonl/ask_form/content.rs). This client draws the
// blocks itself: text stays text, and no markup of an agent's reaches the page.
// Pure and import-free so a plain Node test can exercise it.

/** A run of text in one style. A "\n" in it is a line break the agent wrote. */
export interface AskSpan {
  text: string;
  bold?: true;
  italic?: true;
  code?: true;
  mark?: true;
  strike?: true;
  sup?: true;
  sub?: true;
  /** An address; what opens it is decided where it is drawn. */
  href?: string;
}

export interface AskCell {
  blocks: AskBlock[];
  head?: true;
  columns?: number;
  rows?: number;
}

export type AskBlock =
  | { type: "text"; spans: AskSpan[]; heading?: true; quote?: true }
  | { type: "list"; items: AskBlock[][]; ordered?: true; start?: number }
  | { type: "table"; rows: AskCell[][] }
  | { type: "code"; text: string; lang?: string }
  | { type: "mermaid"; source: string }
  /** A picture by its address, as the agent wrote it. */
  | { type: "image"; src: string; alt: string }
  /** `svg` is document text to draw only as an image; `label` is literal text. */
  | { type: "svg"; svg: string; label: string }
  | { type: "rule" }
  /** A picture the computer could not send. */
  | { type: "missing"; label: string };

/** Lists in lists and tables in tables, past which only their text is kept. */
const MAX_DEPTH = 8;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

const STYLES = ["bold", "italic", "code", "mark", "strike", "sup", "sub"] as const;

export function parseAskSpans(raw: unknown): AskSpan[] {
  if (!Array.isArray(raw)) return [];
  const spans: AskSpan[] = [];
  for (const entry of raw) {
    const span = record(entry);
    if (!span || !text(span.text)) continue;
    const out: AskSpan = { text: text(span.text) };
    for (const style of STYLES) if (span[style] === true) out[style] = true;
    // The daemon passes on no script address; neither does this.
    if (text(span.href) && !/^\s*(?:javascript|data|vbscript):/i.test(text(span.href))) out.href = text(span.href);
    spans.push(out);
  }
  return spans;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 1 ? value : undefined;
}

function parseBlock(raw: unknown, depth: number): AskBlock | null {
  const block = record(raw);
  if (!block) return null;
  switch (block.type) {
    case "text": {
      const spans = parseAskSpans(block.spans);
      return spans.length ? {
        type: "text", spans,
        ...(block.heading === true ? { heading: true as const } : {}),
        ...(block.quote === true ? { quote: true as const } : {}),
      } : null;
    }
    case "list": {
      const items = Array.isArray(block.items) && depth < MAX_DEPTH
        ? block.items.map((item) => parseAskBlocks(item, depth + 1)).filter((item) => item.length) : [];
      return items.length ? {
        type: "list", items,
        ...(block.ordered === true ? { ordered: true as const } : {}),
        ...(typeof block.start === "number" && Number.isSafeInteger(block.start) ? { start: block.start } : {}),
      } : null;
    }
    case "table": {
      if (!Array.isArray(block.rows) || depth >= MAX_DEPTH) return null;
      const rows = block.rows.filter(Array.isArray).map((row) => row.map((entry: unknown): AskCell => {
        const cell = record(entry);
        const columns = count(cell?.columns), rows = count(cell?.rows);
        return {
          blocks: parseAskBlocks(cell?.blocks, depth + 1),
          ...(cell?.head === true ? { head: true as const } : {}),
          ...(columns ? { columns } : {}),
          ...(rows ? { rows } : {}),
        };
      }));
      return rows.length ? { type: "table", rows } : null;
    }
    case "code":
      return text(block.text) ? { type: "code", text: text(block.text), ...(text(block.lang) ? { lang: text(block.lang) } : {}) } : null;
    case "mermaid":
      return text(block.source).trim() ? { type: "mermaid", source: text(block.source) } : null;
    case "image":
      return text(block.src) ? { type: "image", src: text(block.src), alt: text(block.alt) } : null;
    case "svg":
      return text(block.svg).trim() ? { type: "svg", svg: text(block.svg), label: text(block.label) } : null;
    case "rule":
      return { type: "rule" };
    case "missing":
      return { type: "missing", label: text(block.label) };
    default:
      // A newer daemon's block: its words, if it has any, beat silence.
      return text(block.text) ? { type: "text", spans: [{ text: text(block.text) }] } : null;
  }
}

export function parseAskBlocks(raw: unknown, depth = 0): AskBlock[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => parseBlock(entry, depth) ?? []);
}

export function askSpansText(spans: readonly AskSpan[]): string {
  return spans.map((span) => span.text).join("");
}

/** Where the words of a long choice that name it end: "Keep it — nothing is lost" is known by "Keep it". */
export function askChoiceLead(label: string): number {
  if (label.length <= 36) return label.length;
  const named = /^.{2,44}?(?=\s[—–-]\s|:\s|\s\()/u.exec(label);
  if (named) return named[0].length;
  const short = /^[^\s,.;]+(?:\s[^\s,.;]+)?(?=[,.;]\s)/u.exec(label);
  return short ? short[0].length : label.length;
}

/** The words of a question that ask, for a button or a line. */
export function askKeyText(text: string): string {
  const { from, to } = askKeyWords(text);
  return text.slice(from, to);
}

/** `spans` from `from` to `to`, counted in their text. */
export function sliceAskSpans(spans: readonly AskSpan[], from: number, to: number): AskSpan[] {
  const out: AskSpan[] = [];
  let at = 0;
  for (const span of spans) {
    const text = span.text.slice(Math.max(0, from - at), Math.max(0, to - at));
    at += span.text.length;
    if (text) out.push({ ...span, text });
  }
  return out;
}

/** A question up to here is a title; a longer one is a paragraph with a question in it. */
const LONG_QUESTION = 110;

/**
 * Where the words that ask are in a long question: agents write "I found seven
 * projects. Deleting is permanent. How should I proceed?" as one question, and
 * set as one title nobody finds what to answer.
 */
export function askKeyWords(text: string): { from: number; to: number } {
  const all = { from: 0, to: text.length };
  if (text.length <= LONG_QUESTION) return all;
  const sentences = [...text.matchAll(/[^.!?]*(?:[.!?](?!\s|$)[^.!?]*)*(?:[.!?]+["”’)]*|$)\s*/gu)].filter((match) => match[0].trim());
  const asks = (sentence: string): boolean => /\?["”’)]*\s*$/u.test(sentence);
  const key = sentences.length > 1 ? sentences.findLast((sentence) => asks(sentence[0])) : undefined;
  if (key) return { from: key.index, to: key.index + key[0].trimEnd().length };
  const tail = asks(text) ? /(?<=\s[—–]\s|:\s)[^—–:]{12,}$/u.exec(text) : null;
  if (tail) return { from: tail.index, to: text.trimEnd().length };
  const lead = /^.{8,90}?(?=\s[—–]\s|:\s|\.\s)/u.exec(text);
  return lead ? { from: 0, to: lead[0].length } : all;
}
