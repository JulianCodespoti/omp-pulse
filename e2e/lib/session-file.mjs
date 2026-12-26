import { readFileSync } from "node:fs";

/**
 * Session file lines in omp's current format: each entry names the one before
 * it. omp rewrites a file of its older format, with new ids, as soon as the
 * open chat starts an agent for it. The chat is then read again from the end,
 * and a suite that counts the 20 rows of a first page finds 50.
 */
export function currentFormat([header, ...entries]) {
  return [{ ...header, version: 3 }, ...entries.map((entry, index) => ({ ...entry, parentId: entries[index - 1]?.id ?? null }))];
}

/** An answer must come from one complete read. The file can end in the middle
 * of a string while omp writes it. Let `until` retry that read, not a broken
 * newline-terminated record, and never pass on a prefix of a torn file. */
export function readSessionEntries(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  const lines = text.split("\n");
  const tail = lines.pop();
  const entries = lines.map((line) => JSON.parse(line));
  if (tail) {
    try {
      entries.push(JSON.parse(tail));
    } catch (error) {
      if (error instanceof SyntaxError) return undefined;
      throw error;
    }
  }
  return entries;
}
