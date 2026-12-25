// Run the web unit tests: `npm test`, or some of them: `npm test -- composer`.
//
//   npm test -- --changed    only those that used a file which has changed since they passed here
//   npm test -- --changed --within 15   as many of those as start in 15 s, the ones that say the most about the change first
//   npm test -- --shard 2/4  the second of four equal parts
//   npm test -- --jobs 3     how many at a time
//
// Each file is a process of its own that boots a jsdom and bundles the parts of
// the app it is about, so what limits this is memory: one for each core of a
// 16-core desktop drove it into swap until it froze. As many run as there is
// room for (scripts/test/slots.mjs).

import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digest, ROOT } from "../../scripts/test/digest.mjs";
import { capacity, takeSlots } from "../../scripts/test/slots.mjs";
import { nextWithin, ranked } from "../../scripts/test/rank.mjs";
import { shardOf } from "../../scripts/test/shard.mjs";
import { useScratch } from "../../scripts/test/scratch.mjs";
import { allSources, Passed } from "../../scripts/test/unchanged.mjs";

/** What a file takes at its fullest, until it has said so itself. Bundling the whole chat screen takes 1.1 GB. */
const BYTES = 1.1e9;

const args = process.argv.slice(2);
const flag = (name) => args.includes(name) && args.splice(args.indexOf(name), 1).length > 0;
const changed = flag("--changed");
const value = (name, otherwise) => (args.includes(name) ? args.splice(args.indexOf(name), 2)[1] : otherwise);
const jobs = Number(value("--jobs", capacity())), within = Number(value("--within", Infinity));
const shard = shardOf(value("--shard", "1/1"));
if (!shard) {
  console.error("--shard needs i/n with 1 <= i <= n");
  process.exit(2);
}

process.chdir(join(ROOT, "web"));
useScratch();
const all = readdirSync("test", { recursive: true }).map((file) => join("test", file)).filter((file) => file.endsWith(".test.mjs")).sort();
const named = all.filter((file) => !args.length || args.some((part) => file.includes(part.replace(/^(web\/)?test\//, "")))).filter(shard);
if (!named.length) {
  console.error(`no test file is called like ${args.join(" ")}`);
  process.exit(2);
}
// Packages are not followed file by file.
const passed = new Passed("target/test/web.json", digest(process.version, ...["package-lock.json", "package.json", "tsconfig.json", "../scripts/test/record.mjs", "../scripts/test/sources.mjs"].map((file) => readFileSync(file))));
const seconds = (file) => passed.notes[file]?.seconds ?? 5;
const files = named.filter((file) => !changed || passed.reason(file)).sort((a, b) => seconds(b) - seconds(a));
const waiting = within === Infinity ? [...files]
  : ranked(allSources(), files.map((file) => ({ name: file, text: readFileSync(file, "utf8"), seconds: seconds(file), gone: passed.gone(file) })), passed.known);
if (files.length < named.length) console.log(`${named.length - files.length} of ${named.length} files used nothing that changed since they passed`);

const records = mkdtempSync(join(tmpdir(), "omp-pulse-web-test."));
const recorder = new URL("../../scripts/test/record.mjs", import.meta.url).href;
const began = Date.now();
const failed = [];
let started = 0;
await Promise.all(Array.from({ length: jobs }, async () => {
  for (let file; (file = nextWithin(waiting, { within, began, started: started++, seconds }));) {
    const room = await takeSlots({ bytes: passed.notes[file]?.bytes ?? BYTES });
    // The time for it may have gone by in the queue.
    if (started > 2 && Date.now() - began > within * 1000) {
      room.leave();
      waiting.unshift(file);
      return;
    }
    const at = Date.now();
    const folder = mkdtempSync(join(records, "of."));
    // The bundler's allocator would keep all that a bundle took, and memory is what limits how many run. No NODE_COMPILE_CACHE:
    // it keeps the bundles as well, which are never the same twice, so it took 1.5 GB and made a file 15% slower.
    const child = spawn(process.execPath, ["--experimental-vm-modules", "--disable-warning=ExperimentalWarning", "--test-reporter=spec", file], {
      env: { MIMALLOC_PURGE_DELAY: "0", ...process.env, OMP_PULSE_TEST_RECORD: folder, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${recorder}` },
      stdio: ["ignore", "pipe", "pipe"],
    });
    room.pid = child.pid;
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
    const code = await new Promise((resolve) => child.on("close", resolve));
    room.leave();
    if (code === 0) {
      const lines = readdirSync(folder).flatMap((name) => readFileSync(join(folder, name), "utf8").split("\n").filter(Boolean));
      const bytes = lines.reduce((sum, line) => sum + (line.startsWith("memory ") ? Number(line.slice(7)) : 0), 0);
      passed.pass(file, lines.filter((line) => !line.startsWith("memory ")), { seconds: (Date.now() - at) / 1000, bytes });
    }
    else {
      failed.push(file);
      passed.fail(file);
      // Failures only: what passed around them hid them.
      const from = output.indexOf("✖ failing tests:");
      console.log(`✖ ${file}\n${(from >= 0 ? output.slice(from) : output).trimEnd()}\n`);
    }
  }
}));
rmSync(records, { recursive: true, force: true });
passed.save();
console.log(`${files.length - waiting.length - failed.length} files passed, ${failed.length} failed in ${((Date.now() - began) / 1000).toFixed(1)} s, up to ${jobs} at a time`);
if (waiting.length) console.log(`${waiting.length} more files run what has changed, and were not started`);
if (failed.length) console.log(`failed: ${failed.join(" ")}`);
process.exit(failed.length ? 1 : 0);
