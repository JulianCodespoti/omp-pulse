import { JSDOM } from "../../node_modules/jsdom/lib/api.js";
import { rolldown } from "../../node_modules/rolldown/dist/index.mjs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import vm from "node:vm";
import { virtualClock } from "./virtual-clock.mjs";

export const root = fileURLToPath(new URL("../../../", import.meta.url));

// Real React state/effects/events, synthetic DOM. No layout/rendering evidence.
export async function bundleDomFixture(source, plugins = []) {
  const build = await rolldown({
    input: "dom-fixture", platform: "browser",
    resolve: { alias: { "@": resolve(root, "web/src") } },
    transform: { jsx: { runtime: "automatic" }, define: {
      "process.env.NODE_ENV": JSON.stringify("development"),
      "import.meta.env": JSON.stringify({ VITE_PROTOCOL_VERSION: 1, VITE_RELEASE_ID: "unit" }),
    } },
    plugins: [{ name: "dom-fixture-entry",
      resolveId: (id) => id === "dom-fixture" ? "\0dom-fixture" : null,
      load: (id) => id === "\0dom-fixture" ? source : null,
    }, ...plugins, {
      // pdf.js needs a real canvas, a worker and Vite's `?worker` imports. jsdom
      // has none, and inlined it would add 2 MB to every fixture that can open
      // a file. e2e/browser/verify-file-viewers.mjs draws real PDFs.
      name: "no-pdf",
      resolveId: (id) => id.endsWith("/viewers/PdfView") || id === "./PdfView" ? "\0no-pdf" : null,
      load: (id) => id === "\0no-pdf" ? "export const PdfView = () => null;" : null,
    }],
  });
  try {
    return (await build.generate({ format: "iife", codeSplitting: false })).output[0].code;
  } finally { await build.close(); }
}

// Assert on strings and booleans, never on rendered DOM nodes: a failing
// assert renders its operands without custom inspectors, and a node's React
// fiber keys reach the whole tree. One such failure grew past 6 GB and got
// the phone app killed (2026-10-14).
//
// `standstill`: the window's time passes only through `clock.pass(ms)`.
// `before`: a script to run ahead of the bundle. Put into the bundle, what differs per test would have it compiled for each.
export function createDomFixture(code, { standstill = false, before = "" } = {}) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: "http://synthetic.invalid/", runScripts: "outside-only", pretendToBeVisual: true,
  });
  const w = dom.window;
  const clock = standstill ? virtualClock(w) : null;
  // Scheduling adapter only; jsdom does not implement browser MessageChannel. React ends every `act` with a
  // message, which takes a turn of the event loop but no time.
  const soon = clock ? setImmediate : (deliver) => w.setTimeout(deliver, 0);
  w.MessageChannel = class {
    constructor() {
      this.port1 = { onmessage: null };
      this.port2 = { postMessage: () => { soon(() => this.port1.onmessage?.()); } };
    }
  };
  w.IS_REACT_ACT_ENVIRONMENT = true;
  const blocked = [];
  const deny = (kind) => { blocked.push(kind); throw new Error(`Network prohibited: ${kind}`); };
  w.fetch = () => deny("fetch");
  w.WebSocket = class { constructor() { deny("WebSocket"); } };
  w.XMLHttpRequest = class { constructor() { deny("XMLHttpRequest"); } };
  w.navigator.sendBeacon = () => deny("sendBeacon");
  w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  w.ResizeObserver = w.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.scrollTo = () => {};
  try { w.eval(before); compiled(code).runInContext(dom.getInternalVMContext()); } catch (error) { w.close(); throw error; }
  return { window: w, clock, blocked, close: () => w.close() };
}

// A test file mounts one bundle into many fresh windows. `window.eval` made V8
// parse and compile the whole bundle (often several MB) again for each one;
// a compiled script runs in any context, so compile each bundle once.
const scripts = new Map();
function compiled(code) {
  let script = scripts.get(code);
  if (!script) scripts.set(code, (script = new vm.Script(code, { filename: "dom-fixture.js" })));
  return script;
}
