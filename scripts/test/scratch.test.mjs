import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const MODULE = new URL("scratch.mjs", import.meta.url).href;
const { OMP_PULSE_SCRATCH: _outer, ...env } = process.env;

/** A run that leaves a file behind, says where, and then does `after`. */
const run = (after) => ["--input-type=module", "-e", `
  import { useScratch } from ${JSON.stringify(MODULE)};
  import { writeFileSync } from "node:fs";
  import { tmpdir } from "node:os";
  useScratch();
  writeFileSync(tmpdir() + "/left", "");
  console.log(tmpdir());
  ${after}`];

const inFolder = (body) => async () => {
  const below = mkdtempSync(join(tmpdir(), "s"));
  try {
    await body(below, { env: { ...env, TMPDIR: below }, encoding: "utf8" });
  } finally {
    rmSync(below, { recursive: true, force: true });
  }
};

test("a run takes what it made with it, also when it fails", inFolder((below, options) => {
  const { stdout, status } = spawnSync(process.execPath, run("process.exit(3)"), options);
  assert.equal(status, 3);
  assert.ok(stdout.trim().startsWith(join(below, "pulse.")), stdout);
  assert.deepEqual(readdirSync(below), []);
}));

test("the next run takes what a killed one left, and nothing else", inFolder(async (below, options) => {
  const [killed, busy] = [0, 1].map(() => spawn(process.execPath, run("setInterval(() => {}, 1000)"), options));
  try {
    const folders = await Promise.all([killed, busy].map(async ({ stdout }) => String((await once(stdout, "data"))[0]).trim()));
    killed.kill("SIGKILL");
    await once(killed, "exit");
    mkdirSync(join(below, "pulse.notes"));
    writeFileSync(join(below, "mine"), "");
    assert.deepEqual(folders.map((folder) => existsSync(join(folder, "left"))), [true, true]);

    assert.equal(spawnSync(process.execPath, run(""), options).status, 0);
    assert.deepEqual(folders.map((folder) => existsSync(join(folder, "left"))), [false, true]);
    assert.deepEqual(readdirSync(below).sort(), ["mine", `pulse.${busy.pid}`, "pulse.notes"].sort());
  } finally {
    busy.kill("SIGKILL");
  }
}));

test("a run inside a run uses the folder of the outer one", inFolder((below, options) => {
  const { stdout } = spawnSync(process.execPath, run(`
    const { spawnSync } = await import("node:child_process");
    const inner = spawnSync(process.execPath, ${JSON.stringify(run(""))}, { encoding: "utf8" });
    const { existsSync } = await import("node:fs");
    console.log(inner.stdout.trim());
    console.log(existsSync(tmpdir() + "/left"));`), options);
  const [outer, inner, still] = stdout.trim().split("\n");
  assert.equal(inner, outer);
  assert.equal(still, "true");
}));
