import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { bundleDomFixture, createDomFixture, root } from "./support/react-dom.mjs";

const require = createRequire(resolve(root, "web/package.json"));
const code = await bundleDomFixture(`
  import { createElement, act } from ${JSON.stringify(require.resolve("react"))};
  import { createRoot } from ${JSON.stringify(require.resolve("react-dom/client"))};
  import { SessionActionsSheet } from ${JSON.stringify(resolve(root, "web/src/app/sessions/SessionActionsSheet.tsx"))};
  window.fixture = {
    act,
    mount: (initial) => {
      let current = initial;
      const r = createRoot(document.getElementById("root"));
      const render = () => r.render(createElement(SessionActionsSheet, {
        session: current,
        onOpenChange() {},
        onChanged() {},
        onOpenSession() {},
      }));
      render();
      return {
        update(next) { current = next; render(); },
        unmount() { r.unmount(); },
      };
    },
  };
`);

const row = (title, extra = {}) => ({
  path: "/synthetic/" + title + ".jsonl",
  title,
  cwd: "/synthetic/project",
  activeAt: Date.now(),
  running: false,
  ...extra,
});

async function fixture(t, initial, { phone = false } = {}) {
  const dom = createDomFixture(code), w = dom.window, { act } = w.fixture;
  w.localStorage.setItem("omp-remote-token", "synthetic-fixture");
  if (phone) w.OmpLocal = { state: () => '{"mode":"phone"}' };
  let mounted;
  await act(async () => { mounted = w.fixture.mount(initial); });
  t.after(async () => {
    try { await act(async () => mounted.unmount()); assert.deepEqual(dom.blocked, []); }
    finally { dom.close(); }
  });
  const el = (id) => w.document.querySelector(`[data-testid="${id}"]`);
  return {
    w, el, act,
    update: (next) => act(async () => mounted.update(next)),
    typeRename: (value) => act(async () => {
      const input = el("rename-input");
      Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, "value").set.call(input, value);
      input.dispatchEvent(new w.Event("input", { bubbles: true }));
    }),
    click: (id) => act(async () => { assert.ok(el(id), id); el(id).click(); }),
  };
}

test("a chat that starts working can still be opened on the computer", async (t) => {
  const f = await fixture(t, row("Idle"));
  await f.update(row("Idle", { running: true }));
  assert.equal(f.el("action-open-on-computer").disabled, false);
});

test("fresh metadata never erases an in-progress rename draft", async (t) => {
  const f = await fixture(t, row("Idle"));
  await f.click("action-rename");
  await f.typeRename("My unfinished name");
  await f.update(row("Idle", { preview: "new preview", revision: 2 }));
  assert.equal(f.el("rename-input")?.value, "My unfinished name");
});

test("a newly reported computer owner offers Show next to Close", async (t) => {
  const f = await fixture(t, row("Idle"));
  await f.update(row("Idle", { live: true }));
  assert.equal(f.el("action-open-on-computer").textContent, "Show on computer");
  assert.ok(f.el("action-close-on-computer"));
});

test("phone mode does not offer a move to a computer", async (t) => {
  const f = await fixture(t, row("On phone"), { phone: true });
  assert.equal(Boolean(f.el("action-open-on-computer")), false);
});

test("a refused mode read cannot leave a phone chat offering a move to a computer", async (t) => {
  const f = await fixture(t, row("Loading"));
  let ready = false;
  f.w.OmpLocal = { state: () => ready ? '{"mode":"phone"}' : '{}' };
  await f.update(row("Checking"));
  assert.ok(f.el("action-open-on-computer"));
  ready = true;
  await f.update(row("Ready"));
  assert.equal(Boolean(f.el("action-open-on-computer")), false);
});

test("starting a rename after a title update uses the fresh title", async (t) => {
  const f = await fixture(t, row("Idle"));
  await f.update({ ...row("Idle"), title: "Renamed elsewhere" });
  await f.click("action-rename");
  assert.equal(f.el("rename-input").value, "Renamed elsewhere");
});
