import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const INSTALL_SH = fileURLToPath(new URL("../../install.sh", import.meta.url));
const SET_REPO_SH = fileURLToPath(new URL("./set-repo.sh", import.meta.url));

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

function close(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

function targetForHost() {
  const os = process.platform === "linux" ? "linux" : process.platform === "darwin" ? "darwin" : null;
  const arch = process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : null;
  if (!os || !arch) return null;
  return os === "linux" ? `${arch}-unknown-linux-musl` : `${arch}-apple-darwin`;
}

test("install.sh verifies SHA256SUMS, installs executable, and rejects tampered archives", async (t) => {
  const target = targetForHost();
  if (!target) return t.skip(`host ${process.platform}/${process.arch} is outside install.sh targets`);

  const work = mkdtempSync(join(tmpdir(), "pulse-install-test-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const binSrc = join(work, "src");
  mkdirSync(binSrc);
  writeFileSync(join(binSrc, "omp-pulse"), "#!/bin/sh\necho 'omp-pulse 0.1.0'\n", { mode: 0o755 });

  const assetName = `omp-pulse-0.1.0-${target}.tar.gz`;
  const archivePath = join(work, assetName);
  execFileSync("tar", ["-czf", archivePath, "-C", binSrc, "omp-pulse"]);
  const archiveBytes = readFileSync(archivePath);
  const sha = createHash("sha256").update(archiveBytes).digest("hex");

  let tamper = false;
  const server = createServer((req, res) => {
    res.setHeader("connection", "close");
    if (req.url === "/SHA256SUMS") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`${sha}  ${assetName}\n`);
      return;
    }
    if (req.url === `/${assetName}`) {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      if (tamper) {
        const bad = Buffer.from(archiveBytes);
        bad[bad.length - 1] ^= 0xff;
        res.end(bad);
      } else {
        res.end(archiveBytes);
      }
      return;
    }
    res.writeHead(404).end("not found");
  });

  const port = await listen(server);
  t.after(() => close(server));

  const dest = join(work, "O'Brien $HOME `true`", "bin");
  const ok = await execFileAsync("sh", [INSTALL_SH], {
    env: {
      ...process.env,
      OMP_PULSE_VERSION: "0.1.0",
      OMP_PULSE_BASE_URL: `http://127.0.0.1:${port}`,
      OMP_PULSE_INSTALL_DIR: dest,
      PATH: "/usr/bin:/bin",
    },
  });
  const installed = join(dest, "omp-pulse");
  assert.equal(statSync(installed).mode & 0o111, 0o111);
  assert.match(ok.stdout, /note: .* is not on your PATH/);
  assert.match(execFileSync(installed, [], { encoding: "utf8" }), /omp-pulse 0\.1\.0/);

  const command = ok.stdout.split("\n").find((line) => line.trimStart().startsWith("export PATH="));
  assert.ok(command, "installer needs a PATH command for this shell, not just the next login");
  assert.equal(execFileSync("sh", ["-ec", `${command}\ncommand -v omp-pulse`], {
    encoding: "utf8", env: { PATH: "/usr/bin:/bin" },
  }).trim(), installed);

  tamper = true;
  const destBad = join(work, "bin-bad");
  await assert.rejects(
    execFileAsync("sh", [INSTALL_SH], {
      env: {
        ...process.env,
        OMP_PULSE_VERSION: "0.1.0",
        OMP_PULSE_BASE_URL: `http://127.0.0.1:${port}`,
        OMP_PULSE_INSTALL_DIR: destBad,
      },
    }),
    (err) => /SHA256 mismatch/.test(String(err.stderr)),
  );
});

test("set-repo.sh rewrites repository slugs idempotently without double-appending suffixes", (t) => {
  const work = mkdtempSync(join(tmpdir(), "pulse-set-repo-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  mkdirSync(join(work, "scripts/release"), { recursive: true });
  writeFileSync(join(work, "scripts/release/set-repo.sh"), readFileSync(SET_REPO_SH, "utf8"), { mode: 0o755 });
  writeFileSync(
    join(work, "Cargo.toml"),
    `[package]\nname = "omp-pulse"\nversion = "0.1.0"\nrepository = "https://github.com/acme/omp-pulse"\n`,
  );
  writeFileSync(
    join(work, "README.md"),
    `Install from https://raw.githubusercontent.com/acme/omp-pulse/main/install.sh or https://github.com/acme/omp-pulse/releases\n`,
  );

  const run1 = spawnSync("bash", [join(work, "scripts/release/set-repo.sh"), "beta", "omp-pulse-oss"], {
    cwd: work,
    encoding: "utf8",
  });
  assert.equal(run1.status, 0, run1.stdout + run1.stderr);
  assert.match(readFileSync(join(work, "Cargo.toml"), "utf8"), /github\.com\/beta\/omp-pulse-oss"/);
  assert.match(readFileSync(join(work, "README.md"), "utf8"), /beta\/omp-pulse-oss\/main\/install\.sh/);

  const run2 = spawnSync("bash", [join(work, "scripts/release/set-repo.sh"), "beta", "omp-pulse-oss"], {
    cwd: work,
    encoding: "utf8",
  });
  assert.equal(run2.status, 0, run2.stdout + run2.stderr);
  assert.match(run2.stdout, /nothing to change/);
});

test("a fork's README, Cargo.toml and website name the same site after set-repo.sh", (t) => {
  const work = mkdtempSync(join(tmpdir(), "pulse-set-repo-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  mkdirSync(join(work, "scripts/release"), { recursive: true });
  writeFileSync(join(work, "scripts/release/set-repo.sh"), readFileSync(SET_REPO_SH, "utf8"), { mode: 0o755 });
  // The repository's own files, so a new way of writing the address is caught here.
  for (const file of ["Cargo.toml", "README.md"]) {
    writeFileSync(join(work, file), readFileSync(fileURLToPath(new URL(`../../${file}`, import.meta.url)), "utf8"));
  }
  const retarget = (owner, name) => {
    const run = spawnSync("bash", [join(work, "scripts/release/set-repo.sh"), owner, name], { cwd: work, encoding: "utf8" });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return run.stdout;
  };

  retarget("BetaCo", "pulse-fork");
  const cargo = readFileSync(join(work, "Cargo.toml"), "utf8");
  const readme = readFileSync(join(work, "README.md"), "utf8");
  // The rules website/build.mjs applies to `repository`.
  const [owner, name] = cargo.match(/^repository = "https:\/\/github\.com\/([^"]+)"/m)[1].split("/");
  const site = `https://${owner.toLowerCase()}.github.io/${name}/`;
  assert.equal(site, "https://betaco.github.io/pulse-fork/");
  assert.equal(cargo.match(/^homepage = "([^"]+)"/m)[1], site);
  assert.equal(cargo.match(/^documentation = "([^"]+)"/m)[1], `${site}docs/`);
  const addresses = readme.match(/https:\/\/[^/"]+\.github\.io\/[^"]*/g);
  assert.ok(addresses.length > 0);
  for (const address of addresses) assert.ok(address.startsWith(site), address);
  assert.equal(readme.match(/brew install (\S+)/)[1], `${owner.toLowerCase()}/tap/${name}`);

  assert.match(retarget("BetaCo", "pulse-fork"), /nothing to change/);
});

for (const guide of ["README.md", "docs/user/getting-started.md"]) {
  const text = readFileSync(new URL(`../../${guide}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");
  test(`${guide}: PowerShell adds the per-user install directory before setup`, () => {
    const afterInstall = text.split("/main/install.ps1 | iex")[1].split("```")[0];
    assert.match(afterInstall, /\$env:Path\s*=\s*"\$env:LOCALAPPDATA\\Programs\\omp-pulse;\$env:Path"/i);
  });
}

// Only change the two origins. Give the default (unpinned) installers a real
// HTTP 403 for the API, as on shared runners, but working release assets.
for (const shell of ["sh", "pwsh", "powershell"]) {
  test(`${shell}: latest works without API access and the archive stays pinned to the manifest`, async (t) => {
    const windows = shell !== "sh";
    if (windows && spawnSync(shell, ["-NoProfile", "-Command", "exit"]).error?.code === "ENOENT") {
      return t.skip(`${shell} is not installed`);
    }
    if (!windows && !targetForHost()) return t.skip("no install.sh target");
    const dir = mkdtempSync(join(tmpdir(), "pulse-latest-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const exe = windows ? "omp-pulse.exe" : "omp-pulse";
    const suffix = windows ? "x86_64-pc-windows-msvc.zip" : `${targetForHost()}.tar.gz`;
    const asset = `omp-pulse-0.1.0-${suffix}`;
    if (windows) {
      // Keep fixture creation independent of PowerShell module lookup,
      // which is what the inherited-path regression exercises.
      mkdirSync(join(dir, "payload"));
      writeFileSync(join(dir, "payload", exe), "fixture");
      execFileSync(shell, ["-NoProfile", "-Command", `
        $ErrorActionPreference = "Stop"
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [IO.Compression.ZipFile]::CreateFromDirectory("$PWD/payload", "$PWD/fixture.zip")
      `], { cwd: dir });
    } else {
      writeFileSync(join(dir, exe), "fixture");
      execFileSync("tar", ["-czf", "fixture.tar.gz", exe], { cwd: dir });
    }
    const bytes = readFileSync(join(dir, windows ? "fixture.zip" : "fixture.tar.gz"));
    const hash = createHash("sha256").update(bytes).digest("hex");
    const line = `${hash} *${asset}\r\n`;
    let manifest = `${hash}  omp-pulse.apk\r\n${line}`;
    const requests = [];
    const server = createServer((req, res) => {
      requests.push(req.url);
      if (req.url.startsWith("/api/")) return res.writeHead(403).end("API rate limit exceeded");
      if (req.url === "/latest/download/SHA256SUMS" || req.url === "/mirror/SHA256SUMS") return res.end(manifest);
      if (req.url === `/download/v0.1.0/${asset}` || req.url === `/mirror/${asset}`) return res.end(bytes);
      res.writeHead(404).end();
    });
    const origin = `http://127.0.0.1:${await listen(server)}`;
    t.after(() => close(server));
    const script = windows ? "install.ps1" : "install.sh";
    const source = readFileSync(new URL(`../../${script}`, import.meta.url), "utf8")
      .replaceAll("https://api.github.com/", `${origin}/api/`)
      .replace(/https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/releases/g, origin);
    writeFileSync(join(dir, script), source);
    const args = windows ? ["-NoProfile", "-NonInteractive", "-File", script] : [script];
    const dest = join(dir, "bin");
    const run = (env = {}, argv = args) => execFileAsync(shell, argv, {
      cwd: dir,
      env: {
        ...process.env, OMP_PULSE_VERSION: "", OMP_PULSE_BASE_URL: "", OMP_PULSE_INSTALL_DIR: dest,
        TEMP: dir, LOCALAPPDATA: dir, PROCESSOR_ARCHITECTURE: "AMD64", ...env,
      },
    });
    await run();
    assert.deepEqual(requests, ["/latest/download/SHA256SUMS", `/download/v0.1.0/${asset}`]);
    assert.equal(readFileSync(windows ? join(dir, "Programs", "omp-pulse", exe) : join(dest, exe), "utf8"), "fixture");
    for (manifest of [line + line, line.replace("0.1.0", "../other"), line.replace(hash, "invalid")]) {
      requests.length = 0;
      await assert.rejects(run());
      assert.deepEqual(requests, ["/latest/download/SHA256SUMS"]);
    }
    manifest = line;
    requests.length = 0;
    await run({ OMP_PULSE_BASE_URL: `${origin}/mirror` });
    assert.deepEqual(requests, ["/mirror/SHA256SUMS", `/mirror/${asset}`]);
    const pin = { OMP_PULSE_BASE_URL: `${origin}/mirror`, OMP_PULSE_VERSION: "0.1.0" };
    await assert.rejects(run({ ...pin, OMP_PULSE_VERSION: "0.1.1" }));
    // pwsh -> Node -> Windows PowerShell 5.1 inherits PowerShell 7's
    // module search path. Both shells worked when started on their own.
    if (shell === "powershell" && process.platform === "win32") {
      await t.test("install with the module path inherited from pwsh", async (t) => {
        const parent = spawnSync("pwsh", ["-NoProfile", "-Command", "$env:PSModulePath"], { encoding: "utf8" });
        if (parent.error?.code === "ENOENT") return t.skip("pwsh is not installed");
        assert.equal(parent.status, 0, parent.stderr);
        const key = Object.keys(process.env).find((k) => k.toLowerCase() === "psmodulepath") ?? "PSModulePath";
        const appData = join(dir, "child");
        await run({ ...pin, [key]: parent.stdout.trim(), LOCALAPPDATA: appData });
        assert.equal(readFileSync(join(appData, "Programs", "omp-pulse", exe), "utf8"), "fixture");
      });
    }
    manifest = line.replace(hash, "0".repeat(64));
    await assert.rejects(run(pin), (error) => /SHA256 mismatch/.test(error.stderr));
    if (!windows) return;

    // -File has its own scope. The README pipes text to iex in the same
    // window the person will go on using, even if the download was bad.
    const paste = String.raw`
$ErrorActionPreference = 'Continue'
$Tmp = $Base = $Zip = 'caller'
$priorProtocol = [Net.ServicePointManager]::SecurityProtocol
$refused = $false
try { Get-Content -Raw -LiteralPath ./install.ps1 | iex }
catch {
    if ($_.Exception.Message -notlike 'SHA256 mismatch:*') { throw }
    $refused = $true
}
if ($refused -ne ($env:BAD_ARCHIVE -eq 'yes')) { throw 'wrong checksum outcome' }
if ($ErrorActionPreference -ne 'Continue') { throw "installer left ErrorActionPreference at $ErrorActionPreference" }
if ($Tmp -ne 'caller' -or $Base -ne 'caller' -or $Zip -ne 'caller') { throw 'installer overwrote caller variables' }
if ([Net.ServicePointManager]::SecurityProtocol -ne $priorProtocol) { throw 'installer changed TLS for subsequent requests' }
`;
    for (const bad of [false, true]) {
      await t.test(`iex preserves the calling shell after ${bad ? "checksum failure" : "success"}`, async () => {
        manifest = bad ? line.replace(hash, "0".repeat(64)) : line;
        const home = join(dir, bad ? "refused" : "installed");
        await run({ ...pin, LOCALAPPDATA: home, BAD_ARCHIVE: bad ? "yes" : "no" },
          ["-NoProfile", "-NonInteractive", "-Command", paste]);
        const file = join(home, "Programs", "omp-pulse", exe);
        if (bad) assert.throws(() => statSync(file), { code: "ENOENT" });
        else assert.equal(readFileSync(file, "utf8"), "fixture");
      });
    }
  });
}

// A pipe reports sh's status, not curl's. On HTTP 503 an empty sh exits 0,
// and on a cut connection sh can already have run part of the download.
for (const [guide, url] of [
  ["README.md", "omp.sh/install"],
  ["README.md", "/main/install.sh"],
  ["docs/user/getting-started.md", "/main/install.sh"],
]) {
  const text = readFileSync(new URL(`../../${guide}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const block = [...text.matchAll(/```sh\n([\s\S]*?)```/g)].find(([, body]) => body.includes(url))[1];
  // A terminal can be running fish, where a leading (...) is a command
  // substitution. The landing page copies the Pulse block on a single line.
  for (const shell of ["sh", "bash", "zsh", "fish"]) {
    test(`${guide}: paste ${url} in ${shell} and use it in the same terminal`, (t) => {
      if (process.platform === "win32") return t.skip("Unix terminal");
      const home = mkdtempSync(join(tmpdir(), "pulse O'Brien "));
      t.after(() => rmSync(home, { recursive: true, force: true }));
      const name = url === "omp.sh/install" ? "omp" : "omp-pulse";
      const bin = join(home, ".local", "bin");
      mkdirSync(bin, { recursive: true });
      // Stub curl on PATH so a child sh sees the same fixture as the parent.
      writeFileSync(join(home, "curl"), `#!/bin/sh\necho 'echo installed; touch "$HOME/.local/bin/${name}"; chmod +x "$HOME/.local/bin/${name}"'\n`, { mode: 0o755 });
      const env = { HOME: home, PATH: `${home}:${process.env.PATH}` };
      const forms = [block];
      if (guide === "README.md" && name === "omp-pulse") forms.push(block.trim().replace(/\n\s*/g, " "));
      for (const paste of forms) {
        const result = spawnSync(shell, ["-c", `${paste}\ncommand -v ${name}`], { env, encoding: "utf8" });
        if (result.error?.code === "ENOENT") return t.skip(`${shell} is not installed`);
        assert.equal(result.stdout.trim(), `installed\n${join(bin, name)}`, result.stderr);
        assert.ok(statSync(join(bin, name)).mode & 0o111);
      }
    });
  }

  test(`${guide}: failed downloads of ${url} do not run a partial script or report success`, async (t) => {
    if (process.platform === "win32") return t.skip("POSIX sh");
    const home = mkdtempSync(join(tmpdir(), "pulse-http-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    let requests = 0;
    const server = createServer((req, res) => {
      if (req.url === "/missing") return res.writeHead(404).end();
      if (req.url === "/cut") return res.writeHead(200, { "content-length": 200, connection: "close" }).end("echo PARTIAL\n");
      if (req.url === "/refuse") return res.end("exit 9\n");
      if (++requests === 1) return res.writeHead(503, { "retry-after": 0 }).end();
      res.end("echo 'complete $script'\n");
    });
    const origin = `http://127.0.0.1:${await listen(server)}`;
    t.after(() => close(server));
    const run = (path) => {
      const local = block.replace(/https:\/\/[\w./-]+/, origin + path);
      assert.ok(!local.includes("https://") && local.includes(origin), "loopback only");
      return execFileAsync("sh", ["-c", local], { cwd: home, env: { HOME: home, PATH: "/usr/bin:/bin" } });
    };
    await assert.rejects(run("/missing"), (e) => e.code === 22, "HTTP error reported success");
    await assert.rejects(run("/cut"), (e) => e.code === 18 && !e.stdout, "ran an incomplete script");
    await assert.rejects(run("/refuse"), (e) => e.code === 9, "PATH hid an installer error");
    assert.equal((await run("/retry")).stdout, "complete $script\n");
    assert.equal(requests, 2);
  });
}
