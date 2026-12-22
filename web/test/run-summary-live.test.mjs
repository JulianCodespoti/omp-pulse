import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { firstErrorLine } from "../src/app/parts/tool-summary.ts";
import { bundleDomFixture, createDomFixture, root } from "./support/react-dom.mjs";

const require = createRequire(resolve(root, "web/package.json"));
const code = await bundleDomFixture(`
  import { createElement, act } from ${JSON.stringify(require.resolve("react"))};
  import { createRoot } from ${JSON.stringify(require.resolve("react-dom/client"))};
  import { WorkFold } from ${JSON.stringify(resolve(root, "web/src/app/parts/WorkFold.tsx"))};
  import { resetStretchStates } from ${JSON.stringify(resolve(root, "web/src/app/parts/work-fold.ts"))};
  window.fixture = { act, resetStretchStates, mount: (props) => {
    const r = createRoot(document.getElementById('root'));
    r.render(createElement(WorkFold, { ...props, onOtherQuestion() {} })); return r;
  } };
`, [{ name: "presentation-boundaries", resolveId(id, importer) {
  if (importer?.endsWith("/WorkFold.tsx") && ["./ImagePart", "./QuickReplies"].includes(id)) return "\0" + id.slice(2);
  return null;
}, load(id) {
  const react = `import {createElement as h} from ${JSON.stringify(require.resolve("react"))};`;
  if (id === "\0ImagePart") return react + `export const ImagePart = () => null;`;
  if (id === "\0QuickReplies") return react + `export const QuickReplies = () => null;`;
  return null;
} }]);

const NOW = 1_800_000_000_000;
let nextCall = 0;
const tool = (name, args, state = "ok", extras = {}) => ({ kind: "tool", callId: `c${nextCall++}`, name, args, state, ...extras });
const message = (parts, id = "m1") => ({ id, role: "assistant", text: "", parts });

async function mount(t, props) {
  const dom = createDomFixture(code), w = dom.window, { act } = w.fixture;
  w.fixture.resetStretchStates();
  let r;
  await act(async () => { r = w.fixture.mount({ live: !!props.toolsLive, ...props }); });
  t.after(async () => { try { await act(async () => r.unmount()); assert.deepEqual(dom.blocked, []); } finally { dom.close(); } });
  const q = id => w.document.querySelector(`[data-testid="${id}"]`);
  const click = el => act(async () => { el.click(); await Promise.resolve(); });
  return {
    w, q, click,
    label: () => q("turn-work-title")?.textContent,
    remount: async next => {
      w.fixture.resetStretchStates();
      await act(async () => r.unmount());
      await act(async () => { r = w.fixture.mount({ live: !!next.toolsLive, ...next }); });
    },
  };
}

const read = (path, state = "ok", extras) => tool("read", { path }, state, extras);
const bash = (command, state = "ok", extras) => tool("bash", { command }, state, extras);

test("MCP tools and xd:// device writes read as actions, never as file edits", async t => {
  const f = await mount(t, {
    toolsLive: false,
    messages: [message([tool("write", { path: "xd://mcp__phone_act", content: "{}" }), tool("mcp__phone_observe", {}), tool("edit", { path: "src/a.rs" })])],
  });
  assert.equal(f.label(), "3 steps");
  await f.click(f.q("turn-work-title"));
  assert.equal(f.q("work-steps").querySelectorAll('[data-testid="tool-row"]').length, 3);
});

test("a finished run shows its calm step count and opens every step inline on tap", async t => {
  const f = await mount(t, {
    toolsLive: false,
    messages: [message([
      read("/repo/src/http.rs"), read("/repo/src/ws.rs"), read("/repo/src/types.rs"), read("/repo/src/http.rs:1-40"),
      bash("cargo test"),
      tool("grep", { pattern: "fooBar" }), tool("edit", { path: "src/a.rs" }), tool("edit", { path: "src/b.rs" }), tool("edit", { path: "src/c.rs" }),
    ])],
  });
  assert.equal(f.label(), "9 steps");
  await f.click(f.q("turn-work-title"));
  assert.equal(f.q("work-steps").querySelectorAll('[data-testid="tool-row"]').length, 9);
});

test("a plan edit and unnamed tools are counted cleanly", async t => {
  const long = "cargo test --release --all-features --workspace -- --nocapture --test-threads=1";
  const f = await mount(t, { toolsLive: false, messages: [message([
    tool("read", {}), tool("read", {}), bash(long), tool("todo", {}), tool("todo", {}), tool("lsp", {}), tool("lsp", {}),
  ])] });
  assert.equal(f.label(), "7 steps");
});

test("a finished run is one quiet line that opens inline, and a stale running call reads interrupted", async t => {
  const finished = [message([read("src/a.rs", "ok", { startedAt: NOW - 9_000, endedAt: NOW - 8_000 }), bash("ls", "ok", { startedAt: NOW - 5_000, endedAt: NOW - 4_000 })])];
  const f = await mount(t, { toolsLive: false, messages: finished });
  assert.equal(f.label(), "Worked for 5s");
  assert.equal(f.q("work-steps") === null, true, "folded until tapped");
  assert.equal(f.q("turn-work-title").getAttribute("aria-expanded"), "false");
  await f.click(f.q("turn-work-title"));
  assert.equal(f.q("turn-work-title").getAttribute("aria-expanded"), "true");
  assert.equal(f.w.document.querySelector('[data-testid="work-activity-sheet"]') === null, true, "opens inline, not in a drawer");
  assert.equal(f.q("work-steps").querySelectorAll('[data-testid="tool-row"]').length, 2);
  await f.click(f.q("turn-work-title"));
  assert.equal(f.q("work-steps") === null, true, "a second tap folds it again");

  await f.remount({ toolsLive: false, messages: [message([bash("sleep 999", "running", { startedAt: NOW - 600_000 })])] });
  assert.equal(f.label(), "1 step · interrupted");

  await f.remount({ toolsLive: true, messages: [message([bash("sleep 999", "running", { startedAt: NOW - 600_000 })])] });
  assert.match(f.label(), /^Waiting 999s/, "a live run says what the command is doing, never raw bash script or interrupted");
  assert.equal(f.q("turn-work-title").getAttribute("aria-expanded"), "false");
  await f.click(f.q("turn-work-title"));
  assert.ok(f.q("work-steps").querySelector('[data-testid="tool-row"]'));
});

test("the canvas label stays calm and concise while full command detail appears inline when expanded", async t => {
  const f = await mount(t, { toolsLive: false, messages: [message([
    read("a.rs"), read("b.rs"), read("c.rs"), bash("a"), bash("b"), bash("c"), bash("d"), bash("e"),
  ])] });
  assert.equal(f.label(), "8 steps");
  await f.remount({ toolsLive: false, messages: [message([bash("git status")])] });
  assert.equal(f.label(), "1 step");
  await f.click(f.q("turn-work-title"));
  assert.match(f.q("work-steps").textContent, /git status/);
});

test("firstErrorLine picks the error over a banner, strips colour, clips, and falls back", () => {
  assert.equal(firstErrorLine("Compiling foo v0.1\nerror[E0425]: cannot find value `x`\nnote: more"), "error[E0425]: cannot find value `x`");
  assert.equal(firstErrorLine("\x1b[31mFAIL\x1b[0m src/a.test.ts"), "FAIL src/a.test.ts");
  assert.equal(firstErrorLine("warning: unused\n\njust one line"), "warning: unused");
  assert.equal(firstErrorLine("   \n\n  "), "");
});
