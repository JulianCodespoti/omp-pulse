import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const version = readFileSync(join(root, "Cargo.toml"), "utf8").match(/^version = "([^"]+)"/m)[1];

test("the carriage returns from Windows jq are not part of the target names", (t) => {
  const work = mkdtempSync(join(tmpdir(), "targets-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const targets = ["aarch64-unknown-linux-musl", "x86_64-unknown-linux-musl"];
  for (const target of targets) {
    const bin = join(work, `bin-${target}`);
    mkdirSync(bin);
    writeFileSync(join(bin, "omp-pulse"), target);
  }
  // Git Bash strips the final CRLF in a substitution, but leaves the CR
  // on each earlier line. A single target would miss it.
  writeFileSync(join(work, "jq"), `#!/bin/sh\nprintf '%s\\r\\n' ${targets.join(" ")}\n`, { mode: 0o755 });
  const out = join(work, "dist");
  const { status, stderr } = spawnSync("bash", ["scripts/release/package.sh", work, out], {
    cwd: root, encoding: "utf8", env: { PATH: `${work}:${process.env.PATH}`, HOME: work },
  });
  assert.equal(status, 0, stderr);
  assert.deepEqual(readdirSync(out).sort(), targets.map((target) => `omp-pulse-${version}-${target}.tar.gz`));
});
