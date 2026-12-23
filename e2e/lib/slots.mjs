// How many suites run at a time, on this machine and not only in this run.
//
// Two agents each testing a change used to share one lock and wait for each
// other's whole run: four hours of December went into that queue. A slot is for
// one suite, so two runs interleave and the machine is as full as with one.
//
// A slot is a loopback port that is listened on. The kernel frees it with the
// process, however that ended, and it works the same on Linux and macOS.

import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { availableParallelism, freemem } from "node:os";

/** Below the ports the kernel hands out by itself, and nobody's by registration. */
const FIRST_PORT = 17_641;
/** What a suite takes at its fullest: Chromium, a real omp or two, the daemon. Measured: 0.9 GB. */
const SUITE_BYTES = 1.1e9;

const number = (path) => {
  try { return Number(readFileSync(path, "utf8")); } catch { return NaN; }
};

/** Memory a new process here can have: the machine's, or what is left to the control group this runs in. */
function memoryFree() {
  let free = freemem();
  try {
    free = Number(/^MemAvailable:\s+(\d+)/m.exec(readFileSync("/proc/meminfo", "utf8"))[1]) * 1024;
    const group = `/sys/fs/cgroup${/^0::(.*)$/m.exec(readFileSync("/proc/self/cgroup", "utf8"))[1]}`;
    const cache = Number(/^inactive_file (\d+)$/m.exec(readFileSync(`${group}/memory.stat`, "utf8"))[1]);
    const left = number(`${group}/memory.max`) - number(`${group}/memory.current`) + cache;
    if (left > 0) free = Math.min(free, left);
  } catch { /* no control groups here */ }
  return free;
}

export const capacity = () => availableParallelism();

/** As many suites as fit, at least one. */
export const jobsThatFit = () => Math.max(1, Math.min(capacity(), Math.floor(memoryFree() / SUITE_BYTES)));

const listen = (port) => new Promise((resolve) => {
  const server = createServer((socket) => socket.destroy());
  server.once("error", () => resolve(null));
  server.listen({ port, host: "127.0.0.1", exclusive: true }, () => resolve(server));
});

/**
 * Wait for `count` slots of the machine.
 *
 * @returns {Promise<() => void>} gives them back
 */
export async function takeSlots(count = 1) {
  const held = [];
  const release = () => { for (const server of held.splice(0)) server.close(); };
  for (;;) {
    for (let i = 0; i < capacity() && held.length < count; i++) {
      const server = await listen(FIRST_PORT + i);
      if (server) held.push(server);
    }
    if (held.length >= count) return release;
    // Two that each want all of them must not sit on half of them each.
    release();
    await new Promise((resolve) => setTimeout(resolve, 100 + Math.random() * 200));
  }
}
