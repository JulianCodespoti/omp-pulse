#!/usr/bin/env node
// A phone's listing read and the 1012 telling it to redial cross on the wire.
// Delay its answer to the close, not the daemon's clock. Its existing HTTP
// connection must still work; a new connection must reach the new daemon.
import assert from "node:assert/strict";
import { once } from "node:events";
import { Agent, get } from "node:http";
import { join } from "node:path";
import { loadWs } from "../lib/env.mjs";
import { chatOn } from "../lib/second-daemon.mjs";

const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_TMP: scratch, OMP_PULSE_TEST_SESSIONS: sessions } = process.env;
if (!token || !scratch || sessions !== join(scratch, "data", "omp", "sessions") || !/^http:\/\/127\.0\.0\.1:\d+$/.test(base) || new URL(base).port === "7682") {
  throw new Error("Run through e2e/run.sh against a throwaway daemon");
}
const WebSocket = await loadWs();
const headers = { Authorization: `Bearer ${token}` };
const session = chatOn({ sessions, scratch }, "On both lines", 1);

function read(path, agent) {
  return new Promise((resolve, reject) => {
    const req = get(`${base}/api/${path}`, { agent, headers, signal: AbortSignal.timeout(8000) }, async (res) => {
      try {
        let data = "";
        for await (const chunk of res) data += chunk;
        resolve({ status: res.statusCode, reused: req.reusedSocket, instance: JSON.parse(data).daemonInstanceId });
      } catch (err) { reject(err); }
    });
    req.on("error", reject);
  });
}

async function update(channel, asleep = false) {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const url = channel === "chat" ? `/ws?session=${encodeURIComponent(session)}` : "/ws/sessions";
  const ws = new WebSocket(`${base.replace("http:", "ws:")}${url}`, { headers });
  const closed = new Promise((resolve) => ws.addEventListener("close", (event) => resolve(event.wasClean)));
  try {
    await once(ws, "message", { signal: AbortSignal.timeout(8000) });
    const before = await read("swap", agent);
    assert(before.instance);
    // ws calls close with the peer's code when it receives a close frame.
    // Hold that packet until the other connection has had a round trip.
    const reply = ws.close.bind(ws);
    const told = Promise.withResolvers();
    ws.close = (code) => told.resolve(code);
    const asked = await fetch(`${base}/api/swap`, { method: "POST", headers, signal: AbortSignal.timeout(8000) });
    assert.equal(asked.status, 202);
    const code = await Promise.race([told.promise, closed.then(() => 1006)]);
    const next = read("swap", false);
    let outcome = "asleep";
    if (!asleep) {
      const listing = await read("sessions", agent).catch((error) => ({ status: error.code }));
      outcome = listing.reused && listing.status === 200 ? "answered" : `cut off (${listing.status})`;
      reply(code);
    }
    const after = await next;
    assert(after.instance && after.instance !== before.instance, "a new connection reached the retiring daemon");
    const clean = await closed;
    console.log(channel, { code, outcome, clean, changed: true });
    assert.equal(code, 1012);
    return { outcome, clean };
  } finally {
    ws.terminate();
    agent.destroy();
  }
}

const chat = await update("chat");
const listing = await update("listing");
// A sleeping phone never answers. It cannot keep the other phone waiting.
await update("chat", true);
const expected = { outcome: "answered", clean: true };
assert.deepEqual({ chat, listing }, { chat: expected, listing: expected });
