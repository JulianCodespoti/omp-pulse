/** What a spreadsheet and a CSV file have in common: a grid of printed cells. */

export interface SheetCell {
  text: string;
  /** Numbers and dates align to the end, as every spreadsheet draws them. */
  end?: boolean;
  bold?: boolean;
  /** The file stores a formula with no result: this is the formula itself. */
  formula?: boolean;
  colSpan?: number;
  rowSpan?: number;
}

export interface SheetData {
  /** Sparse: a missing row or cell is empty, or covered by a merged one. */
  rows: (readonly (SheetCell | null | undefined)[])[];
  columns: number;
  /** Cells covered by a merged cell, as `row:column`. */
  covered: ReadonlySet<string>;
  /** The file goes on past what was read. */
  cut: boolean;
}

/**
 * INVARIANT: bounds what is parsed as well as what is drawn. A CSV export or
 * a workbook can hold a million rows, and a grid that size takes the phone's
 * WebView down. The file itself is one Share away.
 */
export const MAX_ROWS = 2_000;
export const MAX_COLUMNS = 100;

/** A, B, … Z, AA, …: how both the header and a tapped cell are named. */
export function columnName(index: number): string {
  let name = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

/** The delimiter the first line uses most, outside quotes. */
function delimiterOf(text: string): string {
  const counts = new Map([[",", 0], [";", 0], ["\t", 0], ["|", 0]]);
  let quoted = false;
  for (const char of text.slice(0, 8_192)) {
    if (char === '"') quoted = !quoted;
    else if (!quoted && char === "\n") break;
    else if (!quoted && counts.has(char)) counts.set(char, counts.get(char)! + 1);
  }
  return [...counts].reduce((best, next) => (next[1] > best[1] ? next : best))[0];
}

const NUMERIC = /^[-+(]?[$£€]?\d[\d,]*(?:\.\d+)?%?\)?$/;

/** RFC 4180, with the separators spreadsheets really export. */
export function parseCsv(source: string, cut = false): SheetData {
  const text = source.replace(/^\uFEFF/, "");
  const delimiter = delimiterOf(text);
  const rows: SheetCell[][] = [];
  let row: SheetCell[] = [];
  let columns = 0;
  let at = 0;
  let more = cut;
  const finish = () => {
    if (row.length > 1 || row[0]?.text) {
      columns = Math.max(columns, row.length);
      rows.push(row);
    } else rows.push([]);
    row = [];
  };
  while (at < text.length) {
    if (rows.length === MAX_ROWS) { more = true; break; }
    let value = "";
    if (text[at] === '"') {
      let from = at + 1;
      for (;;) {
        const end = text.indexOf('"', from);
        if (end < 0) { value += text.slice(from); at = text.length; break; }
        value += text.slice(from, end);
        if (text[end + 1] === '"') { value += '"'; from = end + 2; continue; }
        at = end + 1;
        break;
      }
    }
    // Text after a closing quote belongs to the value, as spreadsheets read it.
    let end = at;
    while (end < text.length && text[end] !== delimiter && text[end] !== "\n" && text[end] !== "\r") end++;
    value += text.slice(at, end);
    at = end;
    if (row.length < MAX_COLUMNS) row.push({ text: value, end: NUMERIC.test(value.trim()), bold: rows.length === 0 });
    else more = true;
    if (text[at] === delimiter) {
      at++;
      if (at === text.length && row.length < MAX_COLUMNS) row.push({ text: "" });
      continue;
    }
    if (text[at] === "\r" && text[at + 1] === "\n") at++;
    if (at < text.length) at++;
    finish();
  }
  if (row.length) finish();
  return { rows, columns, covered: new Set(), cut: more };
}
