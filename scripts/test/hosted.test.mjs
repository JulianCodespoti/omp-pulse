// scripts/ci.sh --hosted against a stand-in for GitHub: it must never say that a
// branch passed which GitHub did not check, or did not check as it is here.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const HERE = fileURLToPath(new URL(".", import.meta.url));

/** Answers from `answers`, and notes what it was asked. The first look at the jobs finds one still running. */
const GH = `#!/usr/bin/env node
const fs = require("node:fs"), folder = process.env.GH_STAND_IN, args = process.argv.slice(2), what = args.slice(0, 2).join(" ");
fs.appendFileSync(folder + "/asked", what + "\\n");
const looks = fs.readFileSync(folder + "/asked", "utf8").split("\\n").filter((line) => line === what).length;
const { pulls, conclusion } = JSON.parse(fs.readFileSync(folder + "/answers", "utf8"));
const at = { startedAt: "2026-01-01T00:00:00Z", completedAt: "2026-01-01T00:01:30Z" };
const lint = { databaseId: 1, name: "Gate (rust-lint)", status: "completed", conclusion: "success", ...at };
const unit = { ...lint, databaseId: 2, name: "Web unit tests (1/4)", conclusion };
if (what === "pr list") console.log(JSON.stringify(pulls));
else if (what === "pr create") console.log("https://github.test/pull/7");
else if (what === "run list") console.log(JSON.stringify(looks < 2 ? [] : [{ databaseId: 9, url: "https://github.test/runs/9" }]));
else if (what === "run view") console.log(JSON.stringify(looks < 2 ? { status: "in_progress", jobs: [lint, { ...unit, status: "in_progress", conclusion: "" }] } : { status: "completed", conclusion, jobs: [lint, unit] }));
else if (args[0] === "api") console.log(["##[group]Run scripts/ci.sh", "##[endgroup]", "expected 1, got 2", "##[error]Process completed with exit code 1.", "Post job cleanup."].map((line) => "2026-01-01T00:00:01Z " + line).join("\\n"));
else process.exit(1);
`;

function branch(t, { pulls = [], conclusion = "success" } = {}) {
  const folder = mkdtempSync(join(tmpdir(), "hosted-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const tree = join(folder, "tree"), bin = join(folder, "bin");
  mkdirSync(join(tree, "scripts/test"), { recursive: true });
  mkdirSync(bin);
  for (const file of ["hosted.mjs", "digest.mjs"]) cpSync(join(HERE, file), join(tree, "scripts/test", file));
  writeFileSync(join(bin, "gh"), GH);
  chmodSync(join(bin, "gh"), 0o755);
  writeFileSync(join(folder, "answers"), JSON.stringify({ pulls, conclusion }));
  writeFileSync(join(folder, "asked"), "");
  const who = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null" };
  const env = { ...process.env, ...who, PATH: `${bin}:${process.env.PATH}`, GH_STAND_IN: folder, OMP_PULSE_HOSTED_POLL_MS: "5" };
  const git = (...args) => {
    const { status, stdout, stderr } = spawnSync("git", args, { cwd: tree, env, encoding: "utf8" });
    assert.equal(status, 0, stderr);
    return stdout.trim();
  };
  const commit = (text) => {
    writeFileSync(join(tree, "file"), text);
    git("add", "-A");
    git("commit", "-qm", text);
  };
  git("init", "-q", "--bare", "-b", "main", join(folder, "github"));
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", join(folder, "github"));
  commit("one");
  git("push", "-q", "origin", "main");
  git("switch", "-qc", "work");
  commit("two");
  return {
    tree, git, commit,
    asked: () => readFileSync(join(folder, "asked"), "utf8"),
    pushed: () => existsSync(join(folder, "github/refs/heads/work")) && git("rev-parse", "origin/work"),
    run: () => spawnSync(process.execPath, [join(tree, "scripts/test/hosted.mjs")], { env, encoding: "utf8" }),
  };
}

test("it waits for every job of the commit that is here, in a draft it opens", (t) => {
  const work = branch(t);
  const { status, stdout, stderr } = work.run();
  assert.equal(status, 0, stderr);
  assert.equal(work.pushed(), work.git("rev-parse", "HEAD"));
  assert.match(work.asked(), /pr create/);
  assert.match(stdout, /Gate \(rust-lint\)\s+ok\s+90s\nWeb unit tests \(1\/4\)\s+ok\s+90s/);
  assert.match(stdout, /2 passed, 0 failed/);
});

test("a job that fails fails the run, and its own words say why", (t) => {
  const work = branch(t, { pulls: [{ number: 7, url: "https://github.test/pull/7" }], conclusion: "failure" });
  const { status, stdout } = work.run();
  assert.equal(status, 1);
  assert.doesNotMatch(work.asked(), /pr create/, "it has a pull request already");
  assert.match(stdout, /Web unit tests \(1\/4\)\s+FAIL\s+90s\n\s+expected 1, got 2\n\n1 passed, 1 failed/);
});

test("what GitHub would not check as it is here is refused, before anything is pushed", (t) => {
  const refused = (work, why) => {
    const { status, stderr } = work.run();
    assert.equal(status, 2);
    assert.match(stderr, why);
    assert.equal(work.pushed(), false);
  };
  const dirty = branch(t);
  writeFileSync(join(dirty.tree, "file"), "three");
  refused(dirty, /uncommitted changes/);

  const behind = branch(t);
  behind.git("switch", "-q", "main");
  behind.commit("something else");
  behind.git("push", "-q", "origin", "main");
  behind.git("switch", "-q", "work");
  refused(behind, /conflicts with origin\/main/);

  const main = branch(t);
  main.git("switch", "-q", "main");
  refused(main, /branch of its own/);
});
