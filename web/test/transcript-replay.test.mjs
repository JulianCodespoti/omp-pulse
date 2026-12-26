// Does the chat show the conversation omp had, whatever the link did to it?
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { calm, print, run, schedule, shrink } from "./support/replay/replay.mjs";

/** Schedules that broke the chat while each source of rows was merged on its own, one of each kind, cut to the shortest found. */
const schedules = JSON.parse(readFileSync(new URL("./fixtures/replay-schedules.json", import.meta.url), "utf8"));

const promises = {
  order: "rows stay in the order omp wrote them",
  twice: "a reply is shown once",
  "call-twice": "a tool call is shown once",
  gone: "nothing leaves the screen on its own",
  reload: "rows out of sight are let go only by the window",
  place: "the row being read stays",
  "stuck-send": "a saved prompt stays settled even if this phone missed its page",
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
    const broken = await run(calm(seed));
    assert.equal(broken, null, `good link, seed ${seed}: ${broken?.message}`);
  }
});

test("a link that delays, drops, repeats and overtakes shows the same conversation", async () => {
  for (let seed = 1; seed <= 80; seed++) {
    const broken = await run(schedule(seed));
    assert.equal(broken, null, `bad link, seed ${seed}: ${broken?.message}`);
  }
});

test("a phone that was away while omp wrote hundreds of lines shows the same conversation", async () => {
  for (let seed = 1; seed <= 20; seed++) {
    const broken = await run(schedule(seed, true));
    assert.equal(broken, null, `long absence, seed ${seed}: ${broken?.message}`);
  }
});

// Both the desktop and child miss more than a thousand lines. The end
// of a partial read cannot let a concurrent recovery skip the rest.
for (const seed of [744, 4248]) {
  test(`a resync during a long read keeps the messages either side of the cursor (seed ${seed})`, async () => {
    const broken = await run(schedule(seed, true));
    assert.equal(broken, null, broken?.message);
  });
}

/**
 * A chat of 160 lines is read, left, and opened again after omp went on for `steps` tool calls of three lines each.
 * Its newest 20 lines draw five to seven rows, fewer than the phone saved. Then `back` happens. What the chat holds
 * after each step of that visit, and the lines it asked for.
 */
async function reopened(steps, back) {
  const visits = [], reads = [];
  const broken = await run({
    profile: { provider: 0, owner: "child", window: 200, queue: 64, steady: true },
    ops: [["past", 0.3, 0], ["past", 0.5, 20], ["past", 0.7, 0], ["past", 0.2, 12], ["past", 0.4, 20], ["open"], ["flow"], ["flow"], ["leave"],
      ["past", 0.4, steps], ["open"], ...back],
  }, {
    log: (what, body) => {
      if (what.startsWith("/api/history")) reads.push(...JSON.parse(body).entries.flatMap((entry) => entry.id ?? []));
    },
    trace: ([kind], { phone: { visit, store }, omp }) => {
      const { messages, evictedBottom } = store.getState();
      if (kind === "leave") reads.length = 0;
      if (visit === 2) visits.push({ rows: messages.map((message) => message.sourceEntryId), below: evictedBottom, newest: omp.truth().at(-1).uid, read: reads.length });
    },
  });
  assert.equal(broken, null, broken?.message);
  return { saved: visits[0].rows, visits, reads: reads.slice(0, visits.at(-1).read) };
}

const settled = [["flow"], ["flow"], ["flow"]];
for (const [when, back] of [["before the page is there", [["scroll", -400], ["wire", 3]]], ["just after", [["wire", 3], ["flow"], ["scroll", -400]]]])
  test(`a chat opened again on a short page keeps the rows it saved, and reads none of them again: scrolled ${when}`, async () => {
    const { saved, visits, reads } = await reopened(3, [...back, ...settled]);
    assert.ok(saved.length >= 18, `the phone saved ${saved.length} rows`);
    for (const { rows } of visits) assert.deepEqual(rows.filter((id) => saved.includes(id)), saved);
    assert.deepEqual(reads.filter((id) => saved.includes(id)), [], "read again");
    assert.equal(new Set(reads).size, reads.length, "no line is read twice");
    assert.equal(visits.at(-1).rows.at(-1), visits.at(-1).newest);
    assert.ok(reads.length > 0, "the scroll read on above them");
  });

test("a chat opened again far on keeps the rows a reader has started to scroll, and says that newer ones follow", async () => {
  // The page is there and touches none of them; what lies between is on its way.
  const { saved, visits, reads } = await reopened(100, [["wire", 3], ["scroll", -400], ...settled]);
  for (const { rows } of visits) assert.deepEqual(rows.filter((id) => saved.includes(id)), saved);
  assert.ok(visits.at(-1).below > 0);
  assert.deepEqual(reads.filter((id) => saved.includes(id)), [], "read again");
});

test("a chat opened again far on shows its end to a reader who waits there", async () => {
  const { visits } = await reopened(100, [["wire", 3], ["flow"]]);
  const { rows, below, newest } = visits.at(-1);
  assert.equal(below, 0);
  assert.equal(rows.at(-1), newest);
});

for (const end of ["crash", "restart"]) for (const cold of [false, true])
  test(`a saved prompt stays settled after ${end}, beyond the first page on ${cold ? "app restart" : "reopening"}`, async () => {
    for (const provider of [0, 2]) {
      let seen = false, last;
      const broken = await run({
        profile: { provider, owner: "child", window: 200, queue: 64, steady: true },
        ops: [["past", 0.3, 0], ["finish", 0.3], ["open"], ["flow"], ["flow"], ["send", 0.9, 0.5], ["flow"], ["omp", 0.3], ["omp", 0.3], ["flow"],
          ...Array.from({ length: 8 }, (_, i) => ["omp", (i * 0.37) % 0.93]), ["flow"], [end], ["flow"], ["wait", 1500], ["flow"], ["leave"],
          ...cold ? [["boot", 1]] : [], ["past", 0.9, 70], ["open"], ["flow"], ["wait", 300], ["flow"]],
      }, {
        trace: ([step], { phone }) => {
          if (step !== "flow") return;
          const { messages, pending, outbox: [sent] } = phone.shown();
          if (!sent) return;
          const held = messages.some((row) => row.sourceEntryId && phone.identify(row)?.command === sent.commandId);
          if (phone.visit === 1 && held) seen = true;
          last = { held, visit: phone.visit, status: sent.receipt?.code, pending: pending.map((entry) => entry.text) };
        },
      });
      assert.equal(broken, null, broken?.message);
      assert.equal(seen, true, "the phone actually showed the saved row");
      assert.deepEqual(last, { held: false, visit: 2, status: end === "crash" ? "agent_interrupted" : "agent_accepted_outcome_untracked", pending: [] });
    }
  });

test("the replay keeps the timestamp of a forwarded receipt across a second restart", async () => {
  const receipts = [];
  const broken = await run({
    profile: { provider: 1, owner: "child", window: 100, queue: 6, steady: true },
    ops: [["open"], ["flow"], ["send", 0.5, 0.4], ["flow"], ["flow"], ["restart"], ["flow"], ["restart"]],
  }, {
    trace: ([kind], { omp, phone }) => {
      if (kind === "restart") receipts.push(omp.progress(phone.shown().outbox[0].commandId));
    },
  });
  assert.equal(broken, null, broken?.message);
  assert.equal(receipts[0].code, "agent_accepted_outcome_untracked");
  assert.deepEqual(receipts[1], receipts[0], "CommandLedger::open_after skips terminal receipts");
});

test("the replay catches a missing first prompt when there is no earlier page", async () => {
  const broken = await run({
    profile: { provider: 2, owner: "bridge", window: 200, queue: 16, steady: false },
    ops: [["past", 0.5, 3], ["open"]],
  }, {
    trace: ([kind], { omp }) => {
      if (kind !== "past") return;
      // Leave the prompt in the conversation, but lose its line on the way to the phone.
      const first = omp.truth()[0].uid;
      omp.lines = omp.lines.filter(({ entry }) => entry.id !== first);
    },
  });
  assert.equal(broken?.code, "top", broken?.message);
});

for (const { code, seed, profile, ops } of schedules)
  test(`${promises[code]} (seed ${seed})`, async () => {
    const broken = await run({ profile, ops });
    assert.equal(broken, null, broken?.message);
  });

// PULSE_REPLAY_SEEDS=20000 searches that many schedules, from PULSE_REPLAY_FROM.
const seeds = Number(process.env.PULSE_REPLAY_SEEDS ?? 0), from = Number(process.env.PULSE_REPLAY_FROM ?? 1);
test("more links than a normal run has time for", { skip: seeds === 0 && "set PULSE_REPLAY_SEEDS to search" }, async () => {
  for (let seed = from; seed < from + seeds; seed++) {
    const plan = schedule(seed), broken = await run(plan);
    if (broken) assert.fail(`seed ${seed}: ${broken.message}\n${print(await shrink(plan, broken.code))}`);
  }
});
