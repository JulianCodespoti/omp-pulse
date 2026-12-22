#!/usr/bin/env node
// Tell the maintainer which omp surfaces broke: open the one compatibility
// issue, or add to it while it is open.
//
//   GH_TOKEN=... GH_REPO=owner/name RUN_URL=... VERSIONS="v19.8.9" \
//     node scripts/omp/compat-issue.mjs broken-surfaces.jsonl
//
// Run by .github/workflows/omp-compat.yml. Each input line is
// {omp, surface, loses, detail}, as e2e/omp/verify-private-surfaces.py writes it.
// WHY one issue: the weekly run repeats every break until it is fixed, and an
// issue per run would bury the first report of a new one.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const LABEL = "omp-compat";

export function parseReport(text) {
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

/** Suite output holds text from omp: keep it from ending the code span, mentioning people or adding lines. */
const quoted = (text) => `\`${String(text).replace(/[`\r\n]+/g, " ").trim().slice(0, 300)}\``;
/** The line that says a surface is broken on a version; its presence means "already reported". */
const heading = ({ omp, surface }) => `**${surface}** (omp ${omp})`;

/**
 * What to post for `broken`, given the text already in the open issue (undefined
 * when there is none): `{ title, body }` for a new issue, `{ body }` for a
 * comment, or undefined when the issue already says all of it.
 */
export function compose(broken, { versions, runUrl, existing }) {
  if (!broken.length) {
    const line = `The compatibility run for ${versions} stopped before its suites finished, so nothing is known about it.`;
    if (existing?.includes(line)) return undefined;
    const body = `${line}\n\n${runUrl}`;
    return existing === undefined ? { title: "The omp compatibility run is failing", body } : { body };
  }
  const news = broken.filter((entry) => !existing?.includes(heading(entry)));
  if (!news.length) return undefined;
  const body = `${news.map((entry) => `- ${heading(entry)}\n  Pulse loses: ${entry.loses}\n  ${quoted(entry.detail)}`).join("\n")}\n\n${runUrl}`;
  if (existing !== undefined) return { body };
  const surfaces = [...new Set(news.map((entry) => entry.surface))];
  const newest = news.map((entry) => entry.omp).sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1);
  const title = `omp ${newest} breaks ${surfaces.length === 1 ? surfaces[0] : `${surfaces.length} surfaces Pulse uses`}`;
  return { title, body: `${body}\n\nHow each surface is used: \`extensions/README.md\`.` };
}

function main(path) {
  const gh = (...args) => execFileSync("gh", args, { encoding: "utf8" });
  const broken = existsSync(path) ? parseReport(readFileSync(path, "utf8")) : [];
  gh("label", "create", LABEL, "--force", "--description", "A new omp release broke something Pulse relies on");
  const [open] = JSON.parse(gh("issue", "list", "--state", "open", "--label", LABEL, "--limit", "1", "--json", "number,body,comments"));
  const existing = open && [open.body, ...open.comments.map((comment) => comment.body)].join("\n");
  const post = compose(broken, { versions: process.env.VERSIONS, runUrl: process.env.RUN_URL, existing });
  if (!post) console.log(`#${open.number} already reports this`);
  else if (open) console.log(gh("issue", "comment", String(open.number), "--body", post.body));
  else console.log(gh("issue", "create", "--label", LABEL, "--title", post.title, "--body", post.body));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv[2]);
