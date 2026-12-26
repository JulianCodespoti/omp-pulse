#!/usr/bin/env node
// Two phones ask the same thing. Cut power before the first prompt lands,
// and again after another lands but before its acknowledgement. The receipt
// of the second phone must not turn into proof for both.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { at, Daemon, headers, home, stopAll, until } from "../lib/alerts.mjs";
import { chatOn } from "../lib/second-daemon.mjs";

const { OMP_PULSE_TEST_TMP: tmp, PI_CODING_AGENT_DIR: agent } = process.env;
assert(tmp && agent === join(tmp, "agent"), "use e2e/run.sh with the isolated agent");
const daemon = new Daemon();
await mkdir(at("sessions"), { recursive: true });
const sessionPath = chatOn({ scratch: home, sessions: at("sessions") }, "Restart receipts", 10);

// Hold the RPC reply at a known side of the write. A is lost, B is
// acknowledged, C proves that the new daemon has read this very file.
process.env.OMP_BIN = at("agent.mjs");
await writeFile(process.env.OMP_BIN, `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
let file = "";
for await (const line of createInterface({ input: process.stdin })) {
  const call = JSON.parse(line);
  if (call.type === "switch_session") file = call.sessionPath;
  if (call.type === "prompt") {
    const id = call.id.split(":").at(-1);
    if (id !== "phone-a") {
      appendFileSync(file, JSON.stringify({ type: "message", id, timestamp: new Date().toISOString(),
        message: { role: "user", content: call.message, timestamp: Date.now() } }) + "\\n");
    }
    if (id !== "phone-b") {
      writeFileSync(file + "." + id, "waiting");
      continue;
    }
  }
  console.log(JSON.stringify({ type: "response", id: call.id, success: true,
    data: { sessionFile: file, held: [], unknown: [], isCompacting: false } }));
}
`, { mode: 0o700 });

const send = async (commandId, text) => {
  const res = await fetch(`${daemon.base}/api/prompt`, { method: "POST",
    headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ commandId, text, sessionPath }) });
  assert.equal(res.status, 200);
  return (await res.json()).receipt.state;
};
const state = async (id) => {
  const res = await fetch(`${daemon.base}/api/receipts/${id}`, { headers });
  assert.equal(res.status, 200);
  return (await res.json()).receipt.state;
};
async function cut(id, text) {
  const pending = send(id, text).catch(() => null);
  await until(`the agent to read ${id}`, () => existsSync(`${sessionPath}.${id}`), 20_000);
  assert.equal(await state(id), "dispatching");
  await daemon.kill();
  await pending;
  await daemon.start();
}

try {
  await daemon.start();
  assert.notEqual(daemon.port, 7682);
  await cut("phone-a", "Continue");
  assert.equal(await state("phone-a"), "uncertain");
  assert.equal(await send("phone-b", "Continue"), "received");
  await cut("control", "Another question");
  await until("the startup check to settle the control", async () => await state("control") === "forwarded", 20_000);
  const writes = readFileSync(sessionPath, "utf8").trim().split("\n").map(line => JSON.parse(line))
    .filter(row => row.message?.content === "Continue").map(row => row.id);
  const lost = await state("phone-a"), delivered = await state("phone-b");
  console.log({ writes, lost, delivered, control: await state("control") });
  assert.deepEqual(writes, ["phone-b"]);
  assert.equal(delivered, "forwarded");
  assert.equal(lost, "uncertain", "one saved message cannot prove both sends");
} finally {
  stopAll();
}
