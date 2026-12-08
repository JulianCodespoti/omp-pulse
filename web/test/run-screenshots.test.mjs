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
    r.render(createElement(WorkFold, props)); return r;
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
  await act(async () => { mounted = w.fixture.mount({ live: false, toolsLive: false, ...props }); });
  t.after(async () => { try { await act(async () => mounted.unmount()); assert.deepEqual(dom.blocked, []); } finally { dom.close(); } });
  const all = (selector) => [...w.document.querySelectorAll(selector)];
  return {
    inline: () => all('[data-testid="run-photo"] [data-image]').map((el) => el.dataset.image),
    openAllSteps: async () => {
      await act(async () => w.document.querySelector('[data-testid="turn-work-title"]').click());
      for (const btn of all('[data-testid="tool-row"]')) await act(async () => btn.click());
    },
    stepImages: () => Object.fromEntries(all("[data-tool-detail]").map((el) => [el.dataset.toolDetail, el.dataset.showImages])),
  };
}

test("a run shows only its newest screenshot; the others wait in the expanded steps", async (t) => {
  const f = await fixture(t, { messages: [run([shot(1), shot(2), shot(3)]), run([shot(4), shot(5)], "m2")] });
  assert.deepEqual(f.inline(), ["blob:sha256:55555555"]);
  await f.openAllSteps();
  assert.deepEqual(f.stepImages(), { read1: "true", read2: "true", read3: "true", read4: "true", read5: "false" });
  assert.deepEqual(f.inline(), ["blob:sha256:55555555"], "expanding does not duplicate the inline one");
});

test("a screenshot the reply names stays in view with the newest", async (t) => {
  const f = await fixture(t, {
    messages: [run([shot(1), shot(2), shot(3)])],
    continued: true,
    reply: "The settings page is in shot-1.png; the last one shows the result.",
  });
  assert.deepEqual(f.inline(), ["blob:sha256:11111111", "blob:sha256:33333333"]);
  await f.openAllSteps();
  assert.deepEqual(f.stepImages(), { read1: "false", read2: "true", read3: "false" });
});

test("an image the agent posted itself is never hidden in the steps", async (t) => {
  const posted = { kind: "image", src: "blob:sha256:abcdabcd", mimeType: "image/png" };
  const f = await fixture(t, { messages: [run([posted, shot(1), shot(2)])] });
  assert.deepEqual(f.inline(), ["blob:sha256:abcdabcd", "blob:sha256:22222222"]);
});

test("a tool without images asks for none in its step", async (t) => {
  const f = await fixture(t, { messages: [run([{ kind: "tool", callId: "bash1", name: "bash", state: "ok", args: { command: "ls" } }, shot(1)])] });
  await f.openAllSteps();
  assert.deepEqual(f.stepImages(), { bash1: "false", read1: "false" });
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
