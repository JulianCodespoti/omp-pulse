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
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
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
// `/move` files a chat below omp's own sessions folder. On a real computer that
// is the one Pulse reads; here it is by another name.
if (!existsSync(join(TMP, "agent", "sessions"))) symlinkSync(SESSIONS, join(TMP, "agent", "sessions"));

const entries = (file) => readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const header = (file) => entries(file).find((entry) => entry.type === "session");
const texts = (file, role) => entries(file).filter((entry) => entry.message?.role === role)
  .map((entry) => (entry.message.content ?? []).map?.((part) => part.text ?? "").join("") ?? entry.message.content);
const count = (file, role, text) => texts(file, role).filter((found) => found.trim() === text).length;

const headers = { Authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const get = async (path) => (await fetch(`${BASE}/api/${path}`, { headers })).json();
const post = async (path, body, options = {}) =>
  (await fetch(`${BASE}/api/${path}`, { method: "POST", headers, body: JSON.stringify(body), ...options })).json();
const send = async (sessionPath, text) => {
  const commandId = randomUUID();
  const body = await post("prompt", { sessionPath, commandId, text });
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

/** Another omp, driven by hand, that has `session` open. */
async function holding(session) {
  const omp = holder();
  await omp.call("negotiate_protocol", { protocolVersion: 2 });
  await omp.call("switch_session", { sessionPath: session });
  return omp;
}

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

/** The desktop link of the omp `pid`, which has `session` open. */
function desk(pid, session) {
  const endpoint = JSON.parse(readFileSync(join(STATE, "link.json"), "utf8"));
  const link = new WebSocket(`ws://127.0.0.1:${endpoint.port}/link`, { headers: { authorization: `Bearer ${endpoint.token}` } });
  const taken = [];
  link.addEventListener("open", () => link.send(JSON.stringify({ type: "hello", protocol: 3, pid, sessionPath: session, isStreaming: false, capabilities: ["prompt"] })));
  link.addEventListener("message", ({ data }) => {
    const frame = JSON.parse(data);
    if (frame.type !== "rpc") return;
    if (frame.method === "prompt") taken.push(frame.params.text);
    link.send(JSON.stringify({ type: "rpc_result", id: frame.id, status: 200, body: { ok: true, data: {} } }));
  });
  return { taken, close: () => link.close() };
}
const forwarded = (session, commandId) => until("the receipt to say so", async () =>
  (await get(`receipts/${commandId}?session=${encodeURIComponent(session)}`)).receipt?.state === "forwarded");

const original = chat(1);
const other = await holding(original);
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
const holder2 = await holding(quiet);
await holder2.ask("Reply with exactly: plum");
const onQuiet = phone(quiet);
await onQuiet.opened;
await post("prewarm", { sessionPath: quiet });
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
const terminal = await holding(linked);
await terminal.ask("Reply with exactly: quince");
const hasLease = await terminal.call("get_session_lease", { sessionIds: [] }).then(() => true, () => false);
const forTerminal = "Take this at the desk";
const fourth = send(linked, forTerminal);
await sleep(hasLease ? 2_500 : 200);
const atDesk = desk(terminal.pid, linked);
await until("the terminal to get the message", () => atDesk.taken.length);
await forwarded(linked, (await fourth).commandId);
check("a terminal that links in time gets the message once", atDesk.taken.length === 1 && atDesk.taken[0] === forTerminal, JSON.stringify(atDesk.taken));
const copies = readdirSync(folder).filter((name) => name.endsWith(".jsonl")).filter((name) => {
  const { continuationOf, parentSession } = header(join(folder, name));
  return (continuationOf ?? parentSession) === header(linked).id;
});
check("no copy was made for it", copies.length === 0, copies.join(" "));
atDesk.close();

// The row a chat went on from is still a row. Deleting it must not take the
// conversation, which is in the copy, along.
const doomed = chat(4);
const holder4 = await holding(doomed);
await holder4.ask("Reply with exactly: fig");
const onDoomed = phone(doomed);
await onDoomed.opened;
const fifth = await send(doomed, "Reply with exactly: lime");
const kept = await until("the phone to be sent to the copy", () => onDoomed.follows()[0]);
await settled(doomed, fifth.commandId);
if (hasLease) {
  const held = await post("session/delete", { sessionPath: doomed });
  check("a row another omp holds is not deleted", held.ok === false && existsSync(doomed) && existsSync(kept), JSON.stringify(held));
}
await holder4.stop();
const renamed = await post("rpc", { sessionPath: doomed, command: "set_session_name", params: { name: "The old one" } });
const called = async (file) => (await row(file)).title;
check("the row is renamed, and the copy keeps its name", renamed.ok === true && await until("the new name", async () => (await called(doomed)) === "The old one", 10_000).catch(() => false) && (await called(kept)) !== "The old one", JSON.stringify(renamed));
const whole = readFileSync(kept, "utf8");
const deleted = await post("session/delete", { sessionPath: doomed });
check("the row is deleted, and the copy left alone", deleted.ok === true && !existsSync(doomed) && existsSync(kept) && readFileSync(kept, "utf8").startsWith(whole), JSON.stringify(deleted));
await send(kept, "Reply with exactly: lemon").then(({ commandId }) => settled(kept, commandId));
check("the conversation goes on in the copy", count(kept, "assistant", "lime") === 1 && count(kept, "assistant", "lemon") === 1);

// `/move` files the chat under its new folder. The next message, sent before or
// after the phone has followed, used to start an empty chat where the old one was.
const traveller = chat(5);
const destination = join(TMP, "elsewhere");
mkdirSync(destination, { recursive: true });
const onTraveller = phone(traveller);
await onTraveller.opened;
const command = await post("command", { sessionPath: traveller, text: `/move ${destination}` });
check("the chat is moved", command.ok === true && !existsSync(traveller), JSON.stringify(command));
const early = await send(traveller, "Reply with exactly: olive");
const moved = await until("the phone to follow the move", () => onTraveller.follows()[0]);
check("the phone goes to the same file in the other folder", basename(moved) === basename(traveller) && dirname(moved) !== folder && moved.startsWith(SESSIONS), moved);
const taken = await settled(traveller, early.commandId);
check("a message sent before that reaches the chat", taken.state === "completed" && count(moved, "assistant", "olive") === 1, JSON.stringify(taken));
await sleep(2_000);
const late = await send(traveller, "Reply with exactly: grape");
await settled(traveller, late.commandId);
check("so does one sent long after, from a phone that never followed", count(moved, "assistant", "grape") === 1);
check("nothing was started where the chat used to be", !existsSync(traveller));

// The phone leaves while the chat is being forked. The fork is another chat,
// though its file names the same source as an older omp's copy does, and lies
// beside it when the chat was made by omp.
const source = (await post("new", { cwd: project })).sessionPath;
const onSource = phone(source);
await onSource.opened;
await send(source, "Reply with exactly: peach").then(({ commandId }) => settled(source, commandId));
const artifacts = source.replace(/\.jsonl$/, "");
mkdirSync(artifacts, { recursive: true });
for (let i = 0; i < 6_000; i++) writeFileSync(join(artifacts, `${i}.txt`), "kept with the chat");
const leaving = new AbortController();
const answered = post("rpc", { sessionPath: source, command: "fork", params: {} }, { signal: leaving.signal }).then(() => true, () => false);
await sleep(60);
leaving.abort();
check("the phone left before the fork was done", await answered === false);
const beside = () => readdirSync(dirname(source)).filter((name) => name.endsWith(".jsonl")).map((name) => join(dirname(source), name));
const fork = await until("the fork", () => beside().find((file) => file !== source && header(file)?.parentSession === header(source).id));
await sleep(1_500);
const sixth = await send(source, "Reply with exactly: cherry");
await settled(source, sixth.commandId);
check("the next message is in the chat it was sent to", count(source, "assistant", "cherry") === 1, String(count(source, "assistant", "cherry")));
check("the fork got nothing", count(fork, "user", "Reply with exactly: cherry") === 0);
check("nobody was taken to the fork", onSource.follows().length === 0, onSource.follows().join(" "));

// The copy is open in a terminal with the link by now. A message from the
// original belongs there, and used to fail because our agent may not write it.
const shared = chat(7);
const holder7 = await holding(shared);
await holder7.ask("Reply with exactly: melon");
const onShared = phone(shared);
await onShared.opened;
const seventh = await send(shared, "Reply with exactly: berry");
const inTerminal = await until("the phone to be sent to the copy", () => onShared.follows()[0]);
await settled(shared, seventh.commandId);
const copyDesk = desk(holder7.pid, inTerminal);
await sleep(3_000);
const text = "Take this in the copy";
const eighth = await send(shared, text);
check("a message from the original reaches the terminal that has the copy", copyDesk.taken.length === 1 && copyDesk.taken[0] === text, JSON.stringify(eighth));
if (copyDesk.taken.length) await forwarded(shared, eighth.commandId);
check("and the phone is taken there", onShared.follows().at(-1) === inTerminal && onShared.follows().length === 2, onShared.follows().join(" "));
copyDesk.close();

// The turn runs in the copy while the phone still shows the original. Moving
// that chat to the computer now would cut it off, and Stop has to find it.
const counting = chat(8);
const holder8 = await holding(counting);
await holder8.ask("Reply with exactly: guava");
const onCounting = phone(counting);
await onCounting.opened;
const ninth = await send(counting, "Count from 1 to 900, one number per line");
const counted = await until("the phone to be sent to the copy", () => onCounting.follows()[0]);
await until("the turn to run", async () => (await post("open", { sessionPath: counted })).sessionState?.turn === "running");
const refused = await post("desktop/open", { sessionPath: counting });
check("a turn in the copy keeps the original from being moved to the computer", refused.code === "turn_running", JSON.stringify(refused));
const stopped = await post("abort", { sessionPath: counting });
check("Stop reaches it from the original", stopped.stopped === true, JSON.stringify(stopped));
await settled(counting, ninth.commandId);

for (const open of [onOriginal, onCopy, onQuiet, onDoomed, onTraveller, onSource, onShared, onCounting]) open.close();
await Promise.all([other.stop(), holder2.stop(), terminal.stop(), holder7.stop(), holder8.stop()]);
console.log(failures ? `${failures} failed` : "all passed");
process.exit(failures);
