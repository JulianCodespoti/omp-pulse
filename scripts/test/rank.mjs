// Which of the tests that a change can reach say the most about it, first.
//
// Most of the app runs in every suite: one line in the composer, and all of
// those that open a chat have to run again. A few of them are about the
// composer. Those are the ones that find the mistake, so they go first, and
// with `--within` they are the ones that there is time for.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { ROOT } from "./digest.mjs";

const inverse = (counts, key) => 1 / counts.get(key);
const count = (lists) => {
  const counts = new Map();
  for (const list of lists) for (const key of list) counts.set(key, (counts.get(key) ?? 0) + 1);
  return counts;
};

/**
 * Takes the next of `waiting`, in order, that ends in good time: `within` seconds and half as many again after `began`. The
 * first two may take as long as they do: nothing says more about the change.
 *
 * @param {string[]} waiting what is taken leaves it
 * @param {(name: string) => number} seconds how long each took the last time
 */
export function nextWithin(waiting, { within, began, seconds, started }) {
  const past = (Date.now() - began) / 1000;
  if (past >= within) return undefined;
  const at = started < 2 ? 0 : waiting.findIndex((name) => past + seconds(name) <= within * 1.5);
  return at < 0 ? undefined : waiting.splice(at, 1)[0];
}

/** What a test about the functions of `file` which nobody has passed with would mention: their names and test ids, and the file. */
function words(sources, path, known) {
  const file = sources.file(path);
  if (!file) return [];
  const found = [posix.basename(path).replace(/\.tsx?$/, "")];
  file.functions.forEach(({ start, end }, i) => {
    if (known.has(sources.functionHash(file, i))) return;
    const text = file.text.slice(start, end);
    found.push(...[...text.matchAll(/data-testid=["'{`]+([\w-]+)/g)].map(([, id]) => id));
    const [, name] = /^(?:async )?(?:function )?([A-Za-z_]\w{3,})\s*[(<]/.exec(text) ?? [];
    if (name) found.push(name);
  });
  return found;
}

/** The same for the daemon, of which nobody knows what ran: the routes and the names of the files that this branch changes. */
function daemonWords() {
  const git = (...args) => spawnSync("git", args, { cwd: ROOT, encoding: "utf8" }).stdout.trim();
  const base = git("merge-base", "HEAD", "origin/main");
  if (!base) return [];
  return git("diff", "--name-only", base, "--", "src").split("\n").filter((path) => path && existsSync(join(ROOT, path))).flatMap((path) =>
    [posix.basename(path, ".rs"), ...[...readFileSync(join(ROOT, path), "utf8").matchAll(/"(\/(?:api|ws)[\w/-]*)/g)].map(([, route]) => route)]);
}

/**
 * The names of `tests`, the most telling first.
 *
 * @param {import("./sources.mjs").Sources} sources
 * @param {{ name: string, text: string, seconds: number, gone: string[] }[]} tests `text` is the test's own file, and `gone`
 *   the pieces that it ran and that have changed, as "path hash"
 * @param {Set<string>} known hashes of every piece that any test passed with
 */
export function ranked(sources, tests, known) {
  const paths = new Set(tests.flatMap(({ gone }) => gone.map((piece) => piece.split(" ")[0])));
  const about = [...new Set([...[...paths].flatMap((path) => words(sources, path, known)), ...daemonWords()])];
  const mentions = new Map(tests.map(({ name, text }) => [name, about.filter((word) => new RegExp(`(?<![\\w-])${word}(?![\\w-])`).test(text))]));
  const mentioned = count(mentions.values()), ran = count(tests.map(({ gone }) => new Set(gone)));
  const score = ({ name, gone }) => [...new Set(gone)].reduce((sum, piece) => sum + inverse(ran, piece), 0)
    + mentions.get(name).reduce((sum, word) => sum + inverse(mentioned, word), 0);
  // Of two that say as much, the quicker one.
  const scores = new Map(tests.map((test) => [test.name, score(test) / Math.sqrt(1 + test.seconds)]));
  return tests.map(({ name }) => name).sort((a, b) => scores.get(b) - scores.get(a));
}
