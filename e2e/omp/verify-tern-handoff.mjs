#!/usr/bin/env node
// "Open on laptop" with Tern as the laptop terminal: POST /api/desktop/open
// puts the conversation in a tab of a Tern session named "Pulse mobile", and
// POST /api/desktop/close exits a verified idle owner (src/terminal/handoff/tern.rs).
//
// Tern and Pulse use private state; even Tern's native windows are confined to
// a disposable Xvfb display. Herdr also uses a throwaway session name.
// No model turns are sent.
//
// What it proves:
//   - a phone conversation moves into a visible Tern tab and its writer exits;
//   - reopening it shows the exact same pane, without launching another omp;
//   - an attached Tern window wins over a running Herdr server for fresh chats;
//   - an attached or retained secondary Tern window's live chat can be shown;
//   - an idle desktop conversation closes and its pane goes away with omp.
//
// Requires Xvfb. Run: e2e/run.sh e2e/omp/verify-tern-handoff.mjs, or on its own
//   e2e/with-test-daemon.sh node e2e/omp/verify-tern-handoff.mjs
// The desktop environment and omp wrapper must be in place before Pulse
// starts, so the suite runs itself under a second isolated harness.

import { execFileSync, spawn } from "child_process";
import { once } from "events";
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "fs";
import { testModel } from "../lib/env.mjs";

const BASE = process.env.OMP_PULSE_TEST_BASE;
const TOKEN = process.env.OMP_PULSE_TEST_TOKEN;
const SESSIONS = process.env.OMP_PULSE_TEST_SESSIONS;
const STATE = process.env.OMP_PULSE_TEST_STATE_DIR;
const TMP = process.env.OMP_PULSE_TEST_TMP;
const TERN_CONFIG = process.env.TERN_CONFIG_DIR;
const TERN_SOCKET = process.env.TERN_DAEMON_SOCKET;
if (!BASE || !TOKEN || !SESSIONS || !STATE || !TMP || !TERN_CONFIG || !TERN_SOCKET) {
  console.error("run under e2e/with-test-daemon.sh (harness variables missing)");
  process.exit(2);
}
if (BASE.includes("7682")) {
  console.error("refusing to run against the live daemon on 7682");
  process.exit(2);
}
if (!TERN_CONFIG.startsWith(`${TMP}/`) || !TERN_SOCKET.startsWith(`${TMP}/`)) {
  console.error("refusing: Tern state must be inside this run's temporary directory");
  process.exit(2);
}
const WRAPPER = new URL("./tern-omp-wrapper.sh", import.meta.url).pathname;
if (process.argv[2] !== "--private-display") {
  // Short: herdr puts its sockets under here, and a socket's path may not pass 107 bytes.
  const desktop = `${TMP}/d`;
  for (const dir of ["cache", "config", "data", "logs", "runtime", "state"]) {
    mkdirSync(`${desktop}/${dir}`, { recursive: true, mode: 0o700 });
  }
  const x = spawn("Xvfb", ["-displayfd", "3", "-nolisten", "tcp", "-screen", "0", "1000x720x24"], {
    stdio: ["ignore", "ignore", "inherit", "pipe"],
  });
  const finished = once(x, "exit");
  try {
    const display = await Promise.race([
      once(x.stdio[3], "data").then(([bytes]) => bytes.toString().trim()),
      finished.then(([code]) => { throw new Error(`Xvfb exited before it was ready (${code})`); }),
    ]);
    if (!/^\d+$/.test(display)) throw new Error("Xvfb did not report its private display number");
    const env = {
      ...process.env,
      OMP_BIN: WRAPPER,
      OMP_PULSE_TEST_PORT: String(Number(new URL(BASE).port) + 1),
      OMP_PULSE_TEST_OMP_DATA_HOME: process.env.XDG_DATA_HOME || `${process.env.HOME}/.local/share`,
      DISPLAY: `:${display}`,
      XDG_CACHE_HOME: `${desktop}/cache`,
      XDG_CONFIG_HOME: `${desktop}/config`,
      XDG_DATA_HOME: `${desktop}/data`,
      XDG_RUNTIME_DIR: `${desktop}/runtime`,
      XDG_SESSION_TYPE: "x11",
      XDG_STATE_HOME: `${desktop}/state`,
      STENCIL_LOG_DIR: `${desktop}/logs`,
      STENCIL_GPU: "cpu",
      STENCIL_GPU_API: "vulkan",
    };
    delete env.WAYLAND_DISPLAY;
    delete env.WAYLAND_SOCKET;
    delete env.XAUTHORITY;
    delete env.DBUS_SESSION_BUS_ADDRESS;
    const nested = spawn(new URL("../with-test-daemon.sh", import.meta.url).pathname, [
      "node", new URL(import.meta.url).pathname, "--private-display",
    ], { stdio: "inherit", env });
    const [code] = await once(nested, "exit");
    process.exitCode = code ?? 1;
  } finally {
    x.kill();
    await finished;
  }
  process.exit(process.exitCode);
}
if (process.env.OMP_BIN !== WRAPPER || !process.env.OMP_PULSE_TEST_OMP_DATA_HOME
  || !/^:\d+$/.test(process.env.DISPLAY ?? "") || process.env.WAYLAND_DISPLAY
  || !process.env.XDG_RUNTIME_DIR?.endsWith("/d/runtime")) {
  throw new Error("refusing to run Tern without this suite's private desktop");
}
if (!process.env.HERDR_SESSION?.startsWith("omp-pulse-test-") || !process.env.HERDR_CONFIG_PATH?.startsWith(`${TMP}/`)) {
  console.error("refusing: Herdr state must be inside this run's temporary directory");
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(ok ? `ok    ${name}` : `FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms, step = 200) {
  const deadline = Date.now() + ms;
  for (; ;) {
    const v = await fn();
    if (v || Date.now() >= deadline) return v;
    await sleep(step);
  }
}

const tern = (...args) => JSON.parse(execFileSync("tern", args, { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] }));
const inspect = (key = "") => tern("inspect", "--json", "--window", key);
const windows = (view) => view.clients.filter((client) => client.kind === "window").map((client) => client.window);
const paneFor = (path, key = "") => (inspect(key).panes ?? []).find((pane) => pane.exited == null && pane.omp_session_file === path);
const shows = (view, pane) => view.sessions.some((s) => s.shown && s.tabs.some((t) => t.shown && t.blocks.some((b) => b.id === pane && b.focused)));
const pulseSessions = () => inspect().sessions.filter((s) => s.name === "Pulse mobile");

const post = async (path, body) => {
  const r = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  try {
    return { status: r.status, json: JSON.parse(text) };
  } catch {
    return { status: r.status, json: null };
  }
};
const row = async (path) => {
  const r = await fetch(`${BASE}/api/sessions`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  return ((await r.json()).sessions ?? []).find((s) => s.path === path);
};
function childPids(cwd) {
  const out = [];
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      if (readlinkSync(`/proc/${pid}/cwd`) !== cwd) continue;
      if (readFileSync(`/proc/${pid}/environ`, "latin1").split("\0").includes("OMP_PULSE_CHILD=1")) out.push(Number(pid));
    } catch {
      // exited mid-scan or not ours
    }
  }
  return out;
}

const dir = `${SESSIONS}/-tmp-verify-tern-handoff`;
mkdirSync(dir, { recursive: true });
function fixture(key, n) {
  const cwd = `${TMP}/tern-handoff-${key}`;
  mkdirSync(cwd, { recursive: true });
  const id = `019ff400-0000-7000-0000-0000000c000${n}`;
  const title = `Tern handoff fixture ${key.toUpperCase()}`;
  const path = `${dir}/2026-09-25T00-00-0${n}-000Z_${id}.jsonl`;
  const entries = [
    { type: "session", version: 3, id, timestamp: "2026-09-25T00:00:00.000Z", cwd, title },
    {
      type: "message", id: `${key}-u`, parentId: null, timestamp: "2026-09-25T00:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text: `hello from the phone (${key})` }], timestamp: 1790294401000 },
    },
    {
      type: "message", id: `${key}-a`, parentId: `${key}-u`, timestamp: "2026-09-25T00:00:02.000Z",
      message: {
        role: "assistant", content: [{ type: "text", text: "Hi. What should we work on?" }],
        api: "anthropic-messages", provider: "anthropic", model: "claude-opus-5-5",
        usage: { input: 10, output: 8, cacheRead: 0, cacheWrite: 0, totalTokens: 18, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop", timestamp: 1790294402000,
      },
    },
  ];
  writeFileSync(path, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return { cwd, title, path };
}
const A = fixture("a", 1);
const B = fixture("b", 2);
const C = fixture("c", 3);

const extension = `${TMP}/tern-handoff-control.ts`;
writeFileSync(extension, readFileSync(new URL("../../extensions/omp-pulse-control.ts", import.meta.url), "utf8").replace("__OMP_PULSE_STATE_DIR_JSON__", JSON.stringify(STATE)));
// Every module the extension imports: a list here missed the third one, and the
// extension then failed to load without a word.
for (const helper of readdirSync(new URL("../../extensions/", import.meta.url)).filter((name) => /^pulse-.*\.ts$/.test(name))) {
  writeFileSync(`${TMP}/${helper}`, readFileSync(new URL(`../../extensions/${helper}`, import.meta.url), "utf8"));
}
const ompBin = execFileSync("which", ["omp"], { encoding: "utf8" }).trim();
// Tern's desktop files are isolated; only omp needs its installed native addons.
const desktopData = process.env.XDG_DATA_HOME;
const ompData = process.env.OMP_PULSE_TEST_OMP_DATA_HOME;
process.env.XDG_DATA_HOME = ompData;
delete process.env.OMP_BIN;
const want = await testModel();
process.env.OMP_BIN = WRAPPER;
process.env.XDG_DATA_HOME = desktopData;
const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;
const ompLauncher = `${TMP}/tern-handoff-omp`;
writeFileSync(ompLauncher, `#!/bin/sh\nXDG_DATA_HOME=${quote(ompData)} exec ${quote(ompBin)} "$@"\n`, { mode: 0o700 });
// Read by e2e/omp/tern-omp-wrapper.sh, beside TERN_CONFIG_DIR.
writeFileSync(`${TMP}/tern-handoff-omp-bin`, ompLauncher);
writeFileSync(`${TMP}/tern-handoff-omp-flags`, `--model ${want.provider}/${want.id} --no-extensions -e ${extension}`);

// The private session daemon. It inherits TERN_CONFIG_DIR / TERN_DAEMON_SOCKET
// from the harness, and launches the tab's omp by the OMP_BIN wrapper.
const daemon = spawn("tern", ["daemon", "--socket", TERN_SOCKET], { stdio: "ignore", detached: true });
let secondary;
const stopDaemon = () => {
  try {
    process.kill(daemon.pid, "SIGTERM");
  } catch {
    // already gone
  }
};
const summary = (s) => JSON.stringify({ live: s?.live, ownerPid: s?.ownerPid, kind: s?.sessionState?.owner?.kind, connection: s?.sessionState?.connection, running: s?.running, status: s?.status, source: s?.activitySource });

try {
  const up = await waitFor(() => {
    try {
      return Array.isArray(inspect().sessions);
    } catch {
      return false;
    }
  }, 15_000);
  check("private Tern daemon is up", up);
  if (!up) throw new Error("no tern daemon");

  // Keep an unrelated pane in the primary layout when the headless daemon starts.
  const own = tern("new", "session", "mine", "--cwd", TMP, "--json", "--", "sleep", "600");
  check("a daemon alone has no attached Tern window", windows(inspect()).length === 0);

  await post("/api/prewarm", { sessionPath: A.path });
  check("phone child for A is running before the move", await waitFor(() => childPids(A.cwd).length > 0, 30_000));

  let r = await post("/api/desktop/open", { sessionPath: A.path });
  const first = r.json ?? {};
  check("A opens in a fresh tab on the laptop", first.ok === true && first.reused === false, JSON.stringify(r.json));
  check("omp reached its prompt in the tab", first.ready === true, JSON.stringify(r.json));
  check("A's desktop bridge has connected", first.bridged === true, JSON.stringify(r.json));
  check("phone child for A has exited (one writer)", childPids(A.cwd).length === 0, String(childPids(A.cwd)));

  const firstView = inspect();
  const paneA = firstView.panes.find((pane) => pane.exited == null && pane.omp_session_file === A.path);
  check("Tern reports a pane holding A's session file", paneA?.pane === Number(first.pane));
  check("A's pane is shown in an attached Tern window", windows(firstView).includes("") && shows(firstView, paneA?.pane));
  const pulse = firstView.sessions.filter((s) => s.name === "Pulse mobile");
  check("exactly one 'Pulse mobile' Tern session exists", pulse.length === 1);

  let lastSummary = "";
  const bridged = await waitFor(async () => {
    const s = await row(A.path);
    if (summary(s) !== lastSummary) console.log(`      listing: ${(lastSummary = summary(s))}`);
    return s?.live === true && s?.bridge === true && s?.ownerPid != null && s?.sessionState?.connection === "connected";
  }, 20_000);
  check("listing shows A open on the laptop, bridged", bridged, summary(await row(A.path)));
  const ownerA = (await row(A.path))?.ownerPid;

  tern("focus", String(own.block), "--window", "", "--json");
  check("an unrelated pane is shown before reopening A", shows(inspect(), own.block));
  r = await post("/api/desktop/open", { sessionPath: A.path });
  check("opening an already live A reuses its exact tab and pane", r.json?.ok === true && r.json?.reused === true
    && r.json?.tab?.id === first.tab?.id && r.json?.pane === first.pane && pulseSessions()[0]?.tabs.length === 1,
    JSON.stringify(r.json));
  check("reopening A shows it instead of the unrelated pane", shows(inspect(), paneA?.pane));
  check("reopening A does not change its writer", ownerA != null && (await row(A.path))?.ownerPid === ownerA && childPids(A.cwd).length === 0);

  writeFileSync(process.env.HERDR_CONFIG_PATH, '[session]\nresume_agents_on_restore = false\n\n[terminal]\ndefault_shell = "/bin/sh"\n');
  const herdrEnv = { ...process.env };
  delete herdrEnv.HERDR_SESSION;
  const herdrArgs = ["--session", process.env.HERDR_SESSION];
  spawn("herdr", [...herdrArgs, "server"], { env: herdrEnv, stdio: "ignore" });
  const herdrUp = await waitFor(() => {
    try {
      const raw = execFileSync("herdr", [...herdrArgs, "workspace", "list"], {
        env: herdrEnv, encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"],
      });
      return Array.isArray(JSON.parse(raw).result?.workspaces);
    } catch {
      return false;
    }
  }, 10_000);
  check("private Herdr server also runs before opening B", herdrUp);

  r = await post("/api/desktop/open", { sessionPath: B.path });
  check("B opens in Tern while Herdr is running", r.json?.ok === true && r.json?.ready === true && r.json?.bridged === true, JSON.stringify(r.json));
  const pulse2 = pulseSessions();
  check("B is a second tab of the same Tern session", pulse2.length === 1 && pulse2[0].id === pulse[0]?.id && pulse2[0].tabs.length === 2);
  const secondView = inspect();
  check("B is shown and the unrelated pane was not replaced", shows(secondView, Number(r.json?.pane))
    && secondView.panes.some((pane) => pane.pane === own.block && pane.exited == null));

  // Opening a separately controlled native window yields another window key.
  // Quit only that client; its programs and layout must stay in the daemon.
  const knownWindows = windows(secondView);
  const control = `${TMP}/tern-secondary.sock`;
  secondary = spawn("tern", ["--control", control], { stdio: "ignore" });
  const otherKey = await waitFor(() => existsSync(control) && windows(inspect()).find((key) => !knownWindows.includes(key)), 15_000);
  if (!otherKey) throw new Error("no secondary Tern window attached to the isolated daemon");
  const other = tern("new", "session", "another workspace", "--window", otherKey, "--cwd", C.cwd, "--json", "--", WRAPPER, "--resume", C.path);
  check("C is open outside the Pulse mobile workspace", await waitFor(() => paneFor(C.path, otherKey)?.pane === other.block, 20_000));
  const ownerC = await waitFor(async () => {
    const session = await row(C.path);
    return session?.bridge === true && session.ownerPid;
  }, 10_000);
  r = await post("/api/desktop/open", { sessionPath: C.path });
  check("open finds C in its attached secondary window without moving it", r.json?.ok === true && r.json?.reused === true
    && r.json?.workspace?.label === "another workspace" && r.json?.tab?.id === String(other.tab)
    && r.json?.pane === String(other.block) && shows(inspect(otherKey), other.block), JSON.stringify(r.json));
  execFileSync("tern", ["ctl", "--control", control, "quit"], { timeout: 10_000, stdio: "ignore" });
  if (!(await waitFor(() => !windows(inspect()).includes(otherKey), 10_000))) throw new Error("secondary Tern window did not detach");
  check("C stays live but cannot be found from the primary window", paneFor(C.path, otherKey)?.pane === other.block && !paneFor(C.path));
  r = await post("/api/desktop/open", { sessionPath: C.path });
  const shownC = [otherKey, ...knownWindows].some((key) => {
    const view = inspect(key);
    const pane = Number(r.json?.pane);
    return windows(view).includes(key)
      && view.panes.some((p) => p.pane === pane && p.exited == null && p.omp_session_file === C.path)
      && view.sessions.some((s) => s.shown && String(s.id) === r.json?.workspace?.id
        && s.name === r.json?.workspace?.label && s.tabs.some((t) => t.shown && String(t.id) === r.json?.tab?.id
          && t.blocks.some((b) => b.id === pane && b.focused)));
  });
  check("open shows the retained C tab in an attached window", r.json?.ok === true && r.json?.reused === true && shownC, JSON.stringify(r.json));
  check("showing retained C preserves its running omp", !!ownerC && (await row(C.path))?.ownerPid === ownerC);

  // --- close ---------------------------------------------------------------
  const idle = await waitFor(async () => (await row(A.path))?.running !== true, 15_000);
  check("A is not running before closing", idle, summary(await row(A.path)));
  r = await post("/api/desktop/close", { sessionPath: A.path });
  check("close exits an idle laptop owner", r.json?.ok === true && r.json?.closed === true, JSON.stringify(r.json));
  const gone = await waitFor(() => !paneFor(A.path), 20_000);
  check("A's pane is gone from Tern", gone);
  check("B is untouched by A's close", !!paneFor(B.path));
  r = await post("/api/desktop/close", { sessionPath: A.path });
  check("closing a conversation nobody holds is refused", r.json?.ok === false, JSON.stringify(r.json));
} catch (e) {
  console.log(`FAIL  unexpected error — ${e?.message ?? e}`);
  failures++;
} finally {
  secondary?.kill();
  stopDaemon();
}
console.log(failures === 0 ? "\nall checks passed" : `\n${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
