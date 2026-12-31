// How much memory there is for more processes, and what a test takes of it: that is what limits how many run at a time.

import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { freemem } from "node:os";
import { dirname } from "node:path";

const number = (path) => {
  try { return Number(readFileSync(path, "utf8")); } catch { return NaN; }
};

/** Bytes a new process here can have: the machine's, or what is left to a control group this is in. */
export function memoryFree() {
  let free = freemem();
  try {
    free = Number(/^MemAvailable:\s+(\d+)/m.exec(readFileSync("/proc/meminfo", "utf8"))[1]) * 1024;
    // Every group up the tree limits those in it. Above `memory.high` nothing is
    // killed, but everybody in the group is slowed until it is back below:
    // agents that share one all stood still for minutes, and suites timed out.
    for (let path = /^0::(.*)$/m.exec(readFileSync("/proc/self/cgroup", "utf8"))[1]; path !== "/"; path = dirname(path)) {
      const group = `/sys/fs/cgroup${path}`;
      const cache = Number(/^inactive_file (\d+)$/m.exec(readFileSync(`${group}/memory.stat`, "utf8"))[1]);
      for (const limit of ["memory.max", "memory.high"]) {
        // Half of the cache: the rest is programs that would only have to be read again.
        const left = number(`${group}/${limit}`) - number(`${group}/memory.current`) + cache / 2;
        if (!Number.isNaN(left)) free = Math.min(free, left);
      }
    }
  } catch { /* no control groups here */ }
  return Math.max(0, free);
}

/** Left alone. Tests that ran into the limit stood still for seconds, and measured that. */
const RESERVE = 1e9;
const rooms = new Set();
let measured = 0;

/** What the running tests have taken so far. Asking costs 20 ms, so not more than twice a second. */
function measure() {
  if (Date.now() - measured < 500) return;
  const taken = memoryOf([...rooms].map(({ pid }) => pid).filter(Boolean));
  for (const room of rooms) {
    room.taken = taken.get(room.pid) ?? 0;
    room.fullest = Math.max(room.fullest, room.taken);
  }
  measured = Date.now();
}
setInterval(() => { if (rooms.size) measure(); }, 1_000).unref();

// Only managed Linux jobs have a broker. Use its installed path, never an
// executable from a checkout. Other machines keep the local policy below.
const broker = "/usr/local/bin/mach-perf";
const shared = process.platform === "linux" && process.env.MACH_PERF_NO_MEMORY === undefined &&
  (process.env.MACH_PERF_AGENT === "1" || process.env.MACH_PERF_IN_JOB === "1" ||
    process.env.MACH_PERF_TEST_MEMORY === "1") && existsSync(broker);
let waiting = Promise.resolve();
let lost;

/** One live promise while stdin stays open. A crashed runner closes every pipe. */
function reserve(bytes) {
  if (lost) throw lost;
  return new Promise((resolve, reject) => {
    const child = spawn(broker, ["memory", "hold", String(bytes)], { stdio: ["pipe", "pipe", "inherit"] });
    let reply = "", released = false, granted = false;
    const leave = () => {
      released = true;
      child.stdin.destroy();
    };
    const fail = (error) => {
      if (released) return;
      leave();
      if (!granted) reject(error);
      else {
        // Do not kill a running suite, but do not start more unaccounted work.
        lost = error;
        console.error(error.message);
      }
    };
    child.once("error", fail);
    child.stdin.once("error", fail);
    child.stdout.once("error", fail);
    child.once("close", () => fail(new Error("Memory reservation ended before release")));
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      reply += chunk;
      if (!"READY\n".startsWith(reply)) return fail(new Error("Invalid memory reservation reply"));
      if (reply === "READY\n") {
        granted = true;
        resolve(leave);
      }
    });
  });
}

/**
 * Wait until there is memory for a test that comes to take `bytes`. Only the
 * local fallback makes an exception for a runner's first test.
 *
 * What the others have not taken yet is spoken for, however long they need for
 * it. It was once taken for theirs after two seconds: on a machine that had
 * begun to swap they needed ten, more were let in on top, and nothing moved for
 * a quarter of an hour.
 *
 * @returns {Promise<{ pid?: number, fullest: number, leave: () => void }>} set
 *   `pid` to the process, whose children count as well; `fullest` is the most it took
 */
export async function takeRoom(bytes) {
  const spokenFor = () => {
    measure();
    return [...rooms].reduce((sum, room) => sum + Math.max(0, room.bytes - room.taken), 0);
  };
  let release;
  if (shared) {
    // At most one waiter per runner, however many CPU slots it can use.
    const estimate = Number.isSafeInteger(bytes) && bytes > 0 ? bytes : 1.1e9;
    const next = waiting.then(() => reserve(estimate));
    waiting = next.then(() => {}, () => {});
    release = await next;
  } else {
    while (rooms.size && memoryFree() < RESERVE + bytes + spokenFor()) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const room = { bytes, pid: undefined, taken: 0, fullest: 0, leave: () => { if (rooms.delete(room)) release?.(); } };
  rooms.add(room);
  return room;
}

/**
 * What each of `roots` takes together with all it started, in bytes: the memory
 * that nothing but swapping can take back. Empty where there is no /proc.
 *
 * @param {Iterable<number>} roots process ids
 * @returns {Map<number, number>}
 */
export function memoryOf(roots) {
  const children = new Map(), sums = new Map();
  let pids = [];
  try { pids = readdirSync("/proc").filter((name) => /^\d+$/.test(name)); } catch { return sums; }
  for (const pid of pids) {
    try {
      const parent = Number(/^\d+ \(.*\) \S (\d+)/s.exec(readFileSync(`/proc/${pid}/stat`, "utf8"))[1]);
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(Number(pid));
    } catch { /* gone */ }
  }
  /** Chromium's processes share much of theirs: each counts for its part. */
  const own = (pid) => {
    try {
      const rollup = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
      return ["Pss_Anon", "Pss_Shmem"].reduce((total, name) => total + Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(rollup)[1]) * 1024, 0);
    } catch { return 0; }
  };
  const sum = (pid) => (children.get(pid) ?? []).reduce((total, child) => total + sum(child), own(pid));
  for (const pid of roots) sums.set(pid, sum(pid));
  return sums;
}
