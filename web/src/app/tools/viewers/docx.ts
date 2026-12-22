import {
  attribute, childNamed, childrenNamed, openOffice, partName, partXml, relationships, UnreadableFile, type OfficeParts,
} from "./office-zip";

/**
 * A Word document as reading matter: headings, paragraphs, lists, tables,
 * pictures and links, in order. Page layout (columns, headers and footers,
 * exact fonts) is dropped on purpose: a page made for A4 is unreadable at a
 * phone's width, and Share opens the original.
 *
 * INVARIANT: this returns data, never markup. The document comes from an
 * agent and is drawn beside the pairing token, so no string in it may become
 * HTML, and a link is kept only when it is http(s) or mailto.
 */

export interface DocText {
  kind: "text";
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  raised?: "super" | "sub";
  href?: string;
}
export interface DocImage {
  kind: "image";
  /** The picture's part name in the file. */
  part: string;
  /** Drawn width in CSS pixels, when the document states one. */
  width?: number;
  alt: string;
}
export type DocInline = DocText | DocImage;

export interface DocParagraph {
  kind: "paragraph";
  /** 0 is body text; 1–6 are headings. */
  heading: number;
  marker?: string;
  /** Nesting depth of a list item, or of an indented paragraph. */
  depth: number;
  align?: "center" | "end";
  content: DocInline[];
}
export interface DocTable {
  kind: "table";
  rows: { header: boolean; cells: { colSpan: number; rowSpan: number; blocks: DocBlock[] }[] }[];
}
export type DocBlock = DocParagraph | DocTable;

export interface WordDocument {
  blocks: DocBlock[];
  /** The document goes on past what was read. */
  cut: boolean;
  /** The bytes of a picture, by the part name a `DocImage` holds. */
  image: (part: string) => { bytes: Uint8Array; mime: string } | null;
}

/** Tens of printed pages past this, a phone is the wrong place to read it. */
const MAX_BLOCKS = 4_000;
const EMU_PER_PIXEL = 9_525;
const IMAGE_MIME: Readonly<Record<string, string>> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", bmp: "image/bmp", webp: "image/webp", svg: "image/svg+xml",
};

interface Style {
  heading: number;
  bold: boolean;
  italic: boolean;
  list: { id: string; level: number } | null;
}
interface Level {
  format: string;
  text: string;
  start: number;
}
interface Reader {
  parts: OfficeParts;
  links: Map<string, { target: string; external: boolean }>;
  styles: Map<string, Style>;
  lists: Map<string, { key: string; levels: Map<number, Level> }>;
  counters: Map<string, number[]>;
  notes: { id: string; from: Map<string, Element> }[];
  blocks: number;
  cut: boolean;
}

export function readWordDocument(bytes: Uint8Array): WordDocument {
  const parts = openOffice(bytes, (name) =>
    /^word\/(?:document\d*|styles|numbering|footnotes|endnotes)\.xml$|^word\/_rels\/document\d*\.xml\.rels$|^word\/media\//.test(name));
  // Word for the web saves the main part as `document2.xml`.
  const main = [...parts.keys()].find((name) => /^word\/document\d*\.xml$/.test(name)) ?? "";
  const root = partXml(parts, main);
  const body = childNamed(root, "body");
  if (!body) throw new UnreadableFile("This file is not a Word document.");
  const reader: Reader = {
    parts,
    links: relationships(parts, main.replace("word/", "word/_rels/") + ".rels"),
    styles: readStyles(partXml(parts, "word/styles.xml")),
    lists: readLists(partXml(parts, "word/numbering.xml")),
    counters: new Map(),
    notes: [],
    blocks: 0,
    cut: false,
  };
  const noted = new Map([
    ["footnoteReference", noteParts(parts, "word/footnotes.xml", "footnote")],
    ["endnoteReference", noteParts(parts, "word/endnotes.xml", "endnote")],
  ] as const);
  const context: Context = { reader, noted };
  const blocks = readBlocks(body, context);
  // Notes read after the text that points at them, numbered as they were met.
  for (let i = 0; i < reader.notes.length; i++) {
    const { id, from } = reader.notes[i]!;
    const note = from.get(id);
    if (!note) continue;
    const text = readBlocks(note, context);
    const first = text.find((block): block is DocParagraph => block.kind === "paragraph");
    if (first) first.marker = `${i + 1}.`;
    blocks.push(...text);
  }
  return {
    blocks,
    cut: reader.cut,
    image: (part) => {
      const data = parts.get(part);
      const mime = IMAGE_MIME[part.split(".").pop()?.toLowerCase() ?? ""];
      return data && mime ? { bytes: data, mime } : null;
    },
  };
}

interface Context {
  reader: Reader;
  noted: ReadonlyMap<string, Map<string, Element>>;
}

function noteParts(parts: OfficeParts, name: string, element: string): Map<string, Element> {
  return new Map(childrenNamed(partXml(parts, name), element).map((note) => [attribute(note, "id") ?? "", note]));
}

/** A toggle such as `<w:b/>`: present means on, unless it says otherwise. */
function on(parent: Element | null, name: string): boolean | undefined {
  const mark = childNamed(parent, name);
  return mark ? !/^(?:0|false|off|none)$/.test(attribute(mark, "val") ?? "") : undefined;
}

function headingOf(name: string, outline: string | null): number | undefined {
  if (/^title$/i.test(name)) return 1;
  const named = /^heading (\d)$/i.exec(name)?.[1];
  if (named) return Math.min(6, Number(named));
  const level = outline === null ? NaN : Number(outline);
  return level >= 0 && level < 6 ? level + 1 : undefined;
}

function listOf(properties: Element | null): { id: string; level: number } | null | undefined {
  const list = childNamed(properties, "numPr");
  if (!list) return undefined;
  const id = attribute(childNamed(list, "numId"), "val");
  // numId 0 takes a paragraph out of the list its style puts it in.
  return id && id !== "0" ? { id, level: Number(attribute(childNamed(list, "ilvl"), "val") ?? 0) } : null;
}

function readStyles(root: Element | null): Map<string, Style> {
  const raw = new Map(childrenNamed(root, "style").map((style) => [attribute(style, "styleId") ?? "", style]));
  const styles = new Map<string, Style>();
  const resolve = (id: string, seen: ReadonlySet<string>): Style => {
    const done = styles.get(id);
    const style = raw.get(id);
    if (done || !style || seen.has(id)) return done ?? { heading: 0, bold: false, italic: false, list: null };
    const base = attribute(childNamed(style, "basedOn"), "val");
    const from = base ? resolve(base, new Set(seen).add(id)) : undefined;
    const paragraph = childNamed(style, "pPr");
    const run = childNamed(style, "rPr");
    const list = listOf(paragraph);
    const own: Style = {
      heading: headingOf(attribute(childNamed(style, "name"), "val") ?? "", attribute(childNamed(paragraph, "outlineLvl"), "val")) ?? from?.heading ?? 0,
      bold: on(run, "b") ?? from?.bold ?? false,
      italic: on(run, "i") ?? from?.italic ?? false,
      list: list === undefined ? from?.list ?? null : list,
    };
    styles.set(id, own);
    return own;
  };
  for (const id of raw.keys()) resolve(id, new Set());
  return styles;
}

function readLists(root: Element | null): Reader["lists"] {
  const level = (element: Element): [number, Level] => [Number(attribute(element, "ilvl") ?? 0), {
    format: attribute(childNamed(element, "numFmt"), "val") ?? "decimal",
    text: attribute(childNamed(element, "lvlText"), "val") ?? "",
    start: Number(attribute(childNamed(element, "start"), "val") ?? 1),
  }];
  const abstract = new Map(childrenNamed(root, "abstractNum")
    .map((list) => [attribute(list, "abstractNumId") ?? "", new Map(childrenNamed(list, "lvl").map(level))]));
  return new Map(childrenNamed(root, "num").map((list) => {
    const id = attribute(list, "numId") ?? "";
    const base = attribute(childNamed(list, "abstractNumId"), "val") ?? "";
    const levels = new Map(abstract.get(base));
    const overrides = childrenNamed(list, "lvlOverride");
    for (const override of overrides) {
      const at = Number(attribute(override, "ilvl") ?? 0);
      const replaced = childNamed(override, "lvl");
      const start = attribute(childNamed(override, "startOverride"), "val");
      const current = replaced ? level(replaced)[1] : levels.get(at);
      if (current) levels.set(at, start === null ? current : { ...current, start: Number(start) });
    }
    // Lists over one definition count on together unless one restarts itself.
    return [id, { key: overrides.length ? `num:${id}` : `abstract:${base}`, levels }];
  }));
}

function roman(n: number): string {
  const table: [number, string][] = [[1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"], [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]];
  let out = "";
  for (const [value, letters] of table) while (n >= value) { out += letters; n -= value; }
  return out;
}

function counted(n: number, format: string): string {
  switch (format) {
    case "lowerLetter": case "upperLetter": {
      const letters = String.fromCharCode(97 + ((n - 1) % 26)).repeat(Math.ceil(n / 26));
      return format === "upperLetter" ? letters.toUpperCase() : letters;
    }
    case "lowerRoman": return roman(n);
    case "upperRoman": return roman(n).toUpperCase();
    case "decimalZero": return String(n).padStart(2, "0");
    case "none": return "";
    default: return String(n);
  }
}

function nextMarker(reader: Reader, list: { id: string; level: number }): string | undefined {
  const found = reader.lists.get(list.id);
  const level = found?.levels.get(list.level);
  if (!found || !level) return "•";
  if (level.format === "bullet") return list.level % 2 ? "◦" : "•";
  const counters = reader.counters.get(found.key) ?? [];
  reader.counters.set(found.key, counters);
  counters[list.level] = (counters[list.level] ?? level.start - 1) + 1;
  counters.length = list.level + 1;
  return level.text.replace(/%(\d)/g, (_, digit: string) => {
    const at = Number(digit) - 1;
    const part = found.levels.get(at);
    return counted(counters[at] ?? part?.start ?? 1, part?.format ?? "decimal");
  }) || undefined;
}

function readBlocks(parent: Element, context: Context): DocBlock[] {
  const { reader } = context;
  const blocks: DocBlock[] = [];
  for (let child = parent.firstElementChild; child; child = child.nextElementSibling) {
    if (reader.blocks >= MAX_BLOCKS) { reader.cut = true; break; }
    switch (child.localName) {
      case "p": blocks.push(...readParagraph(child, context)); break;
      case "tbl": blocks.push(readTable(child, context)); break;
      // A content control and an accepted insertion wrap ordinary blocks.
      case "sdt": case "ins": case "moveTo": case "customXml": case "smartTag":
        blocks.push(...readBlocks(childNamed(child, "sdtContent") ?? child, context));
    }
  }
  return blocks;
}

function readParagraph(element: Element, context: Context): DocBlock[] {
  const { reader } = context;
  reader.blocks++;
  const properties = childNamed(element, "pPr");
  const style = reader.styles.get(attribute(childNamed(properties, "pStyle"), "val") ?? "");
  const outline = attribute(childNamed(properties, "outlineLvl"), "val");
  const heading = (outline === null ? undefined : headingOf("", outline)) ?? style?.heading ?? 0;
  const ownList = listOf(properties);
  const list = ownList === undefined ? style?.list ?? null : ownList;
  const alignment = attribute(childNamed(properties, "jc"), "val");
  const boxes: DocBlock[] = [];
  const content: DocInline[] = [];
  readInline(element, context, { bold: heading === 0 && style?.bold, italic: style?.italic }, content, boxes);
  const paragraph: DocParagraph = {
    kind: "paragraph",
    heading,
    depth: list ? list.level : 0,
    content,
    ...(alignment === "center" ? { align: "center" as const } : alignment === "right" || alignment === "end" ? { align: "end" as const } : {}),
  };
  const empty = content.length === 0;
  // Counted only when it is drawn: an empty list paragraph shows no number in Word either.
  if (list && !empty) paragraph.marker = nextMarker(reader, list);
  return [...(empty ? [] : [paragraph]), ...boxes];
}

type Look = Omit<DocText, "kind" | "text">;

function push(content: DocInline[], text: string, look: Look): void {
  if (!text) return;
  const last = content.at(-1);
  // Word splits one sentence over many runs (spelling, revisions); one span reads and selects better.
  if (last?.kind === "text" && (["bold", "italic", "underline", "strike", "raised", "href"] as const).every((key) => (last[key] || undefined) === (look[key] || undefined))) last.text += text;
  else content.push({ kind: "text", text, ...look });
}

function readInline(parent: Element, context: Context, look: Look, content: DocInline[], boxes: DocBlock[]): void {
  const { reader } = context;
  for (let child = parent.firstElementChild; child; child = child.nextElementSibling) {
    switch (child.localName) {
      case "r": {
        const own = childNamed(child, "rPr");
        const raised = attribute(childNamed(own, "vertAlign"), "val");
        readInline(child, context, {
          ...look,
          bold: on(own, "b") ?? look.bold,
          italic: on(own, "i") ?? look.italic,
          underline: on(own, "u") ?? look.underline,
          strike: on(own, "strike") ?? look.strike,
          ...(raised === "superscript" ? { raised: "super" as const } : raised === "subscript" ? { raised: "sub" as const } : {}),
        }, content, boxes);
        break;
      }
      case "t": push(content, child.textContent ?? "", look); break;
      case "tab": if (parent.localName === "r") push(content, "\t", look); break;
      case "br": if (attribute(child, "type") !== "page") push(content, "\n", look); break;
      case "cr": push(content, "\n", look); break;
      case "noBreakHyphen": push(content, "\u2011", look); break;
      case "hyperlink": {
        const link = reader.links.get(attribute(child, "id") ?? "");
        const href = link?.external && /^(?:https?:|mailto:)/i.test(link.target) ? link.target : undefined;
        readInline(child, context, href ? { ...look, href } : look, content, boxes);
        break;
      }
      case "footnoteReference": case "endnoteReference": {
        const from = context.noted.get(child.localName);
        const id = attribute(child, "id") ?? "";
        if (!from?.has(id)) break;
        reader.notes.push({ id, from });
        push(content, String(reader.notes.length), { ...look, raised: "super" });
        break;
      }
      case "drawing": case "pict": case "object": readDrawing(child, context, content, boxes); break;
      // Office writes a modern drawing and an old one for the same thing; the first is the one meant.
      case "AlternateContent": readInline(childNamed(child, "Choice") ?? child, context, look, content, boxes); break;
      case "oMath": case "oMathPara": push(content, mathText(child), { ...look, italic: true }); break;
      // Tracked changes read as accepted: insertions stay, deletions (`del`, `moveFrom`) are skipped below.
      case "ins": case "moveTo": case "smartTag": case "fldSimple": case "customXml": case "dir": case "bdo":
        readInline(child, context, look, content, boxes);
        break;
      case "sdt": {
        const inner = childNamed(child, "sdtContent");
        if (inner) readInline(inner, context, look, content, boxes);
      }
    }
  }
}

function mathText(element: Element): string {
  return Array.from(element.getElementsByTagNameNS("*", "t"), (text) => text.textContent ?? "").join("");
}

function readDrawing(element: Element, context: Context, content: DocInline[], boxes: DocBlock[]): void {
  const first = (name: string) => element.getElementsByTagNameNS("*", name)[0];
  const text = first("txbxContent");
  // A text box floats on the page; here it follows the paragraph it hangs on.
  if (text) { boxes.push(...readBlocks(text, context)); return; }
  const picture = attribute(first("blip"), "embed") ?? attribute(first("imagedata"), "id");
  const link = picture ? context.reader.links.get(picture) : undefined;
  if (link && !link.external) {
    const width = Number(attribute(first("extent"), "cx") ?? NaN) / EMU_PER_PIXEL;
    content.push({
      kind: "image",
      part: partName("word", link.target),
      alt: attribute(first("docPr"), "descr") ?? "",
      ...(width > 0 ? { width: Math.round(width) } : {}),
    });
  } else if (first("chart")) push(content, "[Chart]", { italic: true });
}

function readTable(element: Element, context: Context): DocTable {
  const rows: DocTable["rows"] = [];
  // The open vertically merged cell of each grid column.
  const open = new Map<number, DocTable["rows"][number]["cells"][number]>();
  for (const row of childrenNamed(element, "tr")) {
    if (context.reader.cut) break;
    const cells: DocTable["rows"][number]["cells"] = [];
    let column = 0;
    for (const cell of childrenNamed(row, "tc")) {
      const properties = childNamed(cell, "tcPr");
      const colSpan = Math.max(1, Number(attribute(childNamed(properties, "gridSpan"), "val") ?? 1));
      const merge = childNamed(properties, "vMerge");
      const continued = merge && attribute(merge, "val") !== "restart" ? open.get(column) : undefined;
      if (continued) continued.rowSpan++;
      else {
        const read = { colSpan, rowSpan: 1, blocks: readBlocks(cell, context) };
        cells.push(read);
        if (merge) open.set(column, read);
        else open.delete(column);
      }
      column += colSpan;
    }
    rows.push({ header: on(childNamed(row, "trPr"), "tblHeader") ?? false, cells });
  }
  return { kind: "table", rows };
}
