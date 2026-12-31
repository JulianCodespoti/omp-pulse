import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { bundleDomFixture, createDomFixture, root } from "./support/react-dom.mjs";

const require = createRequire(resolve(root, "web/package.json"));
const code = await bundleDomFixture(`
import { createElement as h, act } from ${JSON.stringify(require.resolve("react"))};
import { createRoot } from ${JSON.stringify(require.resolve("react-dom/client"))};
import { WorkFold } from ${JSON.stringify(resolve(root, "web/src/app/parts/WorkFold.tsx"))};
import { resetStretchStates, tokenizeCommand } from ${JSON.stringify(resolve(root, "web/src/app/parts/work-fold.ts"))};
import { setAppearance } from ${JSON.stringify(resolve(root, "web/src/platform/appearance.ts"))};
import { writePairingToken } from ${JSON.stringify(resolve(root, "web/src/platform/browser-storage.ts"))};
import { resourceKeys, seedResource } from ${JSON.stringify(resolve(root, "web/src/runtime/resource-cache.ts"))};
function confirmDraft() {
  const token = "test-token-1";
  writePairingToken(token);
  seedResource(token, resourceKeys.directorDrafts(), { drafts: [
    { id: "d1", session: "/sessions/payments.jsonl", text: "Ship it", open: true, at: 1, rules: [] },
  ] });
  seedResource(token, resourceKeys.directorMemory(), { rules: [], changes: [] });
}
window.fixture = { act, resetStretchStates, setAppearance, tokenizeCommand, confirmDraft, mount(props) {
  const r = createRoot(document.getElementById("root"));
  const render = (next) => r.render(h(WorkFold, next));
  render(props);
  return { update: render, unmount: () => r.unmount() };
} };
`);

const read = (id, state, start, end, output = "file contents\n") => ({
  kind: "tool", callId: id, name: "read", args: { path: `src/${id}.ts` }, state, output, startedAt: start, endedAt: end,
});
const bash = (id, command, state, start, end, output = "ok\n") => ({
  kind: "tool", callId: id, name: "bash", args: { command }, state, output, startedAt: start, endedAt: end,
});
const edit = (id, path, added, removed, start, end) => ({
  kind: "tool", callId: id, name: "edit", args: { path }, state: "ok", output: "",
  edits: [{ path, added, removed, diff: `@@ -1 +1 @@\n-old\n+new\n` }],
  startedAt: start, endedAt: end,
});
const message = (parts, id = "m1") => ({ id, role: "assistant", text: "", parts, createdAt: new Date(1_000_000) });

async function fixture(t, props, { confirmDraft = false, ...prefs } = {}) {
  const dom = createDomFixture(code), w = dom.window, { act } = w.fixture;
  w.fixture.resetStretchStates();
  w.fixture.setAppearance({ foldWork: true, ...prefs });
  if (confirmDraft) w.fixture.confirmDraft();
  let mounted;
  await act(async () => { mounted = w.fixture.mount(props); });
  t.after(async () => { try { await act(async () => mounted.unmount()); } finally { dom.close(); } });
  const q = (s) => w.document.querySelector(s);
  const all = (s) => [...w.document.querySelectorAll(s)];
  return {
    w, act, q, all,
    update: (next) => act(async () => mounted.update(next)),
    click: (sel) => act(async () => { const el = q(sel); assert.ok(el, `missing ${sel}`); el.click(); }),
  };
}

test("live work fold opens fluidly inline with full unobstructed thinking, toggles while live, and collapses smoothly on settle", async (t) => {
  const started = Date.now() - 12_000;
  // The call carries an intent, so its thought keeps a row of its own (a bare call would take the thought as its title).
  const liveMsg = message([
    { kind: "thinking", text: "checking retry behaviour" },
    { ...bash("b1", "cargo test --release", "running", started, undefined, "running 4 tests\ntest ok\n"), intent: "Running the retry tests" },
  ]);
  const f = await fixture(t, { stretchKey: "run:m1", messages: [liveMsg], live: true, toolsLive: true });

  // Open fluidly inline while live with calm header, full unobstructed thinking, and live bash tail — no drawer!
  assert.equal(f.q('[data-testid="turn-work"]').dataset.open, "true");
  assert.equal(f.q('[data-testid="turn-work-title"]').getAttribute("aria-expanded"), "true");
  assert.match(f.q('[data-testid="turn-work-title"]').textContent, /Running the retry tests/);
  assert.doesNotMatch(f.q('[data-testid="turn-work-title"]').textContent, /cargo test --release/, "raw bash script stays out of outer header");
  assert.equal(f.q('[data-testid="thought"][data-live="true"] [data-testid="thought-text"]').textContent, "checking retry behaviour");
  assert.equal(f.q('[data-testid="thought-text"]').className.includes("max-h-"), false, "live thinking is never clipped");
  assert.ok(f.q('[data-testid="live-tool-output"]'), "active running bash streams live tail");
  assert.equal(f.q('[data-testid="work-activity-sheet"]') === null, true, "no drawer popup");

  // Tapping the header while LIVE collapses it cleanly inline!
  await f.click('[data-testid="turn-work-title"]');
  assert.equal(f.q('[data-testid="turn-work"]').dataset.open, "false");
  assert.equal(f.q('[data-testid="work-steps"]') === null, true);

  // Tapping again while LIVE re-expands it inline!
  await f.click('[data-testid="turn-work-title"]');
  assert.equal(f.q('[data-testid="turn-work"]').dataset.open, "true");
  assert.ok(f.q('[data-testid="work-steps"]'));

  // Settling automatically collapses to the quiet "Worked for 12s" line
  const settledMsg = message([
    { kind: "thinking", text: "checking retry behaviour" },
    { ...bash("b1", "cargo test --release", "ok", started, started + 12_000, "test result: ok.\n"), intent: "Running the retry tests" },
  ]);
  await f.update({ stretchKey: "run:m1", messages: [settledMsg], live: false, toolsLive: false });
  assert.equal(f.q('[data-testid="turn-work"]').dataset.open, "false");
  assert.equal(f.q('[data-testid="work-steps"]') === null, true);
  assert.equal(f.q('[data-testid="turn-work-title"]').textContent, "Worked for 12s");

  // Tapping the settled header glides steps open inline (no drawer), and tapping a tool expands ToolDetail inline.
  await f.click('[data-testid="turn-work-title"]');
  assert.equal(f.q('[data-testid="turn-work"]').dataset.open, "true");
  await f.click('[data-testid="tool-row"]');
  assert.ok(f.q('[data-testid="work-step-detail"] [data-testid="tool-detail"]'), "tool expands inline under its row");
  assert.equal(f.q('[data-testid="work-activity-sheet"]') === null, true, "never pops out a drawer");
  await f.click('[data-testid="tool-row"]');
  assert.equal(f.q('[data-testid="work-step-detail"]') === null, true, "second tap folds step detail");
});

test("a fold that is drawn already open does not play its opening again", async (t) => {
  const thought = { kind: "thinking", text: "If they shared one build, the rest would be quick." };
  const steps = [message([thought, read("a", "ok", 1_000_000, 1_001_000)])];
  const still = (f) => f.q(".fluid-collapse[data-open='true']").style.animation === "none";
  // The next step gives the group a new host: what was being read stays as it is.
  const live = await fixture(t, { stretchKey: "run:a", messages: [message([thought, read("a", "ok", 1_000_000, 1_001_000), { kind: "thinking", text: "The" }])], live: true });
  assert.equal(still(live), true);
  await live.click('[data-testid="turn-work-title"]');
  await live.click('[data-testid="turn-work-title"]');
  assert.equal(still(live), false, "a tap glides it open");
  const settled = await fixture(t, { stretchKey: "run:a", messages: steps, live: false });
  await settled.click('[data-testid="turn-work-title"]');
  assert.equal(still(settled), false);
  const begun = await fixture(t, { stretchKey: "run:b", messages: [message([{ kind: "thinking", text: "The suites" }])], live: true });
  assert.equal(still(begun), false, "a thought that has just begun glides in");
  const caughtUp = await fixture(t, { stretchKey: "run:c", messages: [message([{ kind: "thinking", text: thought.text.repeat(8) }])], live: true });
  assert.equal(still(caughtUp), true, "one that was written while the app was away does not");
});

test("another page of a run keeps the open command and offers the earlier steps", async (t) => {
  const calls = ["a", "b", "c", "d"].map((id, i) => message([read(id, "ok", 1000, 1010, `output ${id}`)], `message-${i}`));
  const page = (from, sessionPath = "one") => ({ stretchKey: `run:${calls[from].id}`, messages: calls.slice(from), live: false, sessionPath });
  const f = await fixture(t, page(2));
  await f.click('[data-testid="turn-work-title"]');
  await f.click('[data-testid="tool-row"]');
  assert.match(f.q('[data-testid="work-step-detail"]').textContent, /output c/);
  for (const from of [1, 0]) {
    await f.update(page(from));
    assert.match(f.q('[data-testid="work-step-detail"]')?.textContent ?? "", /output c/);
    assert.equal(f.all('[data-testid="tool-row"]').length, 2, "no new rows above the open result");
  }
  await f.click('[data-testid="work-more"]');
  assert.equal(f.all('[data-testid="tool-row"]').length, 4);
  assert.match(f.q('[data-testid="work-step-detail"]').textContent, /output c/);
  await f.update(page(0, "two"));
  assert.equal(f.q('[data-testid="turn-work-title"]').getAttribute("aria-expanded"), "false", "other chat with the same step IDs");
});

test("live fold caps visible tail to last 5 steps behind a +N overflow row that expands all steps on tap", async (t) => {
  const t0 = Date.now() - 20_000;
  const calls = Array.from({ length: 8 }, (_, i) =>
    i === 7
      ? bash(`c${i}`, `step-${i}`, "running", t0 + i * 1000, undefined, "streaming line\n")
      : read(`c${i}`, "ok", t0 + i * 1000, t0 + i * 1000 + 500),
  );
  const f = await fixture(t, { stretchKey: "run:tail", messages: [message(calls)], live: true, toolsLive: true });

  assert.equal(f.q('[data-testid="turn-work-title"]').getAttribute('aria-expanded'), 'false');
  await f.click('[data-testid="turn-work-title"]');
  assert.equal(f.all('[data-testid="work-step"]').length, 5, "shows last 5 steps while live");
  const more = f.q('[data-testid="work-more"]');
  assert.ok(more, "overflow row shown for the 3 earlier steps");
  assert.match(more.textContent, /\+3/);
  assert.equal(f.all('[data-testid="work-step"][data-now="true"]').length, 1);

  await f.click('[data-testid="work-more"]');
  assert.equal(f.all('[data-testid="work-step"]').length, 8, "tapping +3 reveals every step");
  assert.ok(f.q('[data-testid="work-less"]'));
});

test("diff stats sum onto the head and each edit step, and access dots mark writes vs execs", async (t) => {
  const t0 = 1_000_000;
  const msg = message([
    read("r1", "ok", t0, t0 + 500),
    edit("e1", "src/app.ts", 8, 2, t0 + 1000, t0 + 2000),
    bash("b1", "npm test", "ok", t0 + 2000, t0 + 5000),
  ]);
  const f = await fixture(t, { stretchKey: "run:diff", messages: [msg], live: false, toolsLive: false });
  assert.match(f.q('[data-testid="turn-work-title"]').textContent, /^Worked for 5s/);
  assert.match(f.q('[data-testid="turn-work-title"]').textContent, /\+8/);
  assert.match(f.q('[data-testid="turn-work-title"]').textContent, /−2/);

  await f.click('[data-testid="turn-work-title"]');
  const accesses = f.all('.work-ic').map((el) => el.dataset.access ?? null);
  assert.deepEqual(accesses, [null, "write", "execute"]);
});

test("live group with nothing in flight reads its elapsed summary without shimmer, and empty settled thought renders nothing", async (t) => {
  const now = Date.now();
  const done = await fixture(t, { stretchKey: "run:idle", messages: [message([read("r1", "ok", now - 12_000, now)])], live: true, toolsLive: true });
  assert.match(done.q('[data-testid="turn-work-title"]').textContent, /^Worked for 12s$/);
  assert.equal(done.q('[data-testid="turn-work-title"] [data-shimmer]') === null, true);

  const empty = await fixture(t, { stretchKey: "run:empty", messages: [message([{ kind: "thinking", text: "   " }])], live: false, toolsLive: false });
  assert.equal(empty.q('[data-testid="turn-work"]') === null, true);
});

test("single-thought fold opens directly in one tap without a nested Thought toggle, and single redacted thought is non-expandable", async (t) => {
  const t0 = 1_000_000;
  const f = await fixture(t, {
    stretchKey: "run:one-thought",
    messages: [message([{ kind: "thinking", text: "Only one thought in this turn." }])],
    summary: { startedAt: t0, endedAt: t0 + 6_000 },
    live: false,
    toolsLive: false,
  });
  assert.equal(f.q('[data-testid="turn-work-title"]').textContent, "Thought for 6s");
  assert.equal(f.q('[data-testid="thought-text"]') === null, true);

  await f.click('[data-testid="turn-work-title"]');
  assert.equal(f.q('[data-testid="thought-text"]').textContent, "Only one thought in this turn.");
  assert.equal(f.q('[data-testid="thought-toggle"]') === null, true, "never nests Thought for Xs inside Thought for Xs");

  const redacted = await fixture(t, {
    stretchKey: "run:redacted",
    messages: [message([{ kind: "thinking", text: "", redacted: true }])],
    live: false,
    toolsLive: false,
  });
  const title = redacted.q('[data-testid="turn-work-title"]');
  assert.equal(title.tagName, "SPAN", "single redacted thought is not a dead disclosure button");
  assert.match(title.textContent, /Reasoning hidden/);
});

test("tokenizeCommand splits program, flags, strings, env vars and shell operators like Tern", (t) => {
  const dom = createDomFixture(code);
  t.after(() => dom.close());
  const tokens = dom.window.fixture.tokenizeCommand(`FOO=1 cargo test --release "foo bar" && echo $HOME`);
  const pairs = Array.from(tokens).filter((tk) => tk.text.trim()).map((tk) => [tk.kind, tk.text]);
  assert.deepEqual(pairs, [
    ["var", "FOO=1"],
    ["cmd", "cargo"],
    ["plain", "test"],
    ["flag", "--release"],
    ["str", '"foo bar"'],
    ["op", "&&"],
    ["cmd", "echo"],
    ["var", "$HOME"],
  ]);
});

test('a settled turn with a separate edit summary only counts changes on the review row', async t => {
  const start = 1_000_000;
  const msg = message([edit('e1', 'src/app.ts', 8, 2, start, start + 5000)]);
  const f = await fixture(t, { stretchKey: 'recorded-edits', messages: [msg], live: false, toolsLive: false, hasEditSummary: true });
  assert.doesNotMatch(f.q('[data-testid="turn-work-title"]').textContent, /\+8/);
  await f.click('[data-testid="turn-work-title"]');
  assert.match(f.q('[data-testid="work-step"]').textContent, /\+8/);
});

const draft = { kind: "tool", callId: "d1", name: "pulse_draft_message", args: { message: "Ship it" }, state: "ok",
  output: 'Shown to the user as draft d1 for "Payments". Not sent.\npath: /sessions/payments.jsonl' };

test("a transcript receipt alone cannot revive a Director draft", async (t) => {
  const f = await fixture(t, { stretchKey: "run:m1", live: false, messages: [message([draft])] });
  assert.equal(f.q('[data-testid="director-draft-text"]').textContent, "Ship it");
  assert.equal(f.q('[data-testid="director-draft-send"]'), null);
});

test("Director's draft is offered once, whether the work is open or folded", async (t) => {
  const f = await fixture(t, { stretchKey: "run:m1", live: true, toolsLive: true,
    messages: [message([{ kind: "thinking", text: "one message is enough" }, draft])] }, { confirmDraft: true });
  assert.equal(f.q('[data-testid="turn-work"]').dataset.open, "true");
  assert.ok(f.q('[data-testid="work-steps"]'));
  assert.equal(f.all('[data-testid="director-draft-send"]').length, 1);
  await f.click('[data-testid="turn-work-title"]');
  assert.equal(f.all('[data-testid="director-draft-send"]').length, 1);
});

test('a folded Director thought opens in one tap and does not count inline cards or offer a second Send', async t => {
  const thought = { kind: 'thinking', text: 'one message is enough' };
  const props = parts => ({ stretchKey: 'run:m1', live: false, messages: [message(parts)] });
  const f = await fixture(t, props([thought, draft]), { confirmDraft: true });
  assert.match(f.q('[data-testid="turn-work-title"]').textContent, /Thought/);
  await f.click('[data-testid="turn-work-title"]');
  assert.match(f.q('[data-testid="thought-text"]').textContent, /one message/);
  assert.equal(f.all('[data-testid="director-draft-send"]').length, 1);
  await f.update(props([{ ...thought, redacted: true, text: '' }, draft]));
  assert.equal(f.q('[data-testid="turn-work-title"]').textContent, 'Reasoning hidden');
  assert.equal(f.q('[data-testid="work-steps"]'), null);
  assert.equal(f.all('[data-testid="director-draft-send"]').length, 1);
});
