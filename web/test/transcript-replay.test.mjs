// Does the chat show the conversation omp had, whatever the link did to it?
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { calm, print, run, schedule, shrink } from "./support/replay/replay.mjs";

/** Schedules that break the chat today, one of each kind, cut to the shortest found. */
const known = JSON.parse(readFileSync(new URL("./support/replay/known.json", import.meta.url), "utf8"));

const promises = {
  order: "rows stay in the order omp wrote them",
  twice: "a reply is shown once",
  "call-twice": "a tool call is shown once",
  gone: "nothing leaves the screen on its own",
  reload: "rows out of sight are let go only by the window",
  place: "the row being read stays",
  "lost-send": "a message sent from the phone stays until omp has it",
  hole: "nothing is missing between two rows",
  behind: "the newest row arrives",
  empty: "a chat with rows shows some",
  top: "a chat that says it starts here does",
  endless: "both ends of the chat can be reached",
  ghost: "a reply omp took back goes away",
  shorter: "a reply never loses text",
  text: "a reply reads as omp wrote it",
  parts: "a reply shows the calls omp made, in their final state",
  outcome: "a failed reply says so",
  slot: "no two rows share a key",
  working: "the chat knows whether omp is working",
  "stray-live-tool": "a running tool is shown inside its own reply",
  "stray-entry": "a hidden desktop reply keeps its identity",
};

test("a link that loses nothing shows every conversation whole and in order", async () => {
  for (let seed = 1; seed <= 40; seed++) {
    const found = await run(calm(seed), { survey: true });
    // A refused reply stays on screen whatever the link; it has its own test below.
    found.delete("ghost");
    assert.deepEqual([...found], [], `good link, seed ${seed}`);
  }
});

for (const { code, seed, profile, ops } of known)
  test(`${promises[code] ?? code} (seed ${seed})`, { todo: "breaks today" }, async () => {
    const broken = await run({ profile, ops });
    assert.equal(broken, null, broken?.message);
  });

// PULSE_REPLAY_SEEDS=20000 searches that many schedules, from PULSE_REPLAY_FROM.
const seeds = Number(process.env.PULSE_REPLAY_SEEDS ?? 0), from = Number(process.env.PULSE_REPLAY_FROM ?? 1);
test("any link shows the same conversation", { skip: seeds === 0 && "set PULSE_REPLAY_SEEDS to search" }, async () => {
  for (let seed = from; seed < from + seeds; seed++) {
    const plan = schedule(seed), broken = await run(plan);
    if (broken) assert.fail(`seed ${seed}: ${broken.message}\n${print(await shrink(plan, broken.code))}`);
  }
});
