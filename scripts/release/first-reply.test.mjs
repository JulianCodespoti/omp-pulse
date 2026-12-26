import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// A successful Pulse install says nothing about the separate agent, or
// whether it has a working model. Keep the entire first turn in the README.
const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
const desktop = readme.split("### On your computer")[1].split("### On your phone")[0];
// Alpine's loader can't start the Ubuntu build, even with the C++
// libraries installed for omp. Its own package installs the server on PATH.
test("Alpine has a native CPU server and runs it from the model folder", () => {
  const before = desktop.split("<summary>No provider account?")[1].split("./llama-server -m")[0];
  assert.match(before, /apk add [^`\n]*llama-server llama\.cpp-cpu/, "no musl server for the local model");
  assert.match(before, /`model\.gguf`[^.]*folder[\s\S]*`llama-server`[^\n]*`\.\//);
});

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
