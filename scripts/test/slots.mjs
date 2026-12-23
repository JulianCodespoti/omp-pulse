// How many tests run at a time, on this machine and not only in this run.
//
// Two agents each testing a change used to share one lock and wait for each
// other's whole run: four hours of December went into that queue. A slot is for
// one browser suite or one unit test file, so runs interleave, and the machine
// is as full with three of them as with one.
//
// A slot is a loopback port that is listened on. The kernel frees it with the
// process, however that ended, and it works the same on Linux and macOS.

import { createServer } from "node:net";
import { availableParallelism } from "node:os";
import { takeRoom } from "./memory.mjs";

/** Below the ports the kernel hands out by itself, and nobody's by registration. */
const FIRST_PORT = 17_641;

export const capacity = () => availableParallelism();

const listen = (port) => new Promise((resolve) => {
  const server = createServer((socket) => socket.destroy());
  server.once("error", () => resolve(null));
  server.listen({ port, host: "127.0.0.1", exclusive: true }, () => resolve(server));
});

/**
 * Wait for `count` slots, and for the `bytes` of memory that the test takes.
 *
 * @returns {ReturnType<typeof takeRoom>} `leave` gives the slots back as well
 */
export async function takeSlots({ bytes, count = 1 }) {
  const room = await takeRoom(bytes);
  const held = [];
  const release = () => { for (const server of held.splice(0)) server.close(); };
  for (;;) {
    for (let i = 0; i < capacity() && held.length < count; i++) {
      const server = await listen(FIRST_PORT + i);
      if (server) held.push(server);
    }
    if (held.length >= count) {
      const { leave } = room;
      room.leave = () => { release(); leave(); };
      return room;
    }
    // Two that each want all of them must not sit on half of them each.
    release();
    await new Promise((resolve) => setTimeout(resolve, 50 + Math.random() * 100));
  }
}
