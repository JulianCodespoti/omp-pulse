import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { bundleDomFixture, createDomFixture, root } from "./support/react-dom.mjs";

const require = createRequire(resolve(root, "web/package.json"));
const STUBS = {
  "./ImagePart": `export const ImagePart = () => null;`,
  "./QuickReplies": `export const QuickReplies = () => null;`,
  "@/components/ai-elements/message": `
    export const simpleParagraph = () => false;
    export const MessageResponse = ({children}) => h('div',{'data-testid':'md'},children);
  `,
};
const code = await bundleDomFixture(`
  import { createElement, act } from ${JSON.stringify(require.resolve("react"))};
  import { createRoot } from ${JSON.stringify(require.resolve("react-dom/client"))};
  import { WorkFold } from ${JSON.stringify(resolve(root, "web/src/app/parts/WorkFold.tsx"))};
  import { resetStretchStates } from ${JSON.stringify(resolve(root, "web/src/app/parts/work-fold.ts"))};
  import { MessageParts } from ${JSON.stringify(resolve(root, "web/src/app/parts/MessageParts.tsx"))};
  import { setAppearance } from ${JSON.stringify(resolve(root, "web/src/platform/appearance.ts"))};
  window.fixture = { act, setAppearance, resetStretchStates, mount: (Component, props) => {
    const r = createRoot(document.getElementById('root'));
    r.render(createElement(Component, props)); return r;
  }, WorkFold, MessageParts };
`, [{ name: "stubs", resolveId: (id) => id in STUBS ? "\0" + id : null,
  load(id) {
    const stub = STUBS[id.slice(1)];
    return id[0] === "\0" && stub ? `import {createElement as h} from ${JSON.stringify(require.resolve("react"))};` + stub : null;
  } }]);

let nextCall = 0;
const tool = () => ({ kind: "tool", callId: `c${nextCall++}`, name: "read", args: { path: "a" }, state: "ok" });
const thinking = (text = "weighing options") => ({ kind: "thinking", text });
const assistant = (parts, text = "") => ({ id: "m1", role: "assistant", text, parts });
const steps = (n) => [assistant(Array.from({ length: n }, () => [thinking(), tool()]).flat())];

async function mount(t, kind, props, prefs = {}, setup) {
  const dom = createDomFixture(code), w = dom.window, { act } = w.fixture;
  w.fixture.resetStretchStates();
  setup?.(w);
  w.fixture.setAppearance(prefs);
  let r;
  await act(async () => { r = w.fixture.mount(w.fixture[kind], props); });
  t.after(async () => { try { await act(async () => r.unmount()); } finally { dom.close(); } });
  const count = (id) => w.document.querySelectorAll(`[data-testid="${id}"]`).length;
  const open = async () => { for (const b of w.document.querySelectorAll('[data-testid="turn-work-title"][aria-expanded="false"]')) await act(async () => b.click()); };
  return { w, count, open, q: (id) => w.document.querySelector(`[data-testid="${id}"]`) };
}

test("thinking 'latest' opens only the newest thought, not every thought in the turn", async (t) => {
  const two = assistant([thinking("FIRST_THOUGHT"), tool(), thinking("SECOND_THOUGHT")]);
  const msg = await mount(t, "MessageParts", { message: two, latestThought: true }, { thinking: "latest", foldWork: true });
  assert.equal(msg.count("thought"), 0, "a settled message's work starts collapsed");
  await msg.open();
  const shown = [...msg.w.document.querySelectorAll('[data-testid="thought-text"]')].map((e) => e.textContent);
  assert.deepEqual(shown, ["SECOND_THOUGHT"]);
  const run = await mount(t, "WorkFold", { messages: steps(3), live: false, toolsLive: false, latestThought: true }, { thinking: "latest", foldWork: false });
  assert.equal(run.count("thought"), 3);
  assert.equal(run.count("thought-text"), 1);
  const toggles = run.w.document.querySelectorAll('[data-testid="thought-toggle"]');
  assert.equal(toggles[2].getAttribute("aria-expanded"), "true");
  assert.equal(toggles[0].getAttribute("aria-expanded"), "false");
});

test("thinking 'latest' opens only the newest turn's settled thought, and single-thought folds open in one tap", async (t) => {
  const message = assistant([thinking()]);
  // Single-thought fold: starts open only for the newest turn when Thinking -> Latest.
  const latestNewest = await mount(t, "MessageParts", { message, latestThought: true }, { thinking: "latest", foldWork: true });
  assert.equal(latestNewest.count("thought-text"), 1, "newest single thought opens directly when Thinking -> Latest");
  assert.equal(latestNewest.count("thought-toggle"), 0, "no redundant nested Thought toggle inside a single-thought fold");

  const latestOlder = await mount(t, "MessageParts", { message, latestThought: false }, { thinking: "latest", foldWork: true });
  assert.equal(latestOlder.count("thought-text"), 0, "older turn starts collapsed");
  await latestOlder.open();
  assert.equal(latestOlder.count("thought-text"), 1, "one tap opens the thought body directly");
  assert.equal(latestOlder.count("thought-toggle"), 0, "no double-nested Thought button");

  const collapsed = await mount(t, "MessageParts", { message, latestThought: true }, { thinking: "collapsed", foldWork: true });
  assert.equal(collapsed.count("thought-text"), 0, "collapsed preference starts closed");
  await collapsed.open();
  assert.equal(collapsed.count("thought-text"), 1, "one tap reveals the thought directly");

  const run = await mount(t, "WorkFold", { messages: steps(1), live: false, toolsLive: false, latestThought: true }, { thinking: "latest", foldWork: false });
  assert.equal(run.count("thought-text"), 1);
  const toggle = run.q("thought-toggle");
  await run.w.fixture.act(async () => toggle.click());
  assert.equal(run.count("thought-text"), 0, "tapping still toggles");
});

test("thinking 'hidden' renders no settled thought and only the shimmer while live", async (t) => {
  const message = assistant([thinking()]);
  const settled = await mount(t, "MessageParts", { message }, { thinking: "hidden", foldWork: true });
  assert.equal(settled.count("thought"), 0);
  assert.equal(settled.w.document.querySelectorAll(".my-1").length, 0, "no empty wrapper gap");
  const live = await mount(t, "MessageParts", { message, isStreaming: true }, { thinking: "hidden", foldWork: true });
  assert.equal(live.count("thought-text"), 0);
  assert.match(live.w.document.body.textContent, /Thinking…/);
  const run = await mount(t, "WorkFold", { messages: steps(1), live: false, toolsLive: false }, { thinking: "hidden", foldWork: false });
  assert.equal(run.count("thought"), 0);
  assert.equal(run.count("tool-row"), 1, "the calls still show");
});

test("foldWork toggles between folded runs and direct inline steps", async (t) => {
  const folded = await mount(t, "WorkFold", { messages: steps(2), live: false, toolsLive: false }, { foldWork: true });
  assert.equal(folded.q("work-steps") === null, true, "settled run starts collapsed behind header");
  assert.equal(folded.q("turn-work-title").getAttribute("aria-expanded"), "false");
  await folded.w.fixture.act(async () => folded.q("turn-work-title").click());
  assert.equal(folded.q("turn-work-title").getAttribute("aria-expanded"), "true");
  assert.equal(folded.count("tool-row"), 2);
  await folded.w.fixture.act(async () => folded.q("turn-work-title").click());
  assert.equal(folded.q("work-steps") === null, true, "a second tap collapses it again");

  const unfolded = await mount(t, "WorkFold", { messages: steps(2), live: false, toolsLive: false }, { foldWork: false });
  assert.equal(unfolded.q("turn-work-title") === null, true, "foldWork=false draws no outer work header");
  assert.equal(unfolded.count("tool-row"), 2, "steps render directly inline");
});

test("a reply is whole however long it is, unless longReplies asks for previews", async (t) => {
  const message = assistant([], "word ".repeat(600)), longest = assistant([], `${"word ".repeat(4000)}END`);
  assert.equal((await mount(t, "MessageParts", { message })).count("reply-expand"), 0);
  const view = await mount(t, "MessageParts", { message: longest });
  assert.equal(view.count("reply-expand"), 0);
  assert.match(view.q("reply-text").textContent, /END$/);
  assert.equal((await mount(t, "MessageParts", { message }, { longReplies: "preview" })).count("reply-expand"), 1);
});

const user = (text) => ({ id: "u1", role: "user", text, parts: [{ kind: "text", text }] });
const tallWhenFolded = (w) => Object.defineProperty(w.HTMLElement.prototype, "scrollHeight", {
  configurable: true,
  get() { return this.className.includes("max-h-[8lh]") ? 400 : 0; },
});

test("a user message that fits in eight lines has no fold", async (t) => {
  const view = await mount(t, "MessageParts", { message: user("short") });
  assert.equal(view.count("reply-expand"), 0);
  assert.equal(view.q("reply-text").firstElementChild.className.includes("mask-image"), false);
});

test("a long user message folds to eight lines behind a chevron, whatever Long replies says", async (t) => {
  const view = await mount(t, "MessageParts", { message: user("line\n".repeat(30)) }, { longReplies: "full" }, tallWhenFolded);
  const body = () => view.q("reply-text").firstElementChild, toggle = () => view.q("reply-expand");
  assert.equal(toggle().getAttribute("aria-expanded"), "false");
  assert.equal(toggle().getAttribute("aria-label"), "Show full message");
  assert.equal(body().className.includes("max-h-[8lh]") && body().className.includes("mask-image"), true);
  assert.equal(toggle().className.includes("after:-inset-y-2.5") && toggle().className.includes("w-11"), true, "44px target");
  await view.w.fixture.act(async () => toggle().click());
  assert.equal(toggle().getAttribute("aria-expanded"), "true");
  assert.equal(toggle().getAttribute("aria-label"), "Show less");
  assert.equal(body().className.includes("max-h-") || body().className.includes("mask-image"), false);
  await view.w.fixture.act(async () => toggle().click());
  assert.equal(toggle().getAttribute("aria-expanded"), "false");
  assert.equal(body().className.includes("max-h-[8lh]"), true);
});

test("message style 'bubbles' puts agent text in a bubble and threads its work beneath", async (t) => {
  const message = assistant([{ kind: "text", text: "Looking at the retry test first." }, tool()], "Looking at the retry test first.");
  const plain = await mount(t, "MessageParts", { message }, { messageStyle: "plain", foldWork: true });
  assert.equal(plain.w.document.querySelectorAll(".bg-surface-2").length, 0);
  const chat = await mount(t, "MessageParts", { message }, { messageStyle: "bubbles", foldWork: true });
  await chat.open();
  const bubble = chat.q("md").closest(".bg-surface-2");
  assert.ok(bubble, "the text sits in a bubble");
  const call = chat.w.document.querySelector('[data-testid="tool-row"]');
  assert.ok(call.closest(".border-l"), "the call is threaded, not bubbled");
  assert.equal(call.closest(".bg-surface-2") === null, true);
});

test("bubbles: tapping an agent bubble reveals its time and model; a second tap hides it", async (t) => {
  const message = { ...assistant([{ kind: "text", text: "Done." }], "Done."), model: "claude-opus-4-5", createdAt: new Date(Date.now() - 60_000) };
  const chat = await mount(t, "MessageParts", { message }, { messageStyle: "bubbles" });
  assert.ok(chat.q("agent-avatar"), "the agent's avatar sits beside its bubble");
  const info = () => chat.q("bubble-info");
  assert.equal(info().dataset.open, undefined, "hidden until tapped (still read to screen readers)");
  assert.match(info().textContent, /Opus/);
  const tap = () => chat.w.fixture.act(async () => { chat.q("agent-bubble").click(); await new Promise((r) => chat.w.setTimeout(r, 5)); });
  await tap();
  assert.equal(info().dataset.open, "true");
  await tap();
  assert.equal(info().dataset.open, undefined);
});
