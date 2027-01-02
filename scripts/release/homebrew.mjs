// The tap is a separate repository. Derive its four pins from the release
// manifest before publication so the maintainer never has to transcribe them.
// Usage: node scripts/release/homebrew.mjs <SHA256SUMS> <output directory>
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , manifest, out] = process.argv;
const cargo = readFileSync(new URL("../../Cargo.toml", import.meta.url), "utf8");
const repository = cargo.match(/^repository = "([^"]+)"/m)[1];
const homepage = cargo.match(/^homepage = "([^"]+)"/m)[1];
const version = cargo.match(/^version = "([^"]+)"/m)[1];
const name = repository.split("/").at(-1);
const className = name.replace(/(?:^|-)([a-zA-Z0-9])/g, (_, c) => c.toUpperCase());
const sums = readFileSync(manifest, "utf8").trim().split(/\r?\n/).map((line) => line.split(/\s+/));

function archive(target) {
  const asset = `omp-pulse-${version}-${target}.tar.gz`;
  const matches = sums.filter(([, file]) => file === asset);
  if (matches.length !== 1 || !/^[a-f0-9]{64}$/.test(matches[0][0])) {
    throw new Error(`Expected exactly one checksum for ${asset}`);
  }
  return `url "${repository}/releases/download/v${version}/${asset}"
      sha256 "${matches[0][0]}"`;
}

const formula = `class ${className} < Formula
  desc "Mobile companion and Android runner for the Oh My Pi (omp) AI coding agent"
  homepage "${homepage}"
  version "${version}"
  license "MIT"

  on_macos do
    on_arm do
      ${archive("aarch64-apple-darwin")}
    end
    on_intel do
      ${archive("x86_64-apple-darwin")}
    end
  end

  on_linux do
    on_arm do
      ${archive("aarch64-unknown-linux-musl")}
    end
    on_intel do
      ${archive("x86_64-unknown-linux-musl")}
    end
  end

  def install
    bin.install "omp-pulse"
  end

  def caveats
    <<~EOS
      Once omp can answer a prompt, run:
        omp-pulse setup
      If Pulse isn't running yet, leave this command open:
        omp-pulse serve
      Open the private link from setup in a browser on this computer.

      After an update, a running Pulse is still the old version. To switch it over:
        ${homepage}docs/getting-started.html#updating-pulse
    EOS
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/omp-pulse --version")
  end
end
`;
const path = join(out, "Formula", `${name}.rb`);
mkdirSync(join(out, "Formula"), { recursive: true });
writeFileSync(path, formula);
console.log(path);
