import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { rolldown } from "../node_modules/rolldown/dist/index.mjs";

// Render the actual header on the server: semantics only, not browser geometry.
// The controller is the real class, driven through its history merge, so the
// rename test covers the path a live `title_change` entry takes.
const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(resolve(root, "web/package.json"));
const directory = await mkdtemp(resolve(tmpdir(), "pulse-header-unit-"));
after(() => rm(directory, { recursive: true, force: true }));
const source = `
  import { createElement } from ${JSON.stringify(require.resolve("react"))};
  import { renderToStaticMarkup } from ${JSON.stringify(require.resolve("react-dom/server"))};
  import { SessionHeader } from ${JSON.stringify(resolve(root, "web/src/app/chat/SessionHeader.tsx"))};
  export { createOmpStore } from ${JSON.stringify(resolve(root, "web/src/runtime/omp-store.ts"))};
  export { HistoryWindow } from ${JSON.stringify(resolve(root, "web/src/runtime/history-window.ts"))};
  export { OwnerState } from ${JSON.stringify(resolve(root, "web/src/runtime/owner-state.ts"))};
  export { OpenChat } from ${JSON.stringify(resolve(root, "web/src/runtime/open-chat.ts"))};
  export const header = (props) => renderToStaticMarkup(createElement(SessionHeader, props));
`;
const bundle = await rolldown({
  input: "header-test-entry", platform: "node",
  resolve: { alias: { "@": resolve(root, "web/src") } },
  transform: { jsx: { runtime: "automatic" }, define: { "import.meta.env": JSON.stringify({ VITE_PROTOCOL_VERSION: 1, VITE_RELEASE_ID: "unit" }) } },
  plugins: [{ name: "header-test-entry", resolveId: (id) => id === "header-test-entry" ? "\0header-test-entry" : null,
    load: (id) => id === "\0header-test-entry" ? source : null }],
});
await bundle.write({ file: resolve(directory, "header.mjs"), format: "esm", codeSplitting: false });
await bundle.close();
const { header, createOmpStore, HistoryWindow, OpenChat, OwnerState } = await import(pathToFileURL(resolve(directory, "header.mjs")).href);

const PATH = "/tmp/synthetic.jsonl";
function props({ connection = "open", working = false, row = {} } = {}) {
  const store = createOmpStore();
  store.setState({ sessionPath: PATH, agentWorking: working,
    sessions: [{ path: PATH, cwd: "/home/u/Coding/pulse-app", title: "Synthetic header fixture", ...row }] });
  const noop = () => {};
  return {
    store, connection, sessionPath: PATH, project: "pulse-app",
    onRename: noop, onOpenSessionSettings: noop, onNewChat: noop
  };
}
const h1 = (html) => html.match(/data-testid="chat-heading"[^>]*>\s*<span[^>]*>(.*?)<\/span>/s)?.[1] ?? null;

test("floating header: the chats, title and folder, the context ring, then the menu", () => {
  const html = header({ ...props(), contextPercent: 83.6, onOpenUsage() { } });
  const order = ['data-testid="session-back"', 'data-testid="chat-heading"', 'data-testid="composer-context"', 'data-testid="session-actions"'].map((id) => html.indexOf(id));
  assert.ok(order.every((at) => at >= 0), "every control renders");
  assert.deepEqual([...order].sort((a, b) => a - b), order, "in reading order");
  assert.equal(html.match(/<button/g).length, 3, "and nothing else to tap");
  assert.match(html, /aria-label="Context 84% full. Open usage"/);
  assert.match(html, /<header class="[^"]*\bh-14\b/, "56px row");
  assert.ok(html.includes("pointer-events-none absolute inset-x-0 top-0"), "absolutely over the transcript; only its controls take taps");
  // A page-colour shade masked to fade out, never a bar with blur or a border.
  assert.ok(html.includes("bg-background") && html.includes("mask-image:linear-gradient") && !html.includes("backdrop-blur") && !html.includes("border-b"), "a fading shade, not a bar");
  assert.ok(!html.includes("glass-pill"), "no permanent glass backgrounds around the controls");
  assert.ok(html.includes('aria-label="Open chats"'));
  // The title and the folder this chat runs in are on screen: two chats with
  // the same name were indistinguishable once the transcript had messages.
  assert.equal(h1(html), "Synthetic header fixture");
  assert.ok(html.includes('data-testid="chat-heading-project"'), "the folder is named");
  assert.equal(html.match(/data-testid="chat-heading-project"[^>]*>(.*?)<\/span>/)?.[1], "pulse-app");
  assert.ok(!/<h1[^>]*class="sr-only"/.test(html), "no title hidden from sight");
});

test("the title stays on screen once the model is known, and gives way to a link status", () => {
  const base = props({ row: { model: 'listed-model' } });
  base.store.setState({ sessionModel: { model: 'current-model', thinkingLevel: 'high' } });
  assert.ok(!/<h1[^>]*class="sr-only"/.test(header(base)));
  const offline = header({ ...base, linkStatus: "You’re offline" });
  assert.match(offline, /<h1[^>]*class="sr-only"/);
  assert.equal(h1(offline), 'Synthetic header fixture', 'still the heading of the page');
});

test("the menu button shows an accent dot only while ANOTHER chat needs you", () => {
  const { store, ...rest } = props();
  const render = () => header({ ...rest, store, controller: { getStore: () => store } });
  assert.ok(!render().includes('data-testid="needs-you-dot"'));
  store.setState({ sessions: [...store.getState().sessions, { path: "/tmp/other.jsonl", cwd: "/home/u/x", status: "waiting" }] });
  assert.ok(render().includes('data-testid="needs-you-dot"'));
  store.setState({ sessions: store.getState().sessions.map((row) => ({ ...row, status: "waiting" })).filter((row) => row.path === PATH) });
  assert.ok(!render().includes('data-testid="needs-you-dot"'), "the open chat waiting on you is not elsewhere");
});

test("activity badges count work and approvals without looking up read markers", (t) => {
  const { store, ...rest } = props();
  const render = () => header({ ...rest, store, controller: { getStore: () => store } });
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  let reads = 0;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem(key) { if (key.startsWith("omp-seen:")) reads++; return null; },
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete globalThis.localStorage;
  });
  const idle = Array.from({ length: 50 }, (_, i) => ({ path: `/idle/${i}`, live: true }));
  const working = { path: "/agent", sessionState: { activeAgents: 1 } };
  store.setState({ sessions: [...idle, working, { path: PATH, status: "waiting" }] });
  assert.match(render(), /Another agent is working/);
  store.setState({ sessions: [...idle, working, { path: "/approval", sessionState: { pendingApproval: {} } }] });
  assert.match(render(), /Another chat needs you/);
  assert.equal(reads, 0);
});

test("the header never states turn or connection state", () => {
  for (const connection of ["open", "offline", "connecting", "reconnecting", "closed", "error"]) {
    for (const working of [false, true]) {
      const html = header(props({ connection, working }));
      for (const word of ["Idle", "Working", "reconnecting", "offline", "connecting", "connected"]) {
        assert.ok(!html.includes(`>${word}<`), `${connection}/${working}: ${word}`);
      }
      assert.ok(!html.includes("bg-dot-success") && !html.includes("animate-pulse"), `${connection}/${working}: no status dot`);
    }
  }
});

test("no session: the heading shows no placeholder word, only an accessible name", () => {
  const p = props(); p.sessionPath = null; p.project = null;
  const html = header(p);
  const heading = html.match(/data-testid="chat-heading"[^>]*>(.*?)<\/h1>/s)?.[1] ?? "";
  assert.ok(heading.includes('class="sr-only">Chat</span>'));
  assert.equal(heading.replace('class="sr-only">Chat</span>', "").replace(/<[^>]*>?/g, "").trim(), "", "no generic word posing as a name");
  assert.ok(!html.includes('data-testid="chat-heading-project"'), "no folder to name");
  assert.ok(html.includes('aria-label="Chat actions"'));
});

function controller(store) {
  const chat = Object.assign(new OpenChat(), { path: PATH });
  const owner = new OwnerState({ store, chat, http: {} });
  const pages = new HistoryWindow({ store, chat, http: {}, state: { clockShift: 0 }, owner, sends: { waitingSends: () => ({}) }, cacheNamespace: "unit",
    openingPage: () => null, onBranchLeft() {}, onRead() {} });
  pages.enforceWindow = () => {};
  return { owner, pages };
}
let end = 0;
const told = (c, entries) => c.pages.takePage(entries, { from: end, to: end += entries.length, isNews: true });
const titleChange = (title, at, id = `t-${at}`) => ({ type: "title_change", id, parentId: null, timestamp: new Date(at).toISOString(), title });

test("a title_change entry renames the header at once, before any listing refresh", () => {
  const p = props();
  assert.equal(h1(header(p)), "Synthetic header fixture");
  told(controller(p.store), [titleChange("Renamed from the transcript", 2_000)]);
  assert.equal(p.store.getState().sessions[0].title, "Renamed from the transcript");
  const html = header(p);
  assert.equal(h1(html), "Renamed from the transcript");
});

test("the newest rename wins; an older page or an older entry never rolls it back", () => {
  const p = props();
  const c = controller(p.store);
  told(c, [titleChange("First name", 1_000), titleChange("Second name", 3_000)]);
  assert.equal(p.store.getState().sessions[0].title, "Second name");
  told(c, [titleChange("Stale echo", 2_000)]);
  assert.equal(p.store.getState().sessions[0].title, "Second name", "older tail entry");
  // Backward pages (loadEarlier) hold older names than the listing already has.
  c.owner.adoptSessionModelEntries([titleChange("From an older page", 5_000)], true);
  assert.equal(p.store.getState().sessions[0].title, "Second name", "backward page");
});

test("a rename confirmed by /rename patches only its own row", () => {
  const store = createOmpStore();
  store.setState({ sessions: [{ path: PATH, title: "Old" }, { path: "/tmp/other.jsonl", title: "Other" }] });
  const before = store.getState().sessions;
  store.getState().setSessionTitle(PATH, "New");
  assert.deepEqual(store.getState().sessions.map((row) => row.title), ["New", "Other"]);
  assert.equal(store.getState().sessions[1], before[1], "untouched row keeps its identity");
  const same = store.getState().sessions;
  store.getState().setSessionTitle(PATH, "New");
  assert.equal(store.getState().sessions, same, "an unchanged title publishes nothing");
});
