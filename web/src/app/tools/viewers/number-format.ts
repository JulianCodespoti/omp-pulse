/**
 * Excel number formats, as far as a reader needs them: a cell holds `45321`
 * and a format code, and without the code a date reads as a five-digit number
 * and 12% as 0.12. Covers dates and times, percentages, decimals, thousands,
 * currency and literal text, and negatives in brackets. Fractions and
 * conditions fall back to the plain number.
 */

/** Codes Excel numbers instead of storing (ECMA-376 18.8.30). */
const BUILT_IN: Readonly<Record<number, string>> = {
  1: "0", 2: "0.00", 3: "#,##0", 4: "#,##0.00", 9: "0%", 10: "0.00%", 11: "0.00E+00",
  14: "dd/mm/yyyy", 15: "d-mmm-yy", 16: "d-mmm", 17: "mmm-yy", 18: "h:mm AM/PM", 19: "h:mm:ss AM/PM",
  20: "h:mm", 21: "h:mm:ss", 22: "dd/mm/yyyy h:mm", 37: "#,##0;(#,##0)", 38: "#,##0;(#,##0)",
  39: "#,##0.00;(#,##0.00)", 40: "#,##0.00;(#,##0.00)", 45: "mm:ss", 46: "[h]:mm:ss", 47: "mm:ss", 48: "0.0E+0", 49: "@",
};
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function formatCode(id: number, custom: ReadonlyMap<number, string>): string {
  return custom.get(id) ?? BUILT_IN[id] ?? "General";
}

type Token = { literal: string } | { code: string };

/** Split a format section into what Excel prints as written and what it fills in. */
function tokens(section: string): Token[] {
  const out: Token[] = [];
  const literal = (text: string) => {
    const last = out.at(-1);
    if (last && "literal" in last) last.literal += text;
    else if (text) out.push({ literal: text });
  };
  for (let i = 0; i < section.length; i++) {
    const char = section[i]!;
    if (char === '"') {
      const end = section.indexOf('"', i + 1);
      literal(section.slice(i + 1, end < 0 ? undefined : end));
      i = end < 0 ? section.length : end;
    } else if (char === "\\") literal(section[++i] ?? "");
    // `_x` leaves the width of x; `*x` fills the column with x.
    else if (char === "_") { literal(" "); i++; }
    else if (char === "*") i++;
    else if (char === "[") {
      const end = section.indexOf("]", i);
      if (end < 0) break;
      const inner = section.slice(i + 1, end);
      if (inner.startsWith("$")) literal(inner.slice(1).split("-")[0]!);
      else if (/^(?:h+|m+|s+)$/i.test(inner)) out.push({ code: `[${inner.toLowerCase()}]` });
      i = end;
    } else out.push({ code: char });
  }
  return out;
}

const codeText = (parts: readonly Token[]) => parts.map((part) => ("code" in part ? part.code : "")).join("");

function sections(code: string): string[] {
  const out = [""];
  let quoted = false;
  for (let i = 0; i < code.length; i++) {
    const char = code[i]!;
    if (char === "\\") { out[out.length - 1] += char + (code[++i] ?? ""); continue; }
    if (char === '"') quoted = !quoted;
    if (char === ";" && !quoted) out.push("");
    else out[out.length - 1] += char;
  }
  return out;
}

export function isDateFormat(code: string): boolean {
  const text = codeText(tokens(sections(code)[0]!)).replace(/General/gi, "").replace(/AM\/PM|A\/P/gi, "h");
  return /[ymdhs]/i.test(text);
}

const DAY_MS = 86_400_000;

function serialDate(serial: number, from1904: boolean): Date {
  // Excel's 1900 calendar has a 29 February that never happened, so serials before it are one day short.
  const days = from1904 ? serial + 1462 : serial < 60 ? serial + 1 : serial;
  // Rounded to the second: 0.1 + 0.2 style residue would print 11:59:59 for noon.
  return new Date(Math.round(((days - 25_569) * DAY_MS) / 1000) * 1000);
}

function formatDate(serial: number, code: string, from1904: boolean): string {
  const date = serialDate(serial, from1904);
  if (Number.isNaN(date.getTime())) return String(serial);
  const parts: Token[] = [];
  for (const part of tokens(code)) {
    const last = parts.at(-1);
    // Runs of one letter are one field: mmm, yyyy.
    if ("code" in part && last && "code" in last && last.code[0]!.toLowerCase() === part.code.toLowerCase() && /[ymdhs]/i.test(part.code)) last.code += part.code;
    else parts.push({ ...part });
  }
  const twelve = /AM\/PM|A\/P/i.test(codeText(parts));
  const field = (at: number, step: number): string => {
    for (let i = at + step; i >= 0 && i < parts.length; i += step) {
      const part = parts[i]!;
      if ("code" in part && /^\[?[ymdhs]/i.test(part.code)) return part.code.replace("[", "")[0]!.toLowerCase();
    }
    return "";
  };
  const two = (n: number) => String(n).padStart(2, "0");
  let out = "";
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if ("literal" in part) { out += part.literal; continue; }
    const run = part.code.toLowerCase();
    const size = run.length;
    if (run === "a" && /^(?:am\/pm|a\/p)/i.test(codeText(parts.slice(i)))) {
      const long = /^am\/pm/i.test(codeText(parts.slice(i)));
      out += long ? (date.getUTCHours() < 12 ? "AM" : "PM") : date.getUTCHours() < 12 ? "A" : "P";
      i += long ? 4 : 2;
    } else if (/^\[h+\]$/.test(run)) out += Math.floor(serial * 24 + 1e-9);
    else if (/^\[m+\]$/.test(run)) out += Math.floor(serial * 1440 + 1e-9);
    else if (/^\[s+\]$/.test(run)) out += Math.round(serial * 86_400);
    else if (run[0] === "y") out += size <= 2 ? two(date.getUTCFullYear() % 100) : date.getUTCFullYear();
    // `m` is minutes beside hours or seconds, and months everywhere else.
    else if (run[0] === "m" && (field(i, -1) === "h" || field(i, 1) === "s")) out += size > 1 ? two(date.getUTCMinutes()) : date.getUTCMinutes();
    else if (run[0] === "m") {
      const month = MONTHS[date.getUTCMonth()]!;
      out += size === 1 ? date.getUTCMonth() + 1 : size === 2 ? two(date.getUTCMonth() + 1) : size === 3 ? month.slice(0, 3) : size === 5 ? month[0] : month;
    } else if (run[0] === "d") {
      const day = DAYS[date.getUTCDay()]!;
      out += size === 1 ? date.getUTCDate() : size === 2 ? two(date.getUTCDate()) : size === 3 ? day.slice(0, 3) : day;
    } else if (run[0] === "h") {
      const hours = twelve ? date.getUTCHours() % 12 || 12 : date.getUTCHours();
      out += size > 1 ? two(hours) : hours;
    } else if (run[0] === "s") out += size > 1 ? two(date.getUTCSeconds()) : date.getUTCSeconds();
    else out += part.code;
  }
  return out.trim();
}

/** A number with no format: Excel shows about eleven significant digits. */
function general(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  const size = Math.abs(value);
  if (size !== 0 && (size >= 1e15 || size < 1e-9)) return value.toExponential(5).replace(/\.?0+e/, "e").toUpperCase();
  return String(Number(value.toPrecision(11)));
}

export function formatNumber(value: number, code: string, from1904 = false): string {
  if (code === "@" || /^General$/i.test(code)) return general(value);
  if (isDateFormat(code)) return formatDate(value, sections(code)[0]!, from1904);
  const all = sections(code);
  const section = value > 0 || all.length < 2 ? all[0]! : value < 0 ? all[1]! : all[2] ?? all[0]!;
  // The second section states its own minus sign or brackets; a lone one gets
  // the sign in front of its currency, `-$5` rather than `$-5`.
  const amount = Math.abs(value);
  const sign = value < 0 && all.length < 2 ? "-" : "";
  const parts = tokens(section);
  const pattern = codeText(parts);
  if (pattern.includes("/")) return general(value);
  const isDigit = (part: Token) => "code" in part && /[0#?.,E+%]/i.test(part.code);
  const first = parts.findIndex((part) => "code" in part && /[0#?]/.test(part.code));
  const plain = (part: Token) => ("literal" in part ? part.literal : isDigit(part) && part.code !== "%" ? "" : part.code);
  if (first < 0) return parts.map(plain).join("").replace(/General/i, sign + general(amount)).trim();
  const percent = pattern.includes("%");
  const scale = /[0#?](,+)(?:\.|[^0#?,.]|$)/.exec(pattern)?.[1]!.length ?? 0;
  const scaled = (percent ? amount * 100 : amount) / 1000 ** scale;
  const fraction = /\.([0#?]*)/.exec(pattern)?.[1] ?? "";
  const least = (fraction.match(/0/g) ?? []).length;
  const digits = /E[+-]/i.test(pattern)
    ? scaled.toExponential(fraction.length).toUpperCase().replace(/E([+-])(\d)$/, "E$10$2")
    : scaled.toLocaleString("en-GB", {
      minimumFractionDigits: Math.min(least, 20), maximumFractionDigits: Math.min(fraction.length, 20),
      useGrouping: /[0#?],[0#?]/.test(pattern),
      minimumIntegerDigits: Math.min(Math.max(1, (/^[^.]*/.exec(pattern.replace(/E.*/i, ""))?.[0].match(/0/g) ?? []).length), 21),
    });
  const before = parts.slice(0, first).map(plain).join("");
  const after = parts.slice(first).map(plain).join("");
  return `${sign}${before.trimStart()}${digits}${after}`.trim();
}
