/**
 * Which reply tables read better as bars, and the bars to draw. Pure: the
 * cells' text in, a chart out. A chart keeps every figure exactly as written;
 * numbers are parsed only to size the bars.
 */

export interface ChartBar {
  /** The cell as written; "" for a missing value. */
  text: string;
  /** Signed value in the panel's base unit, or null when the cell has none. */
  value: number | null;
}

export interface ChartRow {
  label: string;
  /** One per series. */
  bars: ChartBar[];
  /** A total or average: listed with the rows, never drawn against its own parts. */
  summary: boolean;
  /** Domain of the bars; always contains zero. The same down a panel unless each row is its own metric. */
  min: number;
  max: number;
}

/** Series drawn together. */
export interface ChartPanel {
  series: string[];
  rows: ChartRow[];
}

export interface TableChart {
  /** Header of the column naming each row ("" when blank). */
  label: string;
  panels: ChartPanel[];
  /** The chart shows every cell of the table, so it can stand in for it. */
  complete: boolean;
}

const MIN_BARS = 3;
export const MAX_ROWS = 20;
const MAX_BARS = 42;
const MAX_SERIES = 4;
const MAX_PANELS = 4;
/** Series further apart than this need their own scale: the smaller would draw as nothing. */
const SCALE_GAP = 25;
const MAX_LABEL = 72;
/** A cell longer than this is a remark, not a figure. */
const MAX_FIGURE = 22;
/** Below this spread bars from zero all look the same length. */
const MIN_SPREAD = 0.04;

type Unit = { dimension: string; factor: number };

// Lowercased, except the byte units: `Mb` and `MB` are both read as megabytes.
const UNITS: Record<string, Unit> = {};
const define = (dimension: string, units: Record<string, number>) => {
  for (const [name, factor] of Object.entries(units)) UNITS[name] = { dimension, factor };
};
define("time", {
  ns: 1e-6, "µs": 1e-3, "μs": 1e-3, us: 1e-3, ms: 1, s: 1e3, sec: 1e3, secs: 1e3, second: 1e3, seconds: 1e3,
  min: 6e4, mins: 6e4, minute: 6e4, minutes: 6e4, h: 3.6e6, hr: 3.6e6, hrs: 3.6e6, hour: 3.6e6, hours: 3.6e6,
  day: 8.64e7, days: 8.64e7,
});
define("bytes", {
  b: 1, byte: 1, bytes: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4,
});
define("percent", { "%": 1, pp: 1 });
define("ratio", { "×": 1, x: 1 });

const MAGNITUDE: Record<string, number> = { k: 1e3, K: 1e3, M: 1e6, B: 1e9, bn: 1e9, m: 1e6 };
const FIGURE = /^([+\-−–]?)\s*([$€£¥]|A\$|US\$|AU\$)?\s*([+\-−]?)(\d{1,3}(?:[,\u202f ]\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)\s*(?:(k|K|M|B|bn|m)(?![A-Za-z]))?\s*([%×]|[A-Za-zµμ]+)?$/;
const MISSING = /^(?:|[-–—]+|n\/?a|none|\?|tbd)$/i;
const SUMMARY_ROW = /^(?:(?:grand |sub)?total|sum|overall|average|avg|mean|median)\b/i;
/** Columns whose numbers name a row instead of measuring it. */
const NAMING_COLUMN = /^(?:#|no\.?|nr\.?|id|ids|pr|prs|issue|line|lines?\s*#|port|year|version|ver|rank|step|phase|order|priority|page|row|index|key|code|commit|sha|date|day|time of day|postcode|phone|http|status)$/i;

type Figure = { value: number; dimension: string };

/**
 * The figure a cell states, or null when it says more than one. A bound (`≤ 5`),
 * a margin (`± 0.2`) or a short aside (`52% (chance 7%)`) stays in the written
 * text beside the bar; `98/104` is drawn as its share.
 */
export function parseFigure(raw: string): Figure | null {
  const written = raw.trim();
  if (written.length > MAX_FIGURE) return null;
  const text = written.replace(/^[~≈<>≤≥]=?\s*/, "").replace(/\s*\([^()]*\)$/, "").replace(/\s*±\s*[\d.,]+/, "");
  const score = /^(\d+)\s*\/\s*(\d+)$/.exec(text);
  if (score) {
    const of = Number(score[2]);
    return of > 0 && Number(score[1]) <= of ? { value: Number(score[1]) / of, dimension: "score" } : null;
  }
  const match = FIGURE.exec(text);
  if (!match) return null;
  const [, lead, currency, inner, digits, magnitude, unitName] = match;
  if (lead && inner) return null;
  let value = Number(digits!.replace(/[,\u202f ]/g, ""));
  if (!Number.isFinite(value)) return null;
  // `$5m` is millions, `5m` is minutes.
  const minutes = magnitude === "m" && !currency;
  if (magnitude) value *= minutes ? 6e4 : MAGNITUDE[magnitude]!;
  if (minutes && unitName) return null;
  let dimension = currency ? `currency:${currency}` : minutes ? "time" : "count";
  if (unitName) {
    const unit = UNITS[unitName.toLowerCase()];
    if (currency && unit) return null;
    if (unit) {
      value *= unit.factor;
      dimension = unit.dimension;
    } else {
      // `12 files`: a count of something. The noun must match down the column.
      dimension = `${dimension}:${unitName.toLowerCase().replace(/s$/, "")}`;
    }
  }
  return { value: /[-−–]/.test(lead || inner || "") ? -value : value, dimension };
}

type Column = { name: string; cells: string[]; figures: (Figure | null)[]; dimension: string };

/** A column measuring one quantity: figures of one unit, with at most a third of its cells missing. */
function measure(name: string, cells: string[]): Column | null {
  if (NAMING_COLUMN.test(name.trim())) return null;
  const figures: (Figure | null)[] = [];
  let dimension: string | undefined;
  let missing = 0;
  for (const cell of cells) {
    if (MISSING.test(cell.trim())) {
      figures.push(null);
      missing++;
      continue;
    }
    const figure = parseFigure(cell);
    if (!figure) return null;
    // A bare 0 belongs to any unit.
    if (figure.value !== 0 || figure.dimension !== "count") {
      dimension ??= figure.dimension;
      if (dimension !== figure.dimension) return null;
    }
    figures.push(figure);
  }
  if (missing * 3 > cells.length) return null;
  dimension ??= "count";
  const values = figures.flatMap((figure) => (figure ? [figure.value] : []));
  if (dimension === "count") {
    // Row numbers and years are names, whatever the header says.
    if (values.length > 2 && values.every((value, i) => i === 0 || value === values[i - 1]! + 1)) return null;
    if (values.every((value) => Number.isInteger(value) && value >= 1900 && value <= 2100)) return null;
  }
  return { name: name.trim(), cells, figures, dimension };
}

const peak = (column: Column, rows: readonly number[]) =>
  Math.max(...rows.map((row) => Math.abs(column.figures[row]?.value ?? 0)));

/** Put columns of one unit and similar size on one scale, in column order. */
function groupByScale(columns: Column[], rows: readonly number[]): Column[][] {
  const groups: Column[][] = [];
  for (const column of columns) {
    const size = peak(column, rows);
    const group = groups.find((members) => members.length < MAX_SERIES && members.every((member) => {
      if (member.dimension !== column.dimension) return false;
      const other = peak(member, rows);
      return Math.max(size, other) <= SCALE_GAP * Math.min(size, other);
    }));
    if (group) group.push(column);
    else groups.push([column]);
  }
  return groups;
}

/** Whether bars from zero for these values show more than the figures do at a glance. */
function worthDrawing(values: readonly number[], counts: boolean): boolean {
  if (new Set(values).size < 2) return false;
  // Single-digit counts read faster as digits.
  if (counts && values.every((value) => Number.isInteger(value) && Math.abs(value) < 10)) return false;
  const low = Math.min(...values), high = Math.max(...values);
  return high - low > MIN_SPREAD * Math.max(Math.abs(low), Math.abs(high));
}

/** The chart for a table, or null when it is better read as a table. */
export function planTableChart(header: readonly string[], body: readonly (readonly string[])[]): TableChart | null {
  const width = header.length;
  if (width < 2 || width > 8 || body.length < 2 || body.length > MAX_ROWS) return null;
  if (body.some((row) => row.length !== width)) return null;
  const columns = header.map((name, i) => measure(name, body.map((row) => row[i]!)));
  // The first column that is not a measure names the rows; an all-number table is named by its first.
  const labelAt = Math.max(0, columns.indexOf(null));
  const labels = body.map((row) => row[labelAt]!.trim());
  // A long label is a sentence: the row is prose with a number beside it.
  if (labels.some((label) => label === "" || label.length > MAX_LABEL) || new Set(labels).size !== labels.length) return null;
  const summary = labels.map((label) => SUMMARY_ROW.test(label));
  const drawn = labels.flatMap((_, i) => (summary[i] ? [] : [i]));
  if (drawn.length < 2) return null;

  const measures = columns.flatMap((column, i) => (column && i !== labelAt ? [column] : []));
  const panels = measures.length > 0
    ? groupByScale(measures, drawn).flatMap((group) => sharedPanel(group, labels, summary, drawn) ?? [])
    : [metricPanel(header, body, labelAt, labels) ?? []].flat();
  const series = panels.reduce((total, panel) => total + panel.series.length, 0);
  const bars = series * drawn.length;
  if (panels.length > MAX_PANELS || bars < MIN_BARS || bars > MAX_BARS) return null;
  return { label: header[labelAt]!.trim(), panels, complete: series === width - 1 };
}

function sharedPanel(group: Column[], labels: string[], summary: boolean[], drawn: number[]): ChartPanel | null {
  const values = drawn.flatMap((row) => group.flatMap((column) => column.figures[row]?.value ?? []));
  if (!worthDrawing(values, group[0]!.dimension === "count")) return null;
  const min = Math.min(0, ...values), max = Math.max(0, ...values);
  return {
    series: group.map((column) => column.name),
    rows: labels.map((label, row) => ({
      label, summary: summary[row]!, min, max,
      bars: group.map((column) => ({ text: column.cells[row]!.trim(), value: column.figures[row]?.value ?? null })),
    })),
  };
}

/** `Metric | Before | After`, each row in its own unit: every row gets its own scale. */
function metricPanel(header: readonly string[], body: readonly (readonly string[])[], labelAt: number, labels: string[]): ChartPanel | null {
  const at = header.flatMap((_, i) => (i !== labelAt && body.every((row) => MISSING.test(row[i]!.trim()) || parseFigure(row[i]!)) ? [i] : []));
  if (at.length < 2 || at.length > MAX_SERIES) return null;
  let worth = false;
  const rows: ChartRow[] = [];
  for (const [row, label] of labels.entries()) {
    const figures = at.map((i) => parseFigure(body[row]![i]!));
    const stated = figures.flatMap((figure) => figure ?? []);
    if (new Set(stated.filter((figure) => figure.value !== 0).map((figure) => figure.dimension)).size > 1) return null;
    const values = stated.map((figure) => figure.value);
    worth ||= worthDrawing(values, false);
    rows.push({
      label, summary: false, min: Math.min(0, ...values), max: Math.max(0, ...values),
      bars: at.map((i, series) => ({ text: body[row]![i]!.trim(), value: figures[series]?.value ?? null })),
    });
  }
  return worth ? { series: at.map((i) => header[i]!.trim()), rows } : null;
}
