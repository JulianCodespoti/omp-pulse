// scripts/ci.sh --hosted: have GitHub run the whole gate on this branch, and say
// here how it ended.
//
// A laptop that keeps its cores for something else gave all agents together one
// and a half of them, and a `--changed` that takes six minutes took 86. Every pull
// request is checked on machines of its own anyway, so this pushes the branch,
// opens a draft pull request if there is none, and waits for those checks.

import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { ROOT } from "./digest.mjs";

const EVERY = Number(process.env.OMP_PULSE_HOSTED_POLL_MS || 10_000);
/** GitHub starts a run some seconds after the push. */
const STARTS_WITHIN = 30;

const stop = (message) => {
  console.error(`scripts/ci.sh --hosted: ${message}`);
  process.exit(2);
};
const run = (command, ...args) => spawnSync(command, args, { cwd: ROOT, encoding: "utf8", maxBuffer: 1e8 });
function out(command, ...args) {
  const { status, stdout, stderr, error } = run(command, ...args);
  if (status !== 0) stop(`${command} ${args.slice(0, 2).join(" ")} failed: ${(error?.message ?? stderr).trim()}`);
  return stdout.trim();
}
/** One failed look at GitHub does not end a wait of minutes. */
async function look(...args) {
  for (let left = 5; ; left--) {
    const { status, stdout, stderr } = run("gh", ...args);
    if (status === 0) return JSON.parse(stdout);
    if (!left) stop(`gh ${args[0]} ${args[1]} failed: ${stderr.trim()}`);
    await sleep(EVERY);
  }
}

const branch = out("git", "branch", "--show-current");
if (!branch || branch === "main") stop("needs a branch of its own, not main");
if (out("git", "status", "--porcelain")) stop("GitHub checks what is committed, and there are uncommitted changes");
out("git", "fetch", "--quiet", "origin", "main");
// GitHub starts no checks at all for a pull request that does not merge.
if (run("git", "merge-tree", "--write-tree", "origin/main", "HEAD").status !== 0) stop("conflicts with origin/main: merge it first");
const commit = out("git", "rev-parse", "HEAD");
out("git", "push", "--quiet", "origin", `HEAD:refs/heads/${branch}`);

let [pull] = await look("pr", "list", "--head", branch, "--state", "open", "--json", "number,url");
pull ??= { url: out("gh", "pr", "create", "--draft", "--fill", "--head", branch) };
console.log(`${pull.url} at ${commit.slice(0, 8)}`);

let checks;
for (let tries = 0; !checks; tries++) {
  if (tries > STARTS_WITHIN) stop("GitHub started no checks for this commit");
  if (tries) await sleep(EVERY);
  [checks] = await look("run", "list", "--workflow", "ci.yml", "--event", "pull_request", "--commit", commit, "--json", "databaseId,url");
}

const seconds = ({ startedAt, completedAt }) => Math.round((new Date(completedAt) - new Date(startedAt)) / 1000);
/** What the step that failed has said: not how the machine was set up before it, nor the cleaning up after. */
function reason({ databaseId }) {
  const { stdout } = run("gh", "api", `repos/{owner}/{repo}/actions/jobs/${databaseId}/logs`, "--allow-escape-sequences");
  const lines = stdout.split("\n").map((line) => line.replace(/^\uFEFF?\S+Z /, ""));
  const error = lines.findIndex((line) => line.startsWith("##[error]"));
  const end = error < 0 ? lines.length : error;
  return lines.slice(lines.lastIndexOf("##[endgroup]", end) + 1, end).slice(-60).map((line) => `    ${line}`).join("\n");
}

const said = new Set(), failed = [];
for (;;) {
  const { status, conclusion, jobs } = await look("run", "view", String(checks.databaseId), "--json", "status,conclusion,jobs");
  for (const job of jobs) {
    if (job.status !== "completed" || said.has(job.databaseId)) continue;
    said.add(job.databaseId);
    const ok = ["success", "skipped"].includes(job.conclusion);
    console.log(`${job.name.padEnd(42)}${ok ? "ok   " : "FAIL "} ${seconds(job)}s`);
    if (ok) continue;
    failed.push(job.name);
    console.log(reason(job));
  }
  if (status === "completed") {
    console.log(`\n${said.size - failed.length} passed, ${failed.length} failed: ${checks.url}`);
    if (conclusion === "cancelled") console.log("cancelled: a newer commit was pushed to this branch");
    process.exit(conclusion === "success" ? 0 : 1);
  }
  await sleep(EVERY);
}
