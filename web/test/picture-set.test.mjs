// Which pictures one viewer goes through, and what it does as the rows that hold them change.
// The swipe itself is a real finger's: e2e/browser/verify-pictures.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { bundleDomFixture, createDomFixture, root } from "./support/react-dom.mjs";

const require = createRequire(resolve(root, "web/package.json"));
const code = await bundleDomFixture(`
  import { createElement as h, act } from ${JSON.stringify(require.resolve("react"))};
  import { createRoot } from ${JSON.stringify(require.resolve("react-dom/client"))};
  import { ImagePart } from ${JSON.stringify(resolve(root, "web/src/app/parts/ImagePart.tsx"))};
  import { PictureSet } from ${JSON.stringify(resolve(root, "web/src/app/parts/PictureSet.tsx"))};
  let r;
  // A row is a prompt, or [key, ...pictures].
  const chat = (rows) => h(PictureSet, null, h("div", { className: "chat-scroll" }, rows.map((row, i) => typeof row === "string"
    ? h("p", { key: "u" + i, "data-user-turn": "" }, row)
    : h("div", { key: row[0] }, row.slice(1).map((name, n) => h(ImagePart, { key: n, src: "data:image/png;base64," + name, alt: name, mimeType: "image/png" }))))));
  window.fixture = { act, mount: (rows) => { r = createRoot(document.getElementById("root")); r.render(chat(rows)); return r; }, render: (rows) => r.render(chat(rows)) };
`, [{ name: "viewer-shell", resolveId: (id, importer) => (importer?.endsWith("/PictureSet.tsx") && id === "./ImageViewer" ? "\0viewer" : null),
  load: (id) => (id === "\0viewer" ? `import { createElement as h } from ${JSON.stringify(require.resolve("react"))};
    export const ImageViewer = ({ alt, open, turn }) => open ? h("div", { "data-viewer": alt + " " + turn.at + "/" + turn.of },
      h("button", { "data-go": "-1", onClick: () => turn.go(-1) }), h("button", { "data-go": "1", onClick: () => turn.go(1) })) : null;` : null) }]);

async function fixture(t, rows) {
  const dom = createDomFixture(code), w = dom.window, { act } = w.fixture;
  w.IntersectionObserver = undefined;
  let mounted;
  await act(async () => { mounted = w.fixture.mount(rows); });
  t.after(async () => { try { await act(async () => mounted.unmount()); assert.deepEqual(dom.blocked, []); } finally { dom.close(); } });
  return {
    open: (name) => act(async () => w.document.querySelector(`button[aria-label="Open image: ${name}"]`).click()),
    go: (by) => act(async () => w.document.querySelector(`[data-go="${by}"]`).click()),
    render: (next) => act(async () => w.fixture.render(next)),
    viewer: () => w.document.querySelector("[data-viewer]")?.dataset.viewer ?? null,
  };
}

test("the viewer goes through the pictures of one turn, in the order they are read", async (t) => {
  const f = await fixture(t, ["first", ["run1", "a", "b"], "second", ["run2", "c"], ["reply", "d", "e"]]);
  await f.open("d");
  assert.equal(f.viewer(), "d 2/3");
  await f.go(1);
  assert.equal(f.viewer(), "e 3/3");
  await f.go(1);
  assert.equal(f.viewer(), "e 3/3", "the next turn's are not after it");
  await f.go(-1); await f.go(-1); await f.go(-1);
  assert.equal(f.viewer(), "c 1/3", "nor the turn before's in front");
});

test("a picture that the reply shows again is one picture", async (t) => {
  const f = await fixture(t, ["ask", ["run", "a", "b"], ["reply", "b"]]);
  await f.open("a");
  assert.equal(f.viewer(), "a 1/2");
});

test("it stays open as another row takes its picture, and closes when the picture is gone", async (t) => {
  const f = await fixture(t, ["ask", ["before", "a", "b"]]);
  await f.open("b");
  await f.render(["ask", ["after", "a", "b"]]);
  assert.equal(f.viewer(), "b 2/2");
  await f.render(["ask", ["after", "a"]]);
  assert.equal(f.viewer(), null);
});
