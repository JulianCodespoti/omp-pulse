#!/usr/bin/env node
// "Open on laptop" with Tern as the laptop terminal: POST /api/desktop/open
// puts the conversation in a tab of a Tern session named "Pulse mobile", and
// POST /api/desktop/close exits a verified idle owner (src/terminal/handoff/tern.rs).
//
// Everything real except the omp wrapper (adds this checkout's control
// extension and the test model). Tern is a private session daemon (the
// TERN_CONFIG_DIR / TERN_DAEMON_SOCKET the harness exports); herdr is
// unreachable because the harness names a throwaway HERDR_SESSION nobody runs.
//
// What it proves:
//   - a phone conversation moves into a Tern tab and its RPC child exits;
//   - Tern reports the pane as holding the session, and the listing shows it
//     open on the laptop, bridged;
//   - a second open is refused; a second conversation gets its own tab in the
//     SAME session; nothing in the user's layout is focused or changed;
//   - an idle laptop conversation closes and its tab goes away with omp.
//
// Run: e2e/run.sh e2e/omp/verify-tern-handoff.mjs, or on its own
//   e2e/with-test-daemon.sh node e2e/omp/verify-tern-handoff.mjs
// The tab's omp is found by the daemon's OMP_BIN, which a daemon cannot be given
// after it starts, so without the wrapper as OMP_BIN this suite runs itself again
// under its own isolated harness (next port up) that has it.

import { execFileSync, spawn, spawnSync } from "child_process";
import { mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "fs";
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
if (process.env.OMP_BIN !== WRAPPER) {
  const nested = spawnSync(new URL("../with-test-daemon.sh", import.meta.url).pathname, ["node", new URL(import.meta.url).pathname], {
    stdio: "inherit",
    env: { ...process.env, OMP_BIN: WRAPPER, OMP_PULSE_TEST_PORT: String(Number(new URL(BASE).port) + 1) },
  });
  process.exit(nested.status ?? 1);
}
if (!process.env.HERDR_SESSION?.startsWith("omp-pulse-test-")) {
  console.error("refusing: HERDR_SESSION must be this run's throwaway session");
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
  for (;;) {
    const v = await fn();
    if (v || Date.now() >= deadline) return v;
    await sleep(step);
  }
}

const tern = (...args) => JSON.parse(execFileSync("tern", args, { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "ignore"] }));
const inspect = () => tern("inspect", "--json");
const panes = () => inspect().panes ?? [];
const layout = () =>
  inspect().sessions.map((s) => [s.id, s.name, s.shown, s.tabs.map((t) => [t.id, t.shown, t.blocks.map((b) => b.focused)])]);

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

const extension = `${TMP}/tern-handoff-control.ts`;
writeFileSync(extension, readFileSync(new URL("../../extensions/omp-pulse-control.ts", import.meta.url), "utf8").replace("__OMP_PULSE_STATE_DIR_JSON__", JSON.stringify(STATE)));
writeFileSync(`${TMP}/pulse-queue.ts`, readFileSync(new URL("../../extensions/pulse-queue.ts", import.meta.url), "utf8"));
const ompBin = execFileSync("which", ["omp"], { encoding: "utf8" }).trim();
// testModel() runs omp itself; the wrapper has nothing to read yet.
const wrapper = process.env.OMP_BIN;
delete process.env.OMP_BIN;
const want = await testModel();
process.env.OMP_BIN = wrapper;
// Read by e2e/omp/tern-omp-wrapper.sh (the harness's OMP_BIN), beside TERN_CONFIG_DIR.
writeFileSync(`${TMP}/tern-handoff-omp-bin`, ompBin);
writeFileSync(`${TMP}/tern-handoff-omp-flags`, `--model ${want.provider}/${want.id} --no-extensions -e ${extension}`);

// The private session daemon. It inherits TERN_CONFIG_DIR / TERN_DAEMON_SOCKET
// from the harness, and launches the tab's omp by the OMP_BIN wrapper.
const daemon = spawn("tern", ["daemon", "--socket", TERN_SOCKET], { stdio: "ignore", detached: true });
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

  // A session of the user's own, shown: the handoff must leave it untouched.
  const own = tern("new", "session", "mine", "--cwd", TMP, "--json", "--", "sh", "-c", "sleep 600");
  const before = layout();

  await post("/api/prewarm", { sessionPath: A.path });
  check("phone child for A is running before the move", await waitFor(() => childPids(A.cwd).length > 0, 30_000));

  let r = await post("/api/desktop/open", { sessionPath: A.path });
  const first = r.json ?? {};
  check("A opens on the laptop", first.ok === true, JSON.stringify(r.json));
  check("omp reached its prompt in the tab", first.ready === true, JSON.stringify(r.json));
  check("phone child for A has exited (one writer)", childPids(A.cwd).length === 0, String(childPids(A.cwd)));

  const paneA = panes().find((p) => p.omp_session_file === A.path);
  check("Tern reports a pane holding A's session file", !!paneA);
  const pulse = inspect().sessions.filter((s) => s.name === "Pulse mobile");
  check("exactly one 'Pulse mobile' Tern session exists", pulse.length === 1, JSON.stringify(pulse.map((s) => s.name)));

  let lastSummary = "";
  const bridged = await waitFor(async () => {
    const s = await row(A.path);
    if (summary(s) !== lastSummary) console.log(`      listing: ${(lastSummary = summary(s))}`);
    return s?.live === true && s?.ownerPid != null && s?.sessionState?.connection === "connected";
  }, 20_000);
  check("listing shows A open on the laptop, bridged", bridged, summary(await row(A.path)));

  r = await post("/api/desktop/open", { sessionPath: A.path });
  check("a second handoff of A is refused", r.json?.ok === false && r.json?.code === "already_on_laptop", JSON.stringify(r.json));

  r = await post("/api/desktop/open", { sessionPath: B.path });
  check("B opens on the laptop", r.json?.ok === true && r.json?.ready === true, JSON.stringify(r.json));
  const pulse2 = inspect().sessions.filter((s) => s.name === "Pulse mobile");
  check("B is a second tab of the same Tern session", pulse2.length === 1 && pulse2[0].tabs.length >= 2, JSON.stringify(pulse2.map((s) => s.tabs.length)));

  const after = layout().filter((s) => s[1] !== "Pulse mobile");
  check("the user's own session and focus are unchanged", JSON.stringify(after) === JSON.stringify(before.filter((s) => s[1] !== "Pulse mobile")), JSON.stringify({ before, after }));

  // --- close ---------------------------------------------------------------
  const idle = await waitFor(async () => (await row(A.path))?.running !== true, 15_000);
  check("A is not running before closing", idle, summary(await row(A.path)));
  r = await post("/api/desktop/close", { sessionPath: A.path });
  check("close exits an idle laptop owner", r.json?.ok === true && r.json?.closed === true, JSON.stringify(r.json));
  const gone = await waitFor(() => !panes().some((p) => p.omp_session_file === A.path && !p.exited), 20_000);
  check("A's pane is gone from Tern", gone);
  check("B is untouched by A's close", panes().some((p) => p.omp_session_file === B.path && !p.exited));
  r = await post("/api/desktop/close", { sessionPath: A.path });
  check("closing a conversation nobody holds is refused", r.json?.ok === false, JSON.stringify(r.json));
  void own;
} catch (e) {
  console.log(`FAIL  unexpected error — ${e?.message ?? e}`);
  failures++;
} finally {
  stopDaemon();
}
console.log(failures === 0 ? "\nall checks passed" : `\n${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
