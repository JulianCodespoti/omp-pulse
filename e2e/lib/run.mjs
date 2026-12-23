// Run end-to-end suites, each against its own throwaway daemon.
//
//   e2e/run.sh [--shard i/n] [--jobs n] <tier|suite>...
//
// A tier is a directory of suites grouped by what running them needs (see
// e2e/README.md). A suite is any *.mjs or *.py file directly in it, except the
// unit tests of the suites' own helpers (*.test.mjs, test_*.py), which the gate
// runs separately. So adding a suite is adding a file: nothing to register.
//
// The daemon and the web client are built first if their sources changed. Every
// suite runs under e2e/with-test-daemon.sh (its own port, token, sessions root,
// state and runtime directories); android suites also under e2e/with-emulator.sh.
//
// Suites run side by side, as many as the machine has cores and memory for
// (slots.mjs), the longest first. They are load-sensitive: some measure how fast
// a key press is drawn. One that fails beside others is run again with the
// machine to itself, and that is the result, as it was when all of them ran
// alone. It is reported, so that a suite which keeps needing it gets fixed.

import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { capacity, jobsThatFit, takeSlots } from "./slots.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
process.chdir(ROOT);
const { env } = process;
/** A suite waiting for something that never comes held the whole tier for 15 minutes. */
const LIMIT = Number(env.OMP_PULSE_SUITE_LIMIT || 300);
/** How long each suite took last time, to start the longest first. */
const TIMES = "target/e2e/times.json";

const usage = (message) => {
  console.error(`e2e/run.sh: ${message}`);
  process.exit(2);
};

let shard = [1, 1], jobs = 0;
const targets = [];
for (const args = process.argv.slice(2); args.length;) {
  const arg = args.shift();
  if (arg === "--shard") {
    const [, i, n] = /^([1-9]\d*)\/([1-9]\d*)$/.exec(args.shift() ?? "") ?? [];
    if (!i || Number(i) > Number(n)) usage("--shard needs i/n with 1 <= i <= n");
    shard = [Number(i), Number(n)];
  } else if (arg === "--jobs") {
    jobs = Number(args.shift());
    if (!Number.isInteger(jobs) || jobs < 1) usage("--jobs needs a number");
  } else if (arg.startsWith("-")) usage(`unknown option ${arg}`);
  else targets.push(arg);
}
if (!targets.length) usage("name a tier (daemon omp browser android) or a suite");

const suites = targets.flatMap((target) => {
  const dir = join("e2e", target);
  if (target !== "lib" && existsSync(dir) && statSync(dir).isDirectory()) {
    return readdirSync(dir).filter((file) => /\.(mjs|py)$/.test(file) && !/\.test\.mjs$|^test_/.test(file)).sort().map((file) => join(dir, file));
  }
  if (existsSync(target) && statSync(target).isFile()) return [target];
  return usage(`no tier or suite named '${target}' (tiers: daemon omp browser android)`);
}).filter((_, index) => index % shard[1] === shard[0] - 1);

/** What a suite runs in: its command, and `alone` when it has something of the machine to itself. */
function how(suite) {
  const name = basename(suite).replace(/\.\w+$/, "");
  const command = [suite.endsWith(".py") ? "python3" : process.execPath, suite];
  const daemon = "e2e/with-test-daemon.sh";
  // One emulator, one screen.
  if (suite.startsWith("e2e/android/")) return { command: [daemon, "e2e/with-emulator.sh", ...command], alone: true };
  if (name === "verify-director") return { command: ["env", `OMP_BIN=${join(ROOT, "e2e/lib/director-omp.sh")}`, daemon, "--isolated-agent", ...command] };
  if (/^verify-(stream-continuity|ask-compat|desktop-control|desktop-dialogs|modes|private-surfaces)$/.test(name)) return { command: [daemon, "--isolated-agent", ...command] };
  // These open omp in the developer's own terminal programs, which look for
  // their configuration in the real home.
  if (/^verify-(tern|laptop)-handoff$/.test(name)) return { command: [daemon, ...command], alone: true };
  // The scripted model, unless a real one was asked for by name.
  return { command: [daemon, ...(env.OMP_PULSE_TEST_MODEL ? [] : ["--scripted-model"]), ...command] };
}

/** The part of this source tree that `scripts/release/build-part.sh` built, or had. */
const build = (part) => new Promise((resolve) => {
  const child = spawn("scripts/release/build-part.sh", [part], { stdio: ["ignore", "pipe", "pipe"] });
  let path = "", log = "";
  child.stdout.on("data", (chunk) => { path += chunk; });
  child.stderr.on("data", (chunk) => { log += chunk; });
  child.on("close", (code) => {
    if (code === 0) return resolve(path.trim());
    console.error(`the ${part} does not build:\n${log.split("\n").slice(-40).join("\n")}`);
    process.exit(1);
  });
});

const running = new Set();
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    for (const child of running) try { process.kill(-child.pid, "SIGTERM"); } catch { /* gone */ }
    process.exit(130);
  });
}

/** Run `suite` once. Its files go to a directory of its own that goes with it. */
async function attempt(suite) {
  // Suites mkdtemp fixture trees (~130 MB each) and never deleted them; a few
  // tier runs filled the per-user /tmp quota, after which the daemon aborted on
  // start ("Disk quota exceeded") and 40 suites failed in 0 s like a regression.
  const scratch = mkdtempSync(join(tmpdir(), "e2e."));
  const began = Date.now();
  const [command, ...args] = how(suite).command;
  const child = spawn(command, args, { env: { ...env, ...parts, TMPDIR: scratch }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  running.add(child);
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
  // TERM first, so the harness still stops its daemon.
  const kill = (signal) => { try { process.kill(-child.pid, signal); } catch { /* gone */ } };
  const limit = setTimeout(() => { output += `\nstopped after ${LIMIT} s`; kill("SIGTERM"); setTimeout(kill, 20_000, "SIGKILL").unref(); }, LIMIT * 1000);
  const code = await new Promise((resolve) => child.on("exit", resolve));
  clearTimeout(limit);
  running.delete(child);
  return { ok: code === 0, output, scratch, seconds: (Date.now() - began) / 1000 };
}

/** Keep all of it for CI to attach: 25 lines are rarely enough to fix a failure on a machine nobody can open. */
function keep(suite, { output, scratch }) {
  if (!env.OMP_PULSE_E2E_FAILURES) return;
  const kept = join(env.OMP_PULSE_E2E_FAILURES, basename(suite));
  mkdirSync(kept, { recursive: true });
  writeFileSync(join(kept, "output.log"), output);
  for (const file of readdirSync(scratch, { recursive: true })) {
    const path = join(scratch, file);
    if (file.endsWith(".png") && statSync(path).size < 5e6) cpSync(path, join(kept, basename(file)));
  }
}

/** The end of what a failed suite said, without the daemon's log: that hid every check and the exception that failed it. */
const report = (output) => (output.split("--- test daemon log (tail) ---")[0] || output).trimEnd().split("\n").slice(-25).map((line) => `      ${line}`).join("\n");

const began = Date.now();
const [OMP_PULSE_TEST_BIN, OMP_PULSE_TEST_CLIENT] = await Promise.all([build("daemon"), build("client")]);
const parts = { OMP_PULSE_TEST_BIN, OMP_PULSE_TEST_CLIENT };
const built = (Date.now() - began) / 1000;

const times = existsSync(TIMES) ? JSON.parse(readFileSync(TIMES, "utf8")) : {};
const failed = [], nervous = [];
const say = (suite, result, detail = "") => console.log(`  ${suite.padEnd(52)}${result}${detail}`);
const secs = (n) => `(${n < 10 ? n.toFixed(1) : Math.round(n)}s)`;

async function settle(suite, result) {
  if (result.ok) times[suite] = Math.round(result.seconds * 10) / 10;
  else { failed.push(suite); keep(suite, result); }
  rmSync(result.scratch, { recursive: true, force: true, maxRetries: 3 });
}

const queue = suites.filter((suite) => !how(suite).alone).sort((a, b) => (times[b] ?? 60) - (times[a] ?? 60));
const alone = suites.filter((suite) => how(suite).alone);
const again = [];
const width = Math.min(jobs || jobsThatFit(), queue.length);
await Promise.all(Array.from({ length: width }, async () => {
  for (let suite; (suite = queue.shift());) {
    const release = await takeSlots();
    const result = await attempt(suite);
    release();
    if (!result.ok && width > 1) {
      again.push({ suite, first: result });
      rmSync(result.scratch, { recursive: true, force: true, maxRetries: 3 });
      continue;
    }
    say(suite, result.ok ? "ok " : "FAIL ", secs(result.seconds));
    if (!result.ok) console.log(report(result.output));
    await settle(suite, result);
  }
}));
for (const { suite, first } of [...again, ...alone.map((suite) => ({ suite }))]) {
  const release = await takeSlots(capacity());
  const result = await attempt(suite);
  release();
  say(suite, result.ok ? "ok " : "FAIL ", secs(result.seconds) + (first && result.ok ? ", after failing beside others:" : ""));
  if (first && result.ok) { nervous.push(suite); console.log(report(first.output).split("\n").filter((line) => /FAIL|Error/.test(line)).slice(0, 3).join("\n")); }
  if (!result.ok) console.log(report(result.output));
  await settle(suite, result);
}
mkdirSync("target/e2e", { recursive: true });
writeFileSync(TIMES, JSON.stringify(times, null, 1));

console.log(`e2e: ${suites.length - failed.length} passed, ${failed.length} failed in ${Math.round((Date.now() - began) / 1000)} s`
  + `${built > 1 ? `, ${built.toFixed(1)} of them building` : ""}${width > 1 ? `, ${width} at a time` : ""}`);
if (nervous.length) console.log(`passed only alone: ${nervous.join(" ")}`);
if (failed.length) console.log(`failed: ${failed.join(" ")}`);
process.exit(failed.length ? 1 : 0);
