import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const cargo = readFileSync(join(root, "Cargo.toml"), "utf8");
const repository = cargo.match(/^repository = "([^"]+)"/m)[1];
const version = cargo.match(/^version = "([^"]+)"/m)[1];
const formula = repository.split("/").at(-1);
const targets = JSON.parse(readFileSync(new URL("./targets.json", import.meta.url), "utf8"));

// No GitHub account, network, build or real upload. The release script should
// use the bytes already downloaded to write SHA256SUMS, not a second lookup.
function release(t, v, mode) {
  const work = mkdtempSync(join(tmpdir(), "pulse-brew-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const dir = join(work, "dist");
  const assets = join(work, "assets");
  mkdirSync(dir);
  mkdirSync(assets);
  for (const { target } of targets) {
    const ext = target.includes("windows") ? "zip" : "tar.gz";
    writeFileSync(join(assets, `omp-pulse-${v}-${target}.${ext}`), target);
  }
  writeFileSync(join(assets, `omp-pulse-${v}-android-arm64.apk`), "apk");
  writeFileSync(join(work, "gh"), `#!/bin/sh
set -eu
case "$2" in
  view|upload) ;;
  download) cp "$HOME"/assets/* "$5/" ;;
  edit) touch "$HOME/published" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const out = execFileSync("bash", ["scripts/release/publish-assets.sh", `v${v}`, dir, mode], {
    cwd: root, encoding: "utf8", env: { PATH: `${work}:${process.env.PATH}`, HOME: work, GH_HOST: "localhost" },
  });
  assert.equal(existsSync(join(work, "published")), mode === "--publish");
  return { out, path: join(dir, "homebrew", "Formula", `${formula}.rb`) };
}

test("stable publication prepares every tap URL and checksum from that release", (t) => {
  const { path, out } = release(t, version, "--publish");
  assert.ok(existsSync(path), "release published without a Homebrew update");
  assert.ok(out.includes(path), "missing hand-off to the tap maintainer");
  const file = readFileSync(path, "utf8");
  assert.ok(file.includes(`version "${version}"`));
  for (const { target } of targets.filter(({ target }) => !target.includes("windows"))) {
    const hash = createHash("sha256").update(target).digest("hex");
    assert.ok(file.includes(`url "${repository}/releases/download/v${version}/omp-pulse-${version}-${target}.tar.gz"\n      sha256 "${hash}"`), target);
  }
  assert.doesNotMatch(file, /windows|android-arm64|service install/);
});

test("drafts and prereleases leave the stable formula alone", (t) => {
  assert.equal(existsSync(release(t, version, "").path), false);
  assert.equal(existsSync(release(t, `${version}-rc.1`, "--publish").path), false);
});

test("the README points to the direct installer when the tap is behind", () => {
  const text = readFileSync(join(root, "README.md"), "utf8");
  assert.match(text.split("brew install ")[0].slice(-280), /Homebrew[^\n]+(?:older|behind|lag)[^\n]+curl/i);
});
