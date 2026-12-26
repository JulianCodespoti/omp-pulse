import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Windows checks out CRLF, including between the installer and its PATH line.
function guideText(file) {
  return readFileSync(new URL(`../../${file}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");
}

// The scripts on main download the *published* binary. Through 0.4.1 setup
// prints a link with no listener behind it. A URL on 127.0.0.1 can never be
// scanned from the phone, even after that listener starts.
for (const [file, start, end] of [
  ["README.md", "### On your computer", "### On your phone"],
  ["docs/user/getting-started.md", "## 3. Set it up", "## 5. Start a conversation"],
]) {
  const text = guideText(file).split(start)[1].split(end)[0];
  const commands = [...text.matchAll(/```(?:sh|powershell)\n([\s\S]*?)```/g)]
    .flatMap(([, block]) => block.trim().split("\n").map((line) => line.trim()));
  test(`${file}: a local browser can connect when setup only writes configuration`, () => {
    const setup = commands.indexOf("omp-pulse setup");
    assert.ok(setup >= 0);
    assert.ok(commands.indexOf("omp-pulse serve") > setup, "no command starts the published daemon after setup");
    assert.match(text, /127\.0\.0\.1/);
    assert.match(text, /\*\*Connect\*\*/);
  });
  test(`${file}: expose only the loopback listener over Tailscale, then issue a fresh link`, () => {
    const https = commands.indexOf("tailscale serve --bg --set-path / http://127.0.0.1:7681");
    assert.ok(https > commands.indexOf("omp-pulse serve"), "no HTTPS route to the running daemon");
    assert.ok(commands.indexOf("omp-pulse pair", https + 1) > https, "the original code still points at loopback");
    assert.match(text, /five minutes/);
  });
}

// The README's PowerShell pipeline saves no install.ps1. With 0.4.1 it
// leaves a foreground daemon, not a scheduled task that uninstall can stop.
const windows = guideText("docs/user/windows.md");
const update = windows.split("### Updating")[1].split("## 6.")[0];

test("a Windows update works outside a checkout after installing from the README", () => {
  assert.doesNotMatch(update, /-File\s+install\.ps1/i, "the README does not save install.ps1");
  const readme = guideText("README.md");
  const block = readme.match(/irm https:\/\/[^\n]+\/main\/install\.ps1 \| iex\n\s+\$env:Path = .+/)[0];
  assert.ok(windows.split("## 2. First run")[0].includes(block.replace(/\n +/, "\n")));
  assert.match(update, /\(#1-install\)/);
});

test("a Windows update stops the foreground daemon before replacing its executable", () => {
  assert.match(update, /serve`[\s\S]*Ctrl\+C[\s\S]*\(#1-install\)/i, "service uninstall cannot stop omp-pulse serve");
  assert.match(update, /service uninstall[\s\S]*\(#1-install\)[\s\S]*service install/);
  const guide = guideText("docs/user/getting-started.md");
  assert.match(guide, /windows\.md#updating\)[\s\S]*?run the installer again/i, "Windows must stop Pulse before installing");
});

// A paired 0.4.1 browser served its cached app even after a restart and a
// reload. A blank chat need not show a banner. Settings can still update it.
for (const file of ["README.md", "docs/user/getting-started.md"]) {
  test(`${file}: finish the update in a paired browser without waiting for a banner`, () => {
    const steps = guideText(file).split("### Updating Pulse")[1]?.split("\n##")[0] ?? "";
    assert.match(steps, /\*\*Settings\*\*[\s\S]*?\*\*Version\*\*[\s\S]*?\*\*Update\*\*/, "no route to Update from the chat menu");
    assert.match(steps, /\*\*Up to date\*\*/, "no way to tell if the app caught up");
  });
}

test("the Windows update continues in the same paired browser", () => {
  assert.match(update, /\(getting-started\.md#updating-pulse\)/, "stops at the computer version");
});
