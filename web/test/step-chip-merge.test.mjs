import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { bundleDomFixture, createDomFixture, root } from "./support/react-dom.mjs";

// An agent that narrates every step writes [thought, a sentence, a call]. That used to draw a
// "Thought" chip, the sentence and a "Worked for" chip: two chips a step, dozens in a long run.
const require = createRequire(resolve(root, "web/package.json"));
const STUBS = {
  "./ImagePart": `export const ImagePart = () => null;`,
  "./QuickReplies": `export const QuickReplies = () => null;`,
  "@/components/ai-elements/message": `export const MessageResponse = ({children}) => h('div',{'data-testid':'md'},children);`,
};
const code = await bundleDomFixture(`
  import { createElement, act } from ${JSON.stringify(require.resolve("react"))};
  import { createRoot } from ${JSON.stringify(require.resolve("react-dom/client"))};
  import { MessageParts } from ${JSON.stringify(resolve(root, "web/src/app/parts/MessageParts.tsx"))};
  import { setAppearance } from ${JSON.stringify(resolve(root, "web/src/platform/appearance.ts"))};
  window.fixture = { act, setAppearance, mount: (props) => {
    const r = createRoot(document.getElementById('root'));
    r.render(createElement(MessageParts, props)); return r;
  } };
`, [{ name: "stubs", resolveId: (id) => id in STUBS ? "\0" + id : null,
  load(id) {
    const stub = STUBS[id.slice(1)];
    return id[0] === "\0" && stub ? `import {createElement as h} from ${JSON.stringify(require.resolve("react"))};` + stub : null;
  } }]);

let nextCall = 0;
const tool = () => ({ kind: "tool", callId: `c${nextCall++}`, name: "bash", args: { command: "date" }, state: "ok", startedAt: 1_000, endedAt: 2_000 });
const thought = (text = "weighing options") => ({ kind: "thinking", text });
const say = (text) => ({ kind: "text", text });
const message = (parts) => ({ id: "m1", role: "assistant", text: "", parts, createdAt: new Date(1_000) });

async function mount(t, parts) {
  const dom = createDomFixture(code), w = dom.window, { act } = w.fixture;
  w.fixture.setAppearance({ thinking: "collapsed", foldWork: true });
  let r;
  await act(async () => { r = w.fixture.mount({ message: message(parts) }); });
  t.after(async () => { try { await act(async () => r.unmount()); } finally { dom.close(); } });
  const all = (id) => [...w.document.querySelectorAll(`[data-testid="${id}"]`)];
  const open = async () => { for (const b of all("turn-work-title")) await act(async () => b.click()); };
  return { w, all, open, titles: () => all("turn-work-title").map((b) => b.textContent) };
}

test("a thought, a sentence and a call are one sentence and one chip", async (t) => {
  const step = await mount(t, [thought(), say("Now checking the date."), tool()]);
  assert.equal(step.all("turn-work").length, 1, "one chip, not a Thought chip and a Worked chip");
  assert.match(step.w.document.body.textContent, /Now checking the date\./, "the sentence is still on the screen");
  assert.equal(step.all("thought").length, 0, "the thought is not drawn outside the chip");
  await step.open();
  // A bare shell call takes its reasoning as its title (Freehand: the reasoning is the only account of the step).
  assert.equal(step.all("thought").length, 0, "the thought is folded into the call it led to");
  assert.equal(step.w.document.querySelectorAll('[data-testid="tool-row"]').length, 1);
  assert.equal(step.all("tool-title")[0].textContent, "Weighing options");
});

test("the thought joins the work after the sentence, however many sentences there are", async (t) => {
  const step = await mount(t, [thought("first"), say("One."), thought("second"), say("Two."), tool()]);
  assert.equal(step.all("turn-work").length, 1);
  await step.open();
  assert.equal(step.all("thought").length, 1, "the earlier thought keeps its row");
  assert.equal(step.all("tool-title")[0].textContent, "Second", "the nearer one titles the call");
});

test("a thought that is followed by no work keeps its own chip, and work before the sentence is not moved", async (t) => {
  const alone = await mount(t, [thought(), say("Just thinking aloud.")]);
  assert.equal(alone.all("turn-work").length, 1);
  assert.deepEqual(alone.titles(), ["Thought"]);
  const both = await mount(t, [thought(), tool(), say("Done."), tool()]);
  assert.equal(both.all("turn-work").length, 2, "work on either side of the sentence stays on either side");
});
