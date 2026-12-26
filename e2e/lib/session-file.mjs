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

export const readSessionEntries = (file) => readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
