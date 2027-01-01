// Run end-to-end suites, each against its own throwaway daemon.
//
//   e2e/run.sh [--changed] [--within s] [--shard i/n] [--jobs n] [--verbose] <tier|suite>...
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
// With --changed a suite is left out when nothing that it used the last time it
// passed here has changed since (affected.mjs). With --within none is started
// after that many seconds, and those that say the most about the change go first
// (scripts/test/rank.mjs).
//
// Suites run side by side, as many as the machine has cores and memory for
// (scripts/test/slots.mjs), the longest first. They are load-sensitive: some measure how fast
// a key press is drawn. One that fails beside others is run again with the
// machine to itself, and that is the result, as it was when all of them ran
// alone. It is reported, so that a suite which keeps needing it gets fixed.

import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Affected } from "./affected.mjs";
import { nextWithin, ranked } from "../../scripts/test/rank.mjs";
import { useScratch } from "../../scripts/test/scratch.mjs";
import { shardOf } from "../../scripts/test/shard.mjs";
import { capacity, takeSlots } from "../../scripts/test/slots.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
process.chdir(ROOT);
useScratch();
const { env } = process;
/** A suite waiting for something that never comes held the whole tier for 15 minutes. */
const LIMIT = Number(env.OMP_PULSE_SUITE_LIMIT || 300);
/** How long each suite took last time, to start the longest first, and how much memory at its fullest, to know what fits. */
const NOTES = "target/e2e/notes.json";
/** A suite nobody has seen yet: Chromium, a real omp or two and the daemon, that is 0.4 to 2.4 GB. */
const UNSEEN = { seconds: 60, bytes: 1e9 };

const usage = (message) => {
  console.error(`e2e/run.sh: ${message}`);
  process.exit(2);
};

let shard = shardOf("1/1"), jobs = 0, within = Infinity, verbose = false, changed = false;
const targets = [];
for (const args = process.argv.slice(2); args.length;) {
  const arg = args.shift();
  if (arg === "--shard") {
    shard = shardOf(args.shift()) ?? usage("--shard needs i/n with 1 <= i <= n");
  } else if (arg === "--jobs") {
    jobs = Number(args.shift());
    if (!Number.isInteger(jobs) || jobs < 1) usage("--jobs needs a number");
  } else if (arg === "--within") {
    within = Number(args.shift());
    if (!(within > 0)) usage("--within needs a number of seconds");
  } else if (arg === "--changed") changed = true;
  else if (arg === "--verbose") verbose = true;
  else if (arg.startsWith("-")) usage(`unknown option ${arg}`);
  else targets.push(arg);
}
if (!targets.length) usage("name a tier (daemon omp browser android) or a suite");

const named = targets.flatMap((target) => {
  const dir = join("e2e", target);
  if (target !== "lib" && existsSync(dir) && statSync(dir).isDirectory()) {
    return readdirSync(dir).filter((file) => /\.(mjs|py)$/.test(file) && !/\.test\.mjs$|^test_/.test(file)).sort().map((file) => join(dir, file));
  }
  if (existsSync(target) && statSync(target).isFile()) return [target];
  return usage(`no tier or suite named '${target}' (tiers: daemon omp browser android)`);
}).filter(shard);

let herdr;
/** What a suite runs in: its command, and `alone` when it has something of the machine to itself. */
function how(suite) {
  const name = basename(suite).replace(/\.\w+$/, "");
  const command = [suite.endsWith(".py") ? "python3" : process.execPath, suite];
  const daemon = "e2e/with-test-daemon.sh";
  // One emulator, one screen.
  // These phones send prompts, so isolate the agent before the daemon
  // starts. Only the emulator tools need their SDK and AVD back.
  if (suite.startsWith("e2e/android/") && ["verify-computers", "verify-flight", "verify-page-studio"].includes(name)) {
    return { command: [daemon, "--scripted-model", "env", `HOME=${env.HOME}`, "e2e/with-emulator.sh", ...command], alone: true };
  }
  if (suite.startsWith("e2e/android/")) return { command: [daemon, "e2e/with-emulator.sh", ...command], alone: true };
  // Exercise a fresh Director child on the same conversation, without waiting a quarter of an hour.
  if (name === "verify-director") return { command: ["env", "OMP_PULSE_CHILD_IDLE_SECS=3", `OMP_BIN=${join(ROOT, "e2e/lib/director-omp.sh")}`, daemon, "--isolated-agent", ...command] };
  if (name === "verify-one-director" || name === "verify-director-acts" || name === "verify-director-model") return { command: ["env", `OMP_BIN=${join(ROOT, "e2e/lib/director-omp.sh")}`, daemon, "--isolated-agent", ...command] };
  if (/^verify-(stream-continuity|ask-compat|desktop-control|desktop-dialogs|modes|private-surfaces)$/.test(name)) return { command: [daemon, "--isolated-agent", ...command] };
  // These open omp in terminal programs, which look for their configuration in
  // the real home.
  if (/^verify-(tern|laptop)-handoff$/.test(name)) {
    // Without one the suite says so itself.
    herdr ??= spawnSync("scripts/test/herdr.sh", { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).stdout.trim();
    return { command: ["env", `PATH=${[herdr, env.PATH].filter(Boolean).join(":")}`, daemon, ...command], alone: true };
  }
  if (name === "verify-library" || name === "verify-helper-origins") return { command: [daemon, "--scripted-model", ...command] };
  // It gives every agent work at once, and six take 2 GB.
  if (name === "verify-new-chat") return { command: ["env", "OMP_PULSE_MAX_CHILDREN=3", daemon, "--scripted-model", ...command] };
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

/**
 * Run `suite` once, when there is room for it. Its files go to a directory of its own that goes with it. Null when `--within` is
 * over by then, unless it runs `anyhow`.
 */
async function attempt(suite, { count = 1, anyhow = false } = {}) {
  const room = await takeSlots({ bytes: note(suite).bytes, count });
  // The time for it may have gone by in the queue.
  if (!anyhow && late()) {
    room.leave();
    return null;
  }
  // Suites mkdtemp fixture trees (~130 MB each) and never deleted them; a few
  // tier runs filled the per-user /tmp quota, after which the daemon aborted on
  // start ("Disk quota exceeded") and 40 suites failed in 0 s like a regression.
  const scratch = mkdtempSync(join(tmpdir(), "e2e."));
  const began = Date.now();
  const [command, ...args] = how(suite).command;
  const child = spawn(command, args, { env: { ...env, ...parts, TMPDIR: scratch, OMP_PULSE_E2E_COVERAGE: join(scratch, "coverage") }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  running.add(child);
  room.pid = child.pid;
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
  // TERM first, so the harness still stops its daemon.
  const kill = (signal) => { try { process.kill(-child.pid, signal); } catch { /* gone */ } };
  const limit = setTimeout(() => { output += `\nstopped after ${LIMIT} s`; kill("SIGTERM"); setTimeout(kill, 20_000, "SIGKILL").unref(); }, LIMIT * 1000);
  const code = await new Promise((resolve) => child.on("exit", resolve));
  clearTimeout(limit);
  running.delete(child);
  room.leave();
  return { ok: code === 0, output, scratch, seconds: (Date.now() - began) / 1000, bytes: room.fullest || UNSEEN.bytes };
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

const affected = await Affected.of({ client: OMP_PULSE_TEST_CLIENT, daemon: OMP_PULSE_TEST_BIN, browser: named.some((suite) => suite.startsWith("e2e/browser/")) });
const reasons = new Map(changed ? named.map((suite) => [suite, affected.reason(suite, how(suite).command)]) : []);
const suites = named.filter((suite) => !changed || reasons.get(suite));
if (suites.length < named.length) console.log(`  ${named.length - suites.length} of ${named.length} suites used nothing that changed since they passed`);

const notes = existsSync(NOTES) ? JSON.parse(readFileSync(NOTES, "utf8")) : {};
const note = (suite) => notes[suite] ?? UNSEEN;
const failed = [], nervous = [];
const say = (suite, result, detail = "") => console.log(`  ${suite.padEnd(52)}${result}${detail}${reasons.get(suite) ? `  ${reasons.get(suite)}` : ""}`);
const secs = (n) => `(${n < 10 ? n.toFixed(1) : Math.round(n)}s)`;

async function settle(suite, result) {
  if (result.ok) {
    if (suite.startsWith("e2e/")) notes[suite] = { seconds: Math.round(result.seconds * 10) / 10, bytes: result.bytes };
    affected.passed(suite, how(suite).command, join(result.scratch, "coverage"));
  } else { failed.push(suite); keep(suite, result); }
  rmSync(result.scratch, { recursive: true, force: true, maxRetries: 3 });
}

const order = within === Infinity ? suites.toSorted((a, b) => note(b).seconds - note(a).seconds)
  : ranked(affected.sources, suites.map((suite) => ({ name: suite, text: readFileSync(suite, "utf8"), seconds: note(suite).seconds, gone: affected.gone(suite) })), affected.known(named));
const queue = order.filter((suite) => !how(suite).alone);
const alone = suites.filter((suite) => how(suite).alone);
const again = [];
let started = 0;
const late = () => started > 2 && Date.now() - began > within * 1000;
const width = Math.min(jobs || capacity(), queue.length);
await Promise.all(Array.from({ length: width }, async () => {
  for (let suite; (suite = nextWithin(queue, { within, began, started: started++, seconds: (name) => note(name).seconds }));) {
    const result = await attempt(suite);
    if (!result) {
      queue.unshift(suite);
      return;
    }
    if (!result.ok && width > 1) {
      again.push({ suite, first: result });
      rmSync(result.scratch, { recursive: true, force: true, maxRetries: 3 });
      continue;
    }
    say(suite, result.ok ? "ok " : "FAIL ", secs(result.seconds));
    if (verbose || !result.ok) console.log(verbose ? result.output : report(result.output));
    await settle(suite, result);
  }
}));
for (const { suite, first } of [...again, ...alone.map((suite) => ({ suite }))]) {
  // One that has failed is settled, however late: `--quick` ended in a TypeError here, not with what was wrong.
  const result = await attempt(suite, { count: capacity(), anyhow: Boolean(first) });
  if (!result) {
    queue.push(suite);
    continue;
  }
  say(suite, result.ok ? "ok " : "FAIL ", secs(result.seconds) + (first && result.ok ? ", after failing beside others:" : ""));
  if (first && result.ok) { nervous.push(suite); console.log(report(first.output).split("\n").filter((line) => /FAIL|Error/.test(line)).slice(0, 3).join("\n")); }
  if (verbose || !result.ok) console.log(verbose ? result.output : report(result.output));
  await settle(suite, result);
}
mkdirSync("target/e2e", { recursive: true });
writeFileSync(NOTES, JSON.stringify(notes, null, 1));

console.log(`e2e: ${suites.length - queue.length - failed.length} passed, ${failed.length} failed in ${Math.round((Date.now() - began) / 1000)} s`
  + `${built > 1 ? `, ${built.toFixed(1)} of them building` : ""}${width > 1 ? `, up to ${width} at a time` : ""}`);
if (queue.length) console.log(`${queue.length} more suites run what has changed, and were not started`);
if (nervous.length) console.log(`passed only alone: ${nervous.join(" ")}`);
if (failed.length) console.log(`failed: ${failed.join(" ")}`);
process.exit(failed.length ? 1 : 0);
