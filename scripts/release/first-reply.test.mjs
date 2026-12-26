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

// None of the minimal Linux images has curl. Installing curl alone on
// Alpine still leaves omp without the openssl command to verify its download.
for (const [installer, packages] of [
  ["apt-get install", ["ca-certificates", "curl", "openssl"]],
  ["apk add", ["ca-certificates", "curl", "openssl", "libstdc++", "libgcc"]],
]) {
  test(`the first Linux download includes prerequisites for ${installer}`, () => {
    const before = desktop.split("curl -fsSL https://omp.sh/install")[0];
    const line = before.split("\n").find((s) => s.includes(installer));
    assert.ok(line, `missing ${installer} before the first curl`);
    const args = line.split(installer)[1].split("`")[0].trim().split(/\s+/);
    for (const pkg of packages) assert.ok(args.includes(pkg), `${installer} is missing ${pkg}`);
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
