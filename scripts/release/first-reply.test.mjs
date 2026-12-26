import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// A successful Pulse install says nothing about the separate agent, or
// whether it has a working model. Keep the entire first turn in the README.
const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
const desktop = readme.split("### On your computer")[1].split("### On your phone")[0];
const blocks = [...desktop.matchAll(/```(sh|powershell)\n([\s\S]*?)```/g)];
for (const [shell, installer] of [
  ["sh", "curl -fsSL https://omp.sh/install | sh"],
  ["powershell", "irm https://omp.sh/install.ps1 | iex"],
]) {
  test(`a fresh ${shell} has an omp install before the Pulse installer`, () => {
    const commands = blocks.filter(([, lang]) => lang === shell).map(([, , text]) => text).join("\n");
    const install = commands.indexOf(installer);
    assert.ok(install >= 0 && install < commands.indexOf("/main/install."), `missing prerequisite: ${installer}`);
  });
}

test("check the model independently before starting Pulse", () => {
  const before = desktop.split("omp-pulse setup")[0];
  assert.match(before, /omp setup[\s\S]*provider[\s\S]*default model/i);
  assert.match(before, /omp --no-session .*?-p "[^"]+"/);
});

test("the instructions continue after pairing to a recognisable reply in a chosen folder", () => {
  const after = desktop.split("omp-pulse setup")[1];
  assert.match(after, /Other folder[\s\S]*Use this folder/i);
  const probe = /`Reply with exactly: (\w+)`/i.exec(after);
  assert.ok(probe, "no first message");
  assert.ok(after.slice(probe.index + probe[0].length).includes(`\`${probe[1]}\``), "no expected response");
  assert.match(after, /omp-pulse doctor/);
});

// llama.cpp's b13718 release includes only Apple silicon on macOS. A link
// to its releases page looked right but left Intel Mac users with no server.
test("the no-account route links a CPU server for each desktop architecture", () => {
  const local = desktop.split("<summary>No provider account?")[1].split("</details>")[0];
  const downloads = [...local.matchAll(/https:\/\/github\.com\/ggml-org\/llama\.cpp\/releases\/download\/(b\d+)\/llama-\1-bin-([\w.-]+)\)/g)];
  for (const asset of ["macos-x64.tar.gz", "macos-arm64.tar.gz", "ubuntu-x64.tar.gz", "ubuntu-arm64.tar.gz", "win-cpu-x64.zip"]) {
    const match = downloads.find(([, , suffix]) => suffix === asset);
    assert.ok(match, `no CPU download for ${asset}`);
    if (asset === "macos-x64.tar.gz") assert.notEqual(match[1], "b13718", "no Intel Mac build in b13718");
  }
});
