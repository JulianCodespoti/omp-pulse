import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { buildTimeline } from "../src/domain/timeline.ts";
import { bundleDomFixture, createDomFixture, root } from "./support/react-dom.mjs";

const require = createRequire(resolve(root, "web/package.json"));
const code = await bundleDomFixture(`
  import { createElement, act } from ${JSON.stringify(require.resolve("react"))};
  import { createRoot } from ${JSON.stringify(require.resolve("react-dom/client"))};
  import { WorkFold } from ${JSON.stringify(resolve(root, "web/src/app/parts/WorkFold.tsx"))};
  import { resetStretchStates } from ${JSON.stringify(resolve(root, "web/src/app/parts/work-fold.ts"))};
  window.fixture = { act, resetStretchStates, mount: (props) => {
    const r = createRoot(document.getElementById('root'));
    const update = (next) => r.render(createElement(WorkFold, { live: false, toolsLive: false, ...next }));
    update(props);
    return { update, unmount: () => r.unmount() };
  } };
`, [{ name: "presentation-boundaries", resolveId(id, importer) {
  if (importer?.endsWith("/WorkFold.tsx") && ["./ToolSheet", "./ImagePart", "./QuickReplies"].includes(id)) return "\0" + id.slice(2);
  return null;
}, load(id) {
  const react = `import {createElement as h} from ${JSON.stringify(require.resolve("react"))};`;
  if (id === "\0ToolSheet") return react + `export const callState = (p, live) => ({ interrupted: p.state === 'running' && !live, state: p.state === 'running' && !live ? 'ok' : p.state }); export const ToolDetail = ({part, images}) => h('div', {'data-tool-detail': part.callId, 'data-show-images': String(images)}, part.name);`;
  if (id === "\0ImagePart") return react + `export const ImagePart = ({src}) => h('span',{'data-image':src});`;
  if (id === "\0QuickReplies") return react + `export const QuickReplies = () => null;`;
  return null;
} }]);

const shot = (n) => ({
  kind: "tool", callId: `read${n}`, name: "read", state: "ok",
  args: { path: `/sdcard/Pictures/omp/shot-${n}.png` },
  images: [{ src: `blob:sha256:${String(n).repeat(8)}`, mimeType: "image/png" }],
});
const run = (parts, id = "m1") => ({ id, role: "assistant", text: "", parts });

async function fixture(t, props) {
  const dom = createDomFixture(code), w = dom.window, { act } = w.fixture;
  w.fixture.resetStretchStates();
  let mounted;
  await act(async () => { mounted = w.fixture.mount(props); });
  t.after(async () => { try { await act(async () => mounted.unmount()); assert.deepEqual(dom.blocked, []); } finally { dom.close(); } });
  const all = (selector) => [...w.document.querySelectorAll(selector)];
  return {
    w, act,
    update: (next) => act(async () => mounted.update(next)),
    inline: () => all('[data-testid="run-photo"]:not([hidden]) [data-image]').map((el) => el.dataset.image),
    openAllSteps: async () => {
      await act(async () => w.document.querySelector('[data-testid="turn-work-title"]').click());
      for (const btn of all('[data-testid="tool-row"]')) await act(async () => btn.click());
    },
    stepImages: () => Object.fromEntries(all("[data-tool-detail]").map((el) => [el.dataset.toolDetail, el.dataset.showImages])),
  };
}

// Tern puts every picture a run looked at over the run's head as an 80 px box. Pulse once kept
// only the newest in view, so a Freehand run of a dozen screenshots showed one and hid the rest.
test("a run shows every screenshot as a thumbnail, and the steps do not repeat them", async (t) => {
  const f = await fixture(t, { messages: [run([shot(1), shot(2), shot(3)]), run([shot(4), shot(5)], "m2")] });
  assert.deepEqual(f.inline(), [1, 2, 3, 4, 5].map((n) => `blob:sha256:${String(n).repeat(8)}`));
  await f.openAllSteps();
  assert.deepEqual(f.stepImages(), { read1: "false", read2: "false", read3: "false", read4: "false", read5: "false" });
});

test("six pictures fill two rows, and past that a +N box opens the rest", async (t) => {
  const six = await fixture(t, { messages: [run([1, 2, 3, 4, 5, 6].map(shot))] });
  assert.equal(six.inline().length, 6, "a box that says +1 takes the place of the picture it hides");
  assert.equal(six.w.document.querySelector('[data-testid="work-shots-more"]') === null, true);

  const f = await fixture(t, { messages: [run([1, 2, 3, 4, 5, 6, 7, 8, 9, 1].map((n, i) => ({ ...shot(n), callId: `read${i}` })))] });
  assert.equal(f.inline().length, 5);
  const more = f.w.document.querySelector('[data-testid="work-shots-more"]');
  assert.equal(more.textContent, "+4", "the repeat of picture 1 is not counted twice");
  await f.act(async () => more.click());
  assert.equal(f.inline().length, 9);
});

test("paging in older pictures leaves all six thumbnails and an expanded gallery in place", async (t) => {
  const pictures = Array.from({ length: 12 }, (_, i) => run([shot(i)], `m${i}`));
  const page = (start, sessionPath = "one") => ({ sessionPath, messages: pictures.slice(start) });
  const f = await fixture(t, page(6));
  const six = f.inline();
  const more = () => f.w.document.querySelector('[data-testid="work-shots-more"]');
  await f.update(page(3));
  assert.deepEqual(f.inline(), six);
  assert.equal(more()?.textContent, "+3");
  await f.act(async () => more().click());
  const nine = f.inline();
  assert.equal(nine.length, 9);
  await f.update(page(0));
  assert.deepEqual(f.inline(), nine);
  await f.act(async () => more().click());
  assert.deepEqual(f.inline(), pictures.map((p) => p.parts[0].images[0].src));
  await f.update(page(0, "two"));
  assert.equal(f.inline().length, 5, "another chat did not inherit this expansion");
});

test("an image the agent posted itself shows with the run's screenshots", async (t) => {
  const posted = { kind: "image", src: "blob:sha256:abcdabcd", mimeType: "image/png" };
  const f = await fixture(t, { messages: [run([posted, shot(1), shot(2)])] });
  assert.deepEqual(f.inline(), ["blob:sha256:abcdabcd", "blob:sha256:11111111", "blob:sha256:22222222"]);
});

test("a tool without images asks for none in its step", async (t) => {
  const f = await fixture(t, { messages: [run([{ kind: "tool", callId: "bash1", name: "bash", state: "ok", args: { command: "ls" } }, shot(1)])] });
  await f.openAllSteps();
  assert.deepEqual(f.stepImages(), { bash1: "false", read1: "false" });
});

test("a step with nothing behind it does not open; one with a command, a result or a failure does", async (t) => {
  const step = (callId, more) => ({ kind: "tool", callId, name: "checkpoint", state: "ok", ...more });
  const f = await fixture(t, { messages: [run([
    step("empty", { args: {}, output: "(no output)" }), step("none", {}), step("args", { args: { goal: "Look" } }),
    step("said", { output: "Saved" }), step("command", { name: "bash", args: { command: "true" } }), step("failed", { state: "error" }),
  ])] });
  await f.openAllSteps();
  assert.deepEqual(Object.keys(f.stepImages()), ["args", "said", "command", "failed"]);
});

test("a run item carries the text of the reply that continued it", () => {
  const user = { id: "u1", role: "user", text: "Look at the screen", parts: [{ kind: "text", text: "Look at the screen" }] };
  const reply = { id: "r1", role: "assistant", text: "See shot-1.png", parts: [{ kind: "text", text: "See shot-1.png" }] };
  const steps = run([shot(1)]);
  const before = buildTimeline([user, steps]);
  assert.equal(before.find((item) => item.kind === "run").reply, "");
  const after = buildTimeline([user, steps, reply], before);
  assert.equal(after.find((item) => item.kind === "run").reply, "See shot-1.png");
});
