// A second throwaway daemon, for suites about more than one computer.

import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Runs inside the second harness: says what it was given, and ends with the suite.
const INSIDE = `
  const { OMP_PULSE_TEST_BASE: base, OMP_PULSE_TEST_TOKEN: token, OMP_PULSE_TEST_SESSIONS: sessions, OMP_PULSE_TEST_TMP: scratch } = process.env;
  console.log("SECOND " + JSON.stringify({ base, token, sessions, scratch }));
  process.stdin.on("end", () => process.exit()).resume();
`;

/**
 * Starts it beside the one this suite runs in, with a state directory, sessions and a token of its own.
 *
 * @returns {Promise<{ base: string, token: string, sessions: string, scratch: string, stop: () => Promise<void> }>}
 */
export async function startSecondDaemon({ scripted = false } = {}) {
  const child = spawn(fileURLToPath(new URL("../with-test-daemon.sh", import.meta.url)), [...(scripted ? ["--scripted-model"] : []), process.execPath, "-e", INSIDE], { stdio: ["pipe", "pipe", "inherit"] });
  const ended = new Promise((resolve) => child.once("exit", resolve));
  const daemon = await new Promise((resolve, reject) => {
    let said = "";
    // Read to the end: a full pipe would stop it.
    child.stdout.on("data", (chunk) => {
      said += chunk;
      const [, found] = /^SECOND (.*)\n/m.exec(said) ?? [];
      if (found) resolve(JSON.parse(found));
    });
    child.once("exit", (code) => reject(new Error(`the second daemon did not come up (${code}):\n${said}`)));
  });
  return { ...daemon, stop: async () => { child.stdin.end(); await ended; } };
}

let made = 0;
/** A chat in the folder `shop` that ended `minutes` ago with `reply`. Returns its file. */
export function chatOn({ sessions, scratch }, title, minutes, reply = `${title} is done.`) {
  const cwd = join(scratch, "shop"), id = `019ff500-0000-7000-0000-${String(++made).padStart(12, "0")}`;
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(sessions, "-shop"), { recursive: true });
  const file = join(sessions, "-shop", `2026-09-01T00-00-00-000Z_${id}.jsonl`);
  const at = (seconds) => new Date(Date.now() - minutes * 60_000 + seconds * 1_000).toISOString();
  writeFileSync(file, [
    { type: "session", version: 3, id, timestamp: at(-9), cwd, title },
    { type: "message", id: "a0000001", parentId: null, timestamp: at(-6), message: { role: "user", content: [{ type: "text", text: title }] } },
    { type: "message", id: "a0000002", parentId: "a0000001", timestamp: at(0), message: { role: "assistant", content: [{ type: "text", text: reply }], stopReason: "stop" } },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n");
  return file;
}
