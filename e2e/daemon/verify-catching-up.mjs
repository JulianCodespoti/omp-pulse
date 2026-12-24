#!/usr/bin/env node
// A phone that was put away, or that stopped reading, is brought up to date
// once, over a real socket. It is ordered to fetch the chat again only where
// frames are lost that the daemon cannot say again, and then once.
//
// WHY THIS EXISTS: one phone was given 211 such orders in 77 minutes. Every
// return to the app cost one, for lines the daemon could have sent, and a queue
// that overflowed was given a clean slate by the order itself, so it overflowed
// again. What decides is between the socket's two ends, which no unit test has:
// a browser answers a ping once it has read what came before it.
//
// No browser, omp or model. Runs under e2e/with-test-daemon.sh.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { loadWs } from "../lib/env.mjs";
import { until } from "../lib/wait.mjs";

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token,
  OMP_PULSE_TEST_SESSIONS: root, OMP_PULSE_TEST_TMP: tmp } = process.env;
assert(base && token && root && tmp, "run through e2e/with-test-daemon.sh");
const origin = new URL(base);
assert(origin.protocol === "http:" && origin.hostname === "127.0.0.1" && origin.port !== "7682");
assert(path.resolve(root).startsWith(`${path.resolve(tmp)}${path.sep}`));
const headers = { Authorization: `Bearer ${token}` };
const WebSocket = await loadWs();

/** How many orders to fetch again the daemon has given, to anyone. */
const orders = async () => (await (await fetch(`${base}/api/status`, { headers })).json()).hub.resyncs;

let chats = 0;
/** A chat of one message, open on a phone. */
async function openChat() {
  const id = `019ff400-0000-7000-0000-0000000ca7c${chats += 1}`;
  const file = path.join(root, "-tmp-catching-up", `2026-12-24T10-00-00-000Z_${id}.jsonl`);
  mkdirSync(path.dirname(file), { recursive: true });
  let last = null, count = 0;
  const line = (text) => {
    const parentId = last;
    last = `e${count += 1}`;
    return `${JSON.stringify({ type: "message", id: last, parentId, timestamp: "2026-12-24T10:00:00.000Z",
      message: { role: "user", content: [{ type: "text", text }] } })}\n`;
  };
  writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-24T10:00:00.000Z", cwd: tmp, title: "Catching up" })}\n${line("first")}`);
  const socket = new WebSocket(`${base.replace(/^http/, "ws")}/ws?session=${encodeURIComponent(file)}&caps=delta,bundle`, { headers });
  const frames = [];
  socket.on("message", (data) => frames.push(JSON.parse(String(data))));
  const of = (type) => frames.filter((frame) => frame.type === type);
  await until("the chat to open", () => of("bundle").length > 0);
  return {
    socket, of,
    write: (...texts) => appendFileSync(file, texts.map(line).join("")),
    show: (visible) => socket.send(JSON.stringify({ type: "visibility", visible })),
    end: of("bundle")[0].history.endOffset,
  };
}

// --- Put away while the chat goes on, and looked at again.
{
  const { socket, of, write, show, end } = await openChat();
  show(false);
  await sleep(300);
  write("second", "third");
  await sleep(1000);
  write("fourth");
  await sleep(1000);
  assert.equal(of("entries").length, 0, "nothing is read for a page nobody sees");
  show(true);
  await until("the lines written meanwhile", () => of("entries").length > 0, { timeout: 2000 });
  await sleep(1000);
  const brought = of("entries");
  assert.deepEqual(brought.flatMap((frame) => frame.entries.map((entry) => entry.id)), ["e2", "e3", "e4"], "each line once");
  assert.equal(brought[0].from, end, "they follow what the page holds");
  write("fifth");
  await until("the next line", () => of("entries").at(-1).entries.at(-1).id === "e5", { timeout: 2000 });
  assert.equal(of("resync").length, 0);
  assert.equal(await orders(), 0);
  socket.close();
  console.log("ok a phone looked at again is sent what was written meanwhile, and ordered nothing");
}

// --- The phone sleeps with the chat on screen: its socket is open, and nobody reads it.
{
  const { socket, of, write } = await openChat();
  socket.pause();
  const big = "x".repeat(200_000);
  await until("the queue to overflow", async () => {
    write(big, big);
    return await orders() > 0;
  }, { timeout: 12_000, every: 100 });
  for (let i = 0; i < 10; i++) {
    write(big);
    await sleep(100);
  }
  assert.equal(await orders(), 1, "one gap is one order, however long it lasts");
  socket.resume();
  await until("the order", () => of("resync").length > 0);
  write("awake");
  await until("the chat to go on", () => of("entries").at(-1)?.entries.at(-1).message.content[0].text === "awake");
  assert.equal(of("resync").length, 1);
  assert.equal(await orders(), 1);
  socket.close();
  console.log("ok a phone that slept through more than its queue holds is ordered to fetch once");
}
process.exit(0);
