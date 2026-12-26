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

function installerCommands(text, shell) {
  const blocks = [...text.replaceAll("\r\n", "\n").matchAll(/```(sh|powershell)\n([\s\S]*?)```/g)];
  return blocks.filter(([, lang]) => lang === shell).map(([, , body]) => body).join("\n");
}

// Git for Windows checks out CRLF by default. The same commands must be
// visible there as on GitHub, where the copy button uses LF.
test("a Windows checkout keeps both sets of installer commands", () => {
  const lf = desktop.replaceAll("\r\n", "\n");
  for (const shell of ["sh", "powershell"]) {
    assert.equal(installerCommands(lf.replaceAll("\n", "\r\n"), shell), installerCommands(lf, shell));
  }
});

// The full Ubuntu runner has OpenMP already. A stock install can run
// omp and Pulse yet fail before llama-server even opens the model.
test("the local Linux model instructions include the CPU runtime before startup", () => {
  const guide = desktop.split("<summary>No provider account?")[1].split("./llama-server -m")[0];
  assert.match(guide, /apt-get install [^`\n]*\blibgomp1\b/, "no libgomp.so.1 for llama-server");
});

for (const [shell, installer] of [
  ["sh", "curl -fsSL --retry 2 https://omp.sh/install"],
  ["powershell", "irm https://omp.sh/install.ps1 | iex"],
]) {
  test(`a fresh ${shell} has an omp install before the Pulse installer`, () => {
    const commands = installerCommands(desktop, shell);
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
    const before = desktop.split("https://omp.sh/install")[0];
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

// The small CPU model can answer in sentences. Its wording isn't a
// connectivity check, and /login can't start a local server.
test("local users can distinguish a different answer from no connection", () => {
  const probe = desktop.split('omp --no-session -p "Reply with exactly: ready"')[1].split("**Install Pulse.**")[0];
  assert.ok(!probe.includes("If you don't get `ready`"), "a different reply sends a working local model to /login");
  assert.match(probe, /llama-server[\s\S]*models\.yml[\s\S]*config\.yml/);
  const reply = desktop.split("`Reply with exactly: pineapple`")[1].split("**Pair a phone")[0];
  assert.match(reply, /different (?:answer|words|reply)|other words/i, "describe what a nonliteral reply means");
  assert.match(reply, /no (?:answer|reply)|nothing comes back/i);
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

// On both Macs the shell install ran, but spctl rejected the same file.
// A matching SHA256SUMS isn't a publisher signature on either platform.
test("the desktop quick start offers script review before execution", () => {
  const before = desktop.split("**Install Pulse.**")[1].split("```")[0];
  for (const script of ["install.sh", "install.ps1"]) {
    assert.ok(before.includes(`](${script})`), `no link to inspect ${script} before running it`);
    readFileSync(new URL(`../../${script}`, import.meta.url));
  }
  assert.match(before, /#desktop-security-warnings/);
  const start = readFileSync(new URL("../../docs/user/getting-started.md", import.meta.url), "utf8");
  assert.match(start.split("## 2. Install Pulse")[1].split("```")[0], /README\.md#desktop-security-warnings/);
});

test("desktop security warnings distinguish download integrity from publisher identity", () => {
  const help = readme.split("### Desktop security warnings")[1]?.split("\n##")[0] ?? "";
  for (const term of ["SHA256SUMS", "Developer ID", "Authenticode", "Gatekeeper", "SmartScreen"]) {
    assert.ok(help.includes(term), `no explanation of ${term}`);
  }
  assert.match(help, /\bstop\b/i);
});
