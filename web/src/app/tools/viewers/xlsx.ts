import { formatCode, formatNumber, isDateFormat } from "./number-format";
import {
  attribute, childNamed, childrenNamed, openOffice, parseXml, partName, partText, partXml, relationships, UnreadableFile, type OfficeParts,
} from "./office-zip";
import { MAX_COLUMNS, MAX_ROWS, type SheetCell, type SheetData } from "./sheet-data";

export interface Workbook {
  /** Visible sheets, in tab order. A sheet is parsed when it is opened. */
  sheets: { name: string; read: () => SheetData }[];
}

interface CellStyle {
  code: string;
  bold: boolean;
}

export function readWorkbook(bytes: Uint8Array): Workbook {
  const parts = openOffice(bytes, (name) => /^xl\/(?:workbook|styles|sharedStrings)\.xml$|^xl\/worksheets\/[^/]+\.xml$|^xl\/_rels\/workbook\.xml\.rels$/.test(name));
  const workbook = partXml(parts, "xl/workbook.xml");
  if (!workbook) throw new UnreadableFile("This file is not an Excel workbook.");
  const from1904 = /^(?:1|true)$/.test(attribute(childNamed(workbook, "workbookPr"), "date1904") ?? "");
  const targets = relationships(parts, "xl/_rels/workbook.xml.rels");
  // Shared by every sheet, and read only once one of them needs it.
  let shared: { strings: string[]; styles: CellStyle[] } | undefined;
  const sheets = childrenNamed(childNamed(workbook, "sheets"), "sheet").flatMap((sheet) => {
    const target = targets.get(attribute(sheet, "id") ?? "");
    // Chart sheets and macro sheets have no grid.
    const part = target && partName("xl", target.target);
    if (!part?.startsWith("xl/worksheets/") || !parts.has(part) || (attribute(sheet, "state") ?? "visible") !== "visible") return [];
    return [{
      name: attribute(sheet, "name") ?? "Sheet",
      read: () => {
        shared ??= { strings: sharedStrings(parts), styles: cellStyles(parts) };
        return readSheet(partText(parts, part)!, shared.strings, shared.styles, from1904);
      },
    }];
  });
  if (!sheets.length) throw new UnreadableFile("This workbook has no sheet to show.");
  return { sheets };
}

/** The text of a rich string: its runs, without the phonetic guide beside them. */
function stringText(item: Element | null): string {
  if (!item) return "";
  let text = "";
  for (let child = item.firstElementChild; child; child = child.nextElementSibling) {
    if (child.localName === "t") text += child.textContent ?? "";
    else if (child.localName === "r") text += childNamed(child, "t")?.textContent ?? "";
  }
  return text;
}

function sharedStrings(parts: OfficeParts): string[] {
  return childrenNamed(partXml(parts, "xl/sharedStrings.xml"), "si").map(stringText);
}

function cellStyles(parts: OfficeParts): CellStyle[] {
  const root = partXml(parts, "xl/styles.xml");
  const custom = new Map(childrenNamed(childNamed(root, "numFmts"), "numFmt")
    .map((format) => [Number(attribute(format, "numFmtId")), attribute(format, "formatCode") ?? "General"] as const));
  const bold = childrenNamed(childNamed(root, "fonts"), "font").map((font) => {
    const mark = childNamed(font, "b");
    return mark !== null && !/^(?:0|false)$/.test(attribute(mark, "val") ?? "");
  });
  return childrenNamed(childNamed(root, "cellXfs"), "xf").map((format) => ({
    code: formatCode(Number(attribute(format, "numFmtId") ?? 0), custom),
    bold: bold[Number(attribute(format, "fontId") ?? 0)] ?? false,
  }));
}

/** `BC12` → column 54, row 11. */
function position(reference: string | null): { row: number; column: number } | null {
  const match = /^\$?([A-Z]{1,3})\$?(\d+)$/.exec(reference ?? "");
  if (!match) return null;
  let column = 0;
  for (const letter of match[1]!) column = column * 26 + letter.charCodeAt(0) - 64;
  return { row: Number(match[2]) - 1, column: column - 1 };
}

const ROW_END = /<\/(?:\w+:)?row>/g;

/** Only the rows that will be shown go through the XML parser: a sheet of a million rows is 40 MB of it. */
function firstRows(xml: string): { xml: string; cut: boolean } {
  ROW_END.lastIndex = 0;
  let end = 0;
  for (let rows = 0; rows < MAX_ROWS; rows++) {
    if (!ROW_END.exec(xml)) return { xml, cut: false };
    end = ROW_END.lastIndex;
  }
  if (!ROW_END.test(xml)) return { xml, cut: false };
  const prefix = /<(\w+:)?worksheet\b/.exec(xml)?.[1] ?? "";
  const merges = /<(?:\w+:)?mergeCells\b[\s\S]*?<\/(?:\w+:)?mergeCells>/.exec(xml.slice(end))?.[0] ?? "";
  return { xml: `${xml.slice(0, end)}</${prefix}sheetData>${merges}</${prefix}worksheet>`, cut: true };
}

function readSheet(text: string, strings: readonly string[], styles: readonly CellStyle[], from1904: boolean): SheetData {
  const first = firstRows(text);
  const root = parseXml(first.xml);
  const rows: (SheetCell | undefined)[][] = [];
  let columns = 0;
  let cut = first.cut;
  let nextRow = 0;
  for (const row of childrenNamed(childNamed(root, "sheetData"), "row")) {
    // Both references are optional: a writer may rely on order alone.
    const rowIndex = Number(attribute(row, "r") ?? nextRow + 1) - 1;
    nextRow = rowIndex + 1;
    if (rowIndex >= MAX_ROWS) { cut = true; break; }
    const cells: (SheetCell | undefined)[] = [];
    let nextColumn = 0;
    for (const cell of childrenNamed(row, "c")) {
      const column = position(attribute(cell, "r"))?.column ?? nextColumn;
      nextColumn = column + 1;
      if (column >= MAX_COLUMNS) { cut = true; break; }
      const read = readCell(cell, strings, styles, from1904);
      if (!read) continue;
      cells[column] = read;
      columns = Math.max(columns, column + 1);
    }
    rows[rowIndex] = cells;
  }
  const covered = new Set<string>();
  for (const merge of childrenNamed(childNamed(root, "mergeCells"), "mergeCell")) {
    const [from, to] = (attribute(merge, "ref") ?? "").split(":").map(position);
    const cell = from && rows[from.row]?.[from.column];
    if (!from || !to || !cell) continue;
    const lastRow = Math.min(to.row, rows.length - 1);
    const lastColumn = Math.min(to.column, columns - 1);
    cell.colSpan = lastColumn - from.column + 1;
    cell.rowSpan = lastRow - from.row + 1;
    for (let r = from.row; r <= lastRow; r++) {
      for (let c = from.column; c <= lastColumn; c++) if (r !== from.row || c !== from.column) covered.add(`${r}:${c}`);
    }
  }
  return { rows: Array.from(rows, (row) => row ?? []), columns, covered, cut };
}

function readCell(cell: Element, strings: readonly string[], styles: readonly CellStyle[], from1904: boolean): SheetCell | undefined {
  const style = styles[Number(attribute(cell, "s") ?? 0)];
  const bold = style?.bold || undefined;
  const type = attribute(cell, "t") ?? "n";
  const value = childNamed(cell, "v")?.textContent ?? "";
  if (type === "inlineStr") {
    const text = stringText(childNamed(cell, "is"));
    return text ? { text, bold } : undefined;
  }
  if (value === "") {
    // Python's openpyxl, which agents write workbooks with, saves formulas
    // without results. An empty cell there would look like missing data.
    const formula = childNamed(cell, "f")?.textContent;
    return formula ? { text: `=${formula}`, bold, formula: true } : undefined;
  }
  switch (type) {
    case "s": return { text: strings[Number(value)] ?? "", bold };
    case "str": case "e": return { text: value, bold };
    case "b": return { text: value === "1" ? "TRUE" : "FALSE", bold };
    case "d": return { text: value.replace(/T00:00:00(?:\.0+)?Z?$/, ""), bold, end: true };
    default: {
      const number = Number(value);
      if (!Number.isFinite(number)) return { text: value, bold };
      const code = style?.code ?? "General";
      // A negative time is not a date any calendar can print.
      return { text: number < 0 && isDateFormat(code) ? String(number) : formatNumber(number, code, from1904), bold, end: true };
    }
  }
}
