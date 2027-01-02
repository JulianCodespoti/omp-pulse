import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { bundleDomFixture, createDomFixture, root } from "./support/react-dom.mjs";

const require = createRequire(resolve(root, "web/package.json"));
const code = await bundleDomFixture(`
  import { createElement as h, act } from ${JSON.stringify(require.resolve("react"))};
  import { createRoot } from ${JSON.stringify(require.resolve("react-dom/client"))};
  import { CompareViewer } from "@/app/parts/CompareViewer";
  import { PictureSet } from "@/app/parts/PictureSet";
  import { ImagePart } from "@/app/parts/ImagePart";
  const r = createRoot(document.getElementById("root"));
  const show = (before, after) => r.render(h(CompareViewer, { open: true, before, after, onOpenChange: () => r.render(null) }));
  const chat = (rows) => r.render(h(PictureSet, null, h("div", { className: "chat-scroll" },
    rows.map(([key, alt]) => alt === undefined ? h("div", { key, "data-user-turn": "" }, key)
      : h(ImagePart, { key, src: "data:image/png;base64," + key, alt, mimeType: "image/png" })))));
  window.fixture = { act, show, chat, unmount: () => r.unmount() };
`);

async function fixture(t) {
  const dom = createDomFixture(code, { standstill: true });
  const { document, fixture: { act, chat, show, unmount } } = dom.window;
  t.after(async () => {
    try { await act(async () => unmount()); assert.deepEqual(dom.blocked, []); }
    finally { dom.close(); }
  });
  return {
    query: (s) => document.querySelector(s),
    chat: (rows) => act(async () => chat(rows)),
    show: (before, after) => act(async () => show(before, after)),
    dispatch: (node, type, key) => act(async () => node.dispatchEvent(new dom.window.KeyboardEvent(type, { bubbles: true, key }))),
  };
}

test("late arrival, decode failure and replacement affect only their half, not the chosen split", async (t) => {
  const f = await fixture(t), first = { src: "blob:first", alt: "Catalogue" };
  await f.show(first, { src: null });
  assert.ok(f.query('[role="status"][aria-label="Loading after image"]'));
  await f.dispatch(f.query('[role="slider"]'), "keydown", "End");
  await f.show(first, { src: "blob:broken", alt: "Revision" });
  await f.dispatch(f.query('[alt="Revision"]'), "error");
  assert.match(f.query('[role="alert"]').textContent, /load/i);
  assert.ok(f.query('[alt="Catalogue"]'));
  await f.show(first, { src: "blob:second", alt: "Revision" });
  assert.ok(!f.query('[role="alert"]'));
  assert.equal(f.query('[role="slider"]').getAttribute("aria-valuenow"), "100");
  await f.show({ src: null, failed: true }, { src: "blob:second", alt: "Revision" });
  assert.match(f.query('[role="alert"]').textContent, /load/i);
  assert.ok(f.query('[alt="Revision"]'));
});

test("a named partner arriving later offers Compare only in that turn; removing it takes the offer away", async (t) => {
  const f = await fixture(t), rows = [["First"], ["a", "Before"], ["Second"], ["b", "After"]];
  const pill = () => f.query('button[aria-label="Compare images"]');
  await f.chat(rows);
  assert.ok(!pill());
  await f.chat([...rows, ["c", "Before"]]);
  assert.equal(pill()?.parentElement.querySelector("img").alt, "After");
  await f.chat(rows);
  assert.ok(!pill());
});
