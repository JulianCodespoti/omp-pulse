// The checks behind scripts/ci.sh, which says how to run them.
//
// A step starts when those it is `after` are done and nothing else is running in
// its `lane`: two cargo commands on one target directory would only wait for each
// other. Everything else runs side by side. A `timed` step has tests in it that
// give up after a while: if it fails beside others it is run again by itself, and
// that is the result.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { digest, ROOT } from "./digest.mjs";
import { Passed } from "./unchanged.mjs";

process.chdir(ROOT);
const { env } = process;
// An identity left exported by an earlier manual build makes build.rs refuse
// every cargo step in 0 s, which reads like a regression.
delete env.OMP_PULSE_DAEMON_ID;
delete env.VITE_RELEASE_ID;

const usage = (message) => {
  console.error(`scripts/ci.sh: ${message}`);
  process.exit(2);
};
let full = false, changed = false, quick = false, group = "", shard = "1/1";
for (const args = process.argv.slice(2); args.length;) {
  const arg = args.shift();
  if (arg === "--full") full = true;
  else if (arg === "--changed") changed = true;
  else if (arg === "--quick") changed = quick = true;
  else if (arg === "--group") {
    group = args.shift();
    if (!["web", "rust", "browser"].includes(group)) usage("--group takes web, rust or browser");
  } else if (arg === "--shard") shard = args.shift() ?? "";
  else usage(`unknown argument: ${arg}`);
}
if (full && group) usage("--full runs every group; drop --group");
if (shard !== "1/1" && group !== "browser") usage("--shard is for --group browser");

// What a step reads, as git pathspecs, for --changed. A step without `uses`
// decides by itself, or is so quick that it always runs. `hosted` steps are left
// to hosted CI by --changed, and `later` ones to --changed by --quick.
const RUST = ["src", "tests", "extensions", "build.rs", "Cargo.toml", "Cargo.lock", "protocol-version.json", "docs/user/plugins.md", "examples"];
const PARTS = ["scripts/release"];

/** For the web unit tests and the browser suites. Those that say the most about the change go first. */
const REACHED = changed ? ["--changed", ...(quick ? ["--within", "15"] : [])] : [];

const sh = (script) => ["bash", "-c", `set -euo pipefail; ${script}`];
// 75 (EX_TEMPFAIL) comes from a queue in front of cargo on a shared machine: no turn yet.
const cargo = (args, before = "") => sh(`${before} code=75; while [ $code = 75 ]; do code=0; nice -n 10 cargo ${args} || code=$?; [ $code != 75 ] || sleep 1; done; exit $code`);

const STEPS = [
  // Before anything else: most steps use a package of the web client.
  { name: "web packages", groups: ["web", "rust", "browser"], first: true, run: sh("[ web/node_modules/.package-lock.json -nt web/package-lock.json ] || npm ci --prefix web --no-audit --no-fund") },
  // build.rs refuses to compile a release without public/app, the web client it
  // embeds. That is generated (ignored by git), so a fresh clone has none: build
  // it once. An existing build is left alone.
  { name: "web client (public/app)", groups: ["web", "rust"], hosted: true, run: sh(`
      [ -f public/app/index.html ] && [ -f public/app/release-id ] && exit
      cd web && npx vite build --base=./ --outDir ../public/app --emptyOutDir --sourcemap false`) },

  { name: "docs match the code", groups: ["web"], run: ["scripts/docs/check-docs.sh"] },
  { name: "brand tokens in sync", groups: ["web"], run: ["node", "scripts/brand/sync-tokens.mjs", "--check"] },
  { name: "web typecheck", groups: ["web"], uses: ["web", "protocol-version.json"], run: ["npm", "--prefix", "web", "run", "--silent", "typecheck"] },
  { name: "web unit tests", timed: true, groups: ["web"], run: ["nice", "-n", "10", "node", "web/test/run.mjs", ...REACHED] },
  // The website is made of the docs, the changelog and the brand.
  { name: "website build and tests", groups: ["web"], uses: ["website", "docs", "brand", "*.md", "LICENSE", "Cargo.toml", "web/public", "web/package-lock.json", "audit"], run: sh("node website/build.mjs && node --test website/site.test.mjs") },
  { name: "extension and tooling tests", groups: ["web"], uses: ["extensions", "scripts", "install.sh", "install.ps1", ".github", "src", "web/src", "web/package-lock.json", "mobile", "e2e", "Cargo.toml", "Cargo.lock", "protocol-version.json"], run: ["node", "--test", "extensions/test/*.test.mjs", "scripts/**/*.test.mjs"] },
  { name: "deploy scripts", timed: true, groups: ["web"], uses: ["scripts/deploy", "scripts/release"], run: sh("scripts/deploy/pulse-restart.test.sh && scripts/deploy/deploy-parts.test.sh") },
  // Each harness is a folder with a run.py; a new one is picked up by adding it.
  { name: "Android host-JVM tests", groups: ["web"], uses: ["mobile"], run: sh(`
      status=0
      for runner in mobile/android/host-tests/*/run.py; do
        out="$(python3 "$runner" 2>&1)" || { echo "FAIL $runner"; tail -20 <<<"$out"; status=1; }
      done
      exit $status`) },
  { name: "Android transfer tooling", groups: ["web"], uses: ["scripts/android"], run: ["python3", "-m", "unittest", "discover", "-s", "scripts/android/tests", "-p", "test_*.py"] },
  { name: "phone harness tests", timed: true, groups: ["web"], uses: ["phone-harness"], run: ["python3", "-m", "unittest", "discover", "-s", "phone-harness/tests"] },
  { name: "e2e helper tests", groups: ["web"], uses: ["e2e/daemon"], run: ["python3", "-m", "unittest", "discover", "-s", "e2e/daemon", "-p", "test_*.py"] },

  // A hosted matrix's three OSes reduce to: build and test on this host, and
  // type-check the other platforms. windows-gnu covers the Windows code paths.
  // The macOS FFI needs the Apple SDK, so `cargo check --target *-apple-darwin`
  // fails on `ring` from Linux and is not part of this gate.
  { name: "cargo fmt --check", groups: ["rust"], uses: RUST, run: ["cargo", "fmt", "--check"] },
  // --locked: a Cargo.lock that disagrees with Cargo.toml fails here instead of
  // being silently re-resolved.
  { name: "cargo clippy -D warnings", groups: ["rust"], lane: "release", hosted: true, after: "web client (public/app)", run: cargo("clippy --locked --release --all-targets -- -D warnings") },
  // What a deploy to one's own daemon builds (scripts/deploy/pulse-deploy.sh).
  { name: "cargo clippy, no embedded client", groups: ["rust"], lane: "debug", uses: RUST, run: cargo("clippy --locked --all-targets --no-default-features -- -D warnings") },
  { name: "cargo build --release", groups: ["rust"], lane: "release", hosted: true, after: "cargo clippy -D warnings", run: cargo("build --locked --release") },
  // The daemon that the suites run, and with it all that the tests link.
  { name: "daemon", groups: ["rust"], lane: "live", uses: [...RUST, ...PARTS], run: ["scripts/release/build-part.sh", "daemon"] },
  { name: "cargo test", timed: true, groups: ["rust"], lane: "live", after: "daemon", uses: RUST, run: cargo("test --locked --profile live --no-default-features", "export CARGO_INCREMENTAL=1;") },
  { name: "windows cross-check", groups: ["rust"], lane: "windows", later: true, uses: RUST, run: cargo("check --locked --target x86_64-pc-windows-gnu --all-targets --no-default-features", 'export RUSTFLAGS="${RUSTFLAGS:-} -Dwarnings";') },
  { name: "windows zero warnings", groups: ["rust"], lane: "windows", hosted: true, after: "cargo build --release", run: cargo("build --locked --release --target x86_64-pc-windows-gnu", 'export RUSTFLAGS="${RUSTFLAGS:-} -Dwarnings";') },
  { name: "e2e: daemon", timed: true, groups: ["rust"], after: "daemon", later: true, uses: [...RUST, ...PARTS, "e2e/daemon", "e2e/lib", "e2e/*.sh"], run: ["e2e/run.sh", "daemon"] },
  { name: "fresh-machine acceptance", timed: true, groups: ["rust"], hosted: true, after: "cargo build --release", run: ["bash", "e2e/fresh-install.sh"] },

  // Every suite that a change can reach is a part of --changed.
  // It does the same for each of its suites.
  { name: "e2e: browser", groups: ["browser", ...(changed ? ["web", "rust"] : [])], after: "daemon", shows: true, run: ["e2e/run.sh", ...REACHED, "--shard", shard, "browser"] },

  // The container command is configurable because docker access differs per host
  // (group membership, rootless, or sudo).
  { name: "musl static build", groups: ["full"], lane: "musl", run: sh(`
      \${DOCKER:-docker} run --rm -v "$PWD":/src:ro -v /tmp/musl-target:/target -w /src \\
        -e CARGO_TARGET_DIR=/target rust:1-slim sh -c \\
        "apt-get update -qq >/dev/null 2>&1 && apt-get install -y -qq musl-tools >/dev/null 2>&1 &&
         rustup target add x86_64-unknown-linux-musl >/dev/null 2>&1 &&
         cargo build --release --locked --target x86_64-unknown-linux-musl"`) },
  // Gradle's preBuild requires the Capacitor sync output and the phone-mode
  // daemon library even for JVM tests, so produce both first.
  { name: "Android unit tests", groups: ["full"], run: sh(`
      (cd mobile && { [ node_modules/.package-lock.json -nt package-lock.json ] || npm ci --no-audit --no-fund; } && npx cap sync android)
      scripts/android/build-runtime.sh
      cd mobile/android && JAVA_HOME="\${OMP_PULSE_JDK:-\${JAVA_HOME:-}}" ./gradlew --no-daemon testDebugUnitTest`) },
  { name: "e2e: omp", groups: ["full"], after: "e2e: browser", run: ["e2e/run.sh", "omp"] },
  { name: "interrupted conversation and rendering budgets", groups: ["full"], after: "e2e: browser", run: ["bash", "scripts/ui/quality.sh", "--after-browser"] },
  { name: "e2e: android", groups: ["full"], after: "e2e: omp", run: ["e2e/run.sh", "android"] },
];

const wanted = STEPS.filter(({ groups }) => full || (group ? [group] : ["web", "rust"]).some((name) => groups.includes(name)))
  .filter((step) => !(changed && step.hosted) && !(quick && step.later));

/** Everything git would commit below `specs`, by content. */
function contents(specs) {
  const { stdout, status } = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...specs], { encoding: "utf8", maxBuffer: 1e8 });
  if (status !== 0) throw new Error("git ls-files failed");
  return [...new Set(stdout.split("\0"))].filter((file) => file && existsSync(file)).sort().flatMap((file) => [file, readFileSync(file)]);
}
const passed = new Passed("target/test/gate.json", "");
const inputs = new Map(wanted.filter((step) => step.uses).map((step) => [step, digest(JSON.stringify(step), process.version, ...contents(step.uses))]));
const steps = wanted.filter((step) => !changed || !inputs.has(step) || passed.results[step.name] !== inputs.get(step));

const began = Date.now();
const secs = (since) => `${Math.round((Date.now() - since) / 1000)}s`;
const running = new Set();
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    for (const child of running) try { process.kill(-child.pid, "SIGTERM"); } catch { /* gone */ }
    process.exit(130);
  });
}

const attempt = (step) => new Promise((resolve) => {
  const at = Date.now();
  const child = spawn(step.run[0], step.run.slice(1), { stdio: ["ignore", "pipe", "pipe"], detached: true });
  running.add(child);
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => {
      output += chunk;
      // One line per suite as each finishes: this step is the longest.
      if (step.shows) process.stdout.write(chunk);
    });
  }
  child.on("error", (error) => { output += error; });
  child.on("close", (code) => { running.delete(child); resolve({ ok: code === 0, output, took: secs(at) }); });
});

const failed = [];
let done = 0;
const say = (step, { ok, output, took }, note = "") => {
  console.log(`${step.name.padEnd(42)}${ok ? "ok   " : "FAIL "} ${took}${note}`);
  if (!ok && !step.shows) console.log(output.trimEnd().split("\n").slice(-(changed ? 40 : 12)).map((line) => `    ${line}`).join("\n"));
};
function finish(step, result, note) {
  say(step, result, note);
  const { ok } = result;
  if (ok) {
    done += 1;
    if (inputs.has(step)) passed.results[step.name] = inputs.get(step);
  } else {
    failed.push(step.name);
    delete passed.results[step.name];
  }
  passed.save();
}

for (const step of steps.filter(({ first }) => first)) {
  finish(step, await attempt(step));
  if (failed.length) process.exit(1);
}
const waiting = new Set(steps.filter(({ first }) => !first)), active = new Set(), again = [];
await new Promise((resolve) => {
  const next = () => {
    if (!waiting.size && !active.size) return resolve();
    const pending = new Set([...waiting, ...active].map(({ name }) => name));
    for (const step of waiting) {
      if (pending.has(step.after) || (step.lane && [...active].some(({ lane }) => lane === step.lane))) continue;
      waiting.delete(step);
      active.add(step);
      const beside = active.size > 1;
      attempt(step).then((result) => {
        active.delete(step);
        if (result.ok || !step.timed || (!beside && !active.size)) finish(step, result);
        else {
          say(step, result, ", beside others: will run again by itself");
          again.push(step);
        }
        next();
      });
    }
  };
  next();
});
for (const step of again) finish(step, await attempt(step), ", by itself");

console.log();
if (changed) {
  const left = wanted.length - steps.length;
  if (left) console.log(`${left} steps read nothing that changed since they passed`);
  if (quick) console.log(`left to --changed, before a commit: ${STEPS.filter((step) => step.later).map((step) => step.name).join(", ")}, and the tests that were not started`);
  console.log(`left to hosted CI: ${STEPS.filter((step) => step.hosted).map((step) => step.name).join(", ")}`);
}
console.log(`${done} passed, ${failed.length} failed in ${secs(began)}`);
if (failed.length) {
  console.log(`failed: ${failed.join(", ")}`);
  process.exit(1);
}
