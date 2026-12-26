import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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

// Follow the two filenames that release.sh actually uploads.
const producer = readFileSync(new URL("./release.sh", import.meta.url), "utf8");
const sources = [...producer.matchAll(/^t?src="([^"]+)"$/gm)].map(([, name]) => name);
assert.equal(sources.length, 2);

// No GitHub account, network, build or real upload. The release script should
// use the bytes already downloaded to write SHA256SUMS, not a second lookup.
function release(t, v, mode, { omit, alias = "apk", refuse, binary } = {}) {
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
  writeFileSync(join(assets, "omp-pulse.apk"), alias);
  for (const name of sources) writeFileSync(join(assets, name), name);
  if (omit) rmSync(join(assets, omit));
  writeFileSync(join(work, "gh"), `#!/bin/sh
set -eu
case "$2" in
  view|upload) ;;
  download) cp "$HOME"/assets/* "$5/" ;;
  edit) touch "$HOME/published" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const env = { PATH: `${work}:${process.env.PATH}`, HOME: work, GH_HOST: "localhost" };
  if (binary) {
    // Git for Windows defaults to the binary marker even without -b.
    env.BASH_ENV = join(work, "binary.sh");
    writeFileSync(env.BASH_ENV, 'sha256sum() { command sha256sum -b "$@"; }\n');
  }
  const { status, stdout: out, stderr } = spawnSync("bash", ["scripts/release/publish-assets.sh", `v${v}`, dir, mode], {
    cwd: root, encoding: "utf8", env,
  });
  const published = existsSync(join(work, "published"));
  if (refuse) {
    assert.equal(published, false, `made the draft public with missing or stale ${refuse}`);
    assert.equal(status, 1, stderr);
    assert.match(stderr, /refusing to publish/);
    assert.ok(stderr.includes(refuse), stderr);
    return;
  }
  assert.equal(status, 0, stderr);
  assert.equal(published, mode === "--publish");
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

// The README downloads the alias, not the versioned APK. A partial upload
// can leave one missing or from a different build, even with a valid manifest.
for (const name of ["omp-pulse.apk", ...sources, `omp-pulse-${version}-android-arm64.apk`, `omp-pulse-${version}-x86_64-pc-windows-msvc.zip`]) {
  test(`a release missing ${name} stays a draft`, (t) => {
    release(t, version, "--publish", { omit: name, refuse: name });
  });
}

test("the APK linked by the README must match the versioned download", (t) => {
  release(t, version, "--publish", { alias: "old apk", refuse: "omp-pulse.apk" });
});

test("an upload can still leave the other half of a draft for later", (t) => {
  release(t, version, "", { omit: "omp-pulse.apk" });
});

test("a binary-mode checksum still names the README download without a leading star", (t) => {
  const { out } = release(t, version, "", { binary: true });
  const hash = createHash("sha256").update("apk").digest("hex");
  assert.ok(out.split(/\r?\n/).includes(`  ${hash}  omp-pulse.apk`), out);
});
