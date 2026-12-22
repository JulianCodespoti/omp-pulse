#!/usr/bin/env node
// A message sent to a chat that another omp has open must not vanish.
//
// omp never writes a session file another omp holds. It goes on in a copy:
// newer versions as they open the file, older ones in the middle of the first
// turn. The daemon used to keep its agent filed under the original, so the
// phone's message and the whole answer went into a file no chat showed.
//
// A second real omp holds the chat here, as a terminal without the desktop
// link does. The daemon cannot see it: its process guard skips `--mode rpc`.
//
// Runs under e2e/with-test-daemon.sh with the scripted model.
// Exit code = number of failures.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { SCRIPTED_MODEL } from "../lib/scripted-model.mjs";

const { OMP_PULSE_TEST_BASE: BASE, OMP_PULSE_TEST_WS: WS, OMP_PULSE_TEST_TOKEN: TOKEN,
  OMP_PULSE_TEST_SESSIONS: SESSIONS, OMP_PULSE_TEST_STATE_DIR: STATE, OMP_PULSE_TEST_TMP: TMP, OMP_BIN = "omp" } = process.env;
if (!BASE || !TOKEN || !SESSIONS || !STATE) {
  console.error("run through e2e/with-test-daemon.sh");
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(ok ? `ok    ${name}` : `FAIL  ${name}${detail ? `: ${detail}` : ""}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (what, probe, ms = 60_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    const found = await probe();
    if (found) return found;
  }
  throw new Error(`timed out waiting for ${what}`);
};

const project = join(TMP, "project");
const folder = join(SESSIONS, "-project");
mkdirSync(project, { recursive: true });
mkdirSync(folder, { recursive: true });

const entries = (file) => readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const header = (file) => entries(file).find((entry) => entry.type === "session");
const texts = (file, role) => entries(file).filter((entry) => entry.message?.role === role)
  .map((entry) => (entry.message.content ?? []).map?.((part) => part.text ?? "").join("") ?? entry.message.content);
const count = (file, role, text) => texts(file, role).filter((found) => found.trim() === text).length;

const headers = { Authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const get = async (path) => (await fetch(`${BASE}/api/${path}`, { headers })).json();
const send = async (sessionPath, text) => {
  const commandId = randomUUID();
  const response = await fetch(`${BASE}/api/prompt`, { method: "POST", headers, body: JSON.stringify({ sessionPath, commandId, text }) });
  const body = await response.json();
  return { commandId, state: body.receipt?.state, error: body.receipt?.error ?? body.error };
};
const settled = (sessionPath, commandId) => until("the receipt to settle", async () => {
  const { receipt } = await get(`receipts/${commandId}?session=${encodeURIComponent(sessionPath)}`);
  return ["completed", "failed", "uncertain"].includes(receipt?.state) && receipt;
});

/** Everything the daemon tells a phone that has `session` open. */
function phone(session) {
  const events = [];
  const socket = new WebSocket(`${WS}/ws?session=${encodeURIComponent(session)}&token=${TOKEN}`);
  socket.addEventListener("message", ({ data }) => {
    if (typeof data !== "string") return;
    const frame = JSON.parse(data);
    if (frame.type === "event") events.push(frame.event);
  });
  const opened = new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("the socket did not open")), { once: true });
  });
  return { events, opened, close: () => socket.close(),
    follows: () => events.filter((event) => event.type === "session_follow" && event.reason === "continued").map((event) => event.sessionPath) };
}

/** Another omp, driven by hand. */
function holder() {
  const child = spawn(OMP_BIN, ["--mode", "rpc-ui", "--cwd", project, "--no-title", "--session-dir", folder], { stdio: ["pipe", "pipe", "ignore"] });
  const waiting = new Map();
  let turns = 0;
  createInterface({ input: child.stdout }).on("line", (line) => {
    const frame = JSON.parse(line);
    if (frame.type === "agent_end" && frame.isTerminal !== false) turns++;
    if (frame.type === "response") waiting.get(frame.id)?.(frame);
  });
  const call = (type, params = {}) => new Promise((resolve, reject) => {
    const id = randomUUID();
    waiting.set(id, (frame) => (frame.success ? resolve(frame.data) : reject(new Error(`${type}: ${frame.error}`))));
    child.stdin.write(`${JSON.stringify({ id, type, ...params })}\n`);
  });
  const ask = async (message) => {
    const before = turns;
    await call("prompt", { message });
    await until("the other omp's turn", () => turns > before);
  };
  return { call, ask, pid: child.pid, stop: () => new Promise((resolve) => { child.once("exit", resolve); child.kill("SIGTERM"); }) };
}

const chat = (hour) => {
  const id = randomUUID();
  const stamp = `2026-09-05T${String(hour).padStart(2, "0")}:00:00.000Z`;
  const file = join(folder, `${stamp.replace(/[:.]/g, "-")}_${id}.jsonl`);
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  writeFileSync(file, [
    { type: "session", version: 3, id, cwd: project, timestamp: stamp, title: "Shared chat" },
    { type: "message", id: "u1", parentId: null, timestamp: stamp, message: { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 } },
    { type: "message", id: "a1", parentId: "u1", timestamp: stamp, message: { role: "assistant", content: [{ type: "text", text: "Ready." }], stopReason: "stop",
      provider: SCRIPTED_MODEL.provider, model: SCRIPTED_MODEL.id, api: "openai-completions", timestamp: 2, usage } },
  ].map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  return file;
};
const rows = async () => (await get("sessions?limit=50")).sessions;
const row = (file) => until("the list to show the copy", async () => (await rows()).find((found) => found.path === file), 20_000);

const original = chat(1);
const other = holder();
await other.call("negotiate_protocol", { protocolVersion: 2 });
await other.call("switch_session", { sessionPath: original });
await other.ask("Reply with exactly: apple");
const held = readFileSync(original, "utf8");

const onOriginal = phone(original);
await onOriginal.opened;

const ask = "Reply with exactly: pineapple";
const first = await send(original, ask);
const copy = await until("the phone to be sent to the copy", () => onOriginal.follows()[0]);
check("the phone is sent to a new file beside the original", copy !== original && copy.startsWith(folder), copy);
const onCopy = phone(copy);
await onCopy.opened;
const receipt = await settled(original, first.commandId);
check("the message's receipt completes", receipt.state === "completed" && !receipt.code, JSON.stringify(receipt));
await until("the answer in the copy", () => count(copy, "assistant", "pineapple"));
check("the message is in the copy once", count(copy, "user", ask) === 1, String(count(copy, "user", ask)));
check("its answer is there once", count(copy, "assistant", "pineapple") === 1);
check("the copy has what the other omp said before", count(copy, "assistant", "apple") === 1);
check("the original was not written", readFileSync(original, "utf8") === held);
check("a phone on the copy saw the turn end", await until("the end of the turn", () => onCopy.events.some((event) => event.type === "agent_end"), 15_000));
check("omp's own notice, with its file paths, was not shown", !onOriginal.events.some((event) => event.type === "notice"));

const marked = header(copy).continuationOf !== undefined;
check("the list links the copy to its original", (await row(copy)).parentSession === original);
if (marked) {
  check("the original's row says where the chat went on", (await until("the link", async () => (await row(original)).continuedIn)) === copy);
}

// The phone was in a pocket and never followed. Its next message is the third
// turn of the same conversation, not the second of another copy.
const again = "Reply with exactly: mango";
const second = await send(original, again);
await settled(original, second.commandId);
check("the next message from the original goes after the first", count(copy, "user", again) === 1 && count(copy, "assistant", "mango") === 1);
check("the phone is told again", onOriginal.follows().length === 2 && onOriginal.follows()[1] === copy, onOriginal.follows().join(" "));

// The other omp goes on. The copy does not have that turn, so a message from
// someone reading the original belongs in a copy that does.
await other.ask("Reply with exactly: kiwi");
const third = await send(original, "Reply with exactly: papaya");
const newer = await until("a newer copy", () => onOriginal.follows()[2]);
await settled(original, third.commandId);
check("a chat that went on is copied again, whole", newer !== copy && count(newer, "assistant", "kiwi") === 1 && count(newer, "assistant", "papaya") === 1);
check("the older copy got nothing", count(copy, "assistant", "papaya") === 0);

// Opening is not sending: nobody is moved, and an empty copy is not listed.
const quiet = chat(2);
const holder2 = holder();
await holder2.call("negotiate_protocol", { protocolVersion: 2 });
await holder2.call("switch_session", { sessionPath: quiet });
await holder2.ask("Reply with exactly: plum");
const onQuiet = phone(quiet);
await onQuiet.opened;
await fetch(`${BASE}/api/prewarm`, { method: "POST", headers, body: JSON.stringify({ sessionPath: quiet }) });
await sleep(12_000);
check("opening a held chat moves nobody", onQuiet.follows().length === 0);
const listed = (await rows()).map((found) => found.path);
const files = readdirSync(folder).filter((name) => name.endsWith(".jsonl")).map((name) => join(folder, name));
const empty = files.filter((file) => file !== quiet && header(file).continuationOf === header(quiet).id);
check("a copy with no turn of its own is not in the list", empty.every((file) => !listed.includes(file)), empty.join(" "));
console.log(`      (${files.length} files, ${empty.length} empty copies, marked: ${marked})`);

// A terminal with the desktop link takes the message itself. After a daemon
// restart its link comes back while the message is already on its way; until
// then only omp's lease shows that it has the chat.
const linked = chat(3);
const terminal = holder();
await terminal.call("negotiate_protocol", { protocolVersion: 2 });
await terminal.call("switch_session", { sessionPath: linked });
await terminal.ask("Reply with exactly: quince");
const hasLease = await terminal.call("get_session_lease", { sessionIds: [] }).then(() => true, () => false);
const forTerminal = "Take this at the desk";
const fourth = send(linked, forTerminal);
await sleep(hasLease ? 2_500 : 200);
const endpoint = JSON.parse(readFileSync(join(STATE, "link.json"), "utf8"));
const link = new WebSocket(`ws://127.0.0.1:${endpoint.port}/link`, { headers: { authorization: `Bearer ${endpoint.token}` } });
const taken = [];
link.addEventListener("open", () => link.send(JSON.stringify({ type: "hello", protocol: 3, pid: terminal.pid, sessionPath: linked, isStreaming: false, capabilities: ["prompt"] })));
link.addEventListener("message", ({ data }) => {
  const frame = JSON.parse(data);
  if (frame.type !== "rpc") return;
  if (frame.method === "prompt") taken.push(frame.params.text);
  link.send(JSON.stringify({ type: "rpc_result", id: frame.id, status: 200, body: { ok: true, data: {} } }));
});
await until("the terminal to get the message", () => taken.length);
const { commandId } = await fourth;
await until("the receipt to say so", async () =>
  (await get(`receipts/${commandId}?session=${encodeURIComponent(linked)}`)).receipt?.state === "forwarded");
check("a terminal that links in time gets the message once", taken.length === 1 && taken[0] === forTerminal, JSON.stringify(taken));
const copies = readdirSync(folder).filter((name) => name.endsWith(".jsonl")).filter((name) => {
  const { continuationOf, parentSession } = header(join(folder, name));
  return (continuationOf ?? parentSession) === header(linked).id;
});
check("no copy was made for it", copies.length === 0, copies.join(" "));
link.close();

for (const open of [onOriginal, onCopy, onQuiet]) open.close();
await Promise.all([other.stop(), holder2.stop(), terminal.stop()]);
console.log(failures ? `${failures} failed` : "all passed");
process.exit(failures);
