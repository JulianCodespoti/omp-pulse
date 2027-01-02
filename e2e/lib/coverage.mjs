// Which functions of the web client a suite really ran, from the browser itself
// (V8's precise coverage). e2e/lib/affected.mjs turns that into what the suite
// depends on. On whenever e2e/lib/run.mjs asks for it (OMP_PULSE_E2E_COVERAGE).
//
// Not seen: what a page does while it is being closed. A suite that depends on
// that and on nothing else of a function is left to hosted CI.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const { OMP_PULSE_E2E_COVERAGE: FOLDER } = process.env;
let files = 0;

/**
 * Chromium gives a page a new frame each time it is loaded, and with the old one
 * goes the record of all that ran before: a suite that reloads looked as if it
 * had done nothing until then. These keep the frame.
 */
const KEEP = "--disable-features=RenderDocument,BackForwardCache";
export const recordingArgs = FOLDER ? [KEEP] : [];

/** Whether `launch`ed browsers keep the whole record. Asked once for each build of the browser: a feature's name can change. */
export async function keepsRecord(launch) {
  const server = createServer((request, response) => {
    response.setHeader("content-type", request.url === "/run.js" ? "text/javascript" : "text/html");
    response.end(request.url === "/run.js"
      ? "function a(){} function b(){} function c(){} const n = Number(sessionStorage.n ?? 0); sessionStorage.n = n + 1; [a, b, c][n]();"
      : "<script src=/run.js></script>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const browser = await launch({ headless: true, args: ["--no-sandbox", KEEP] });
  try {
    const page = await browser.newPage(), cdp = await page.createCDPSession();
    await cdp.send("Profiler.enable");
    await cdp.send("Profiler.startPreciseCoverage", { callCount: false, detailed: false });
    await page.goto(url);
    await page.reload();
    await page.goto("about:blank");
    await page.goto(`${url}?again`);
    const { result } = await cdp.send("Profiler.takePreciseCoverage");
    const ran = new Set(result.flatMap(({ functions }) => functions.filter(({ ranges }) => ranges[0].count).map(({ functionName }) => functionName)));
    return ["a", "b", "c"].every((name) => ran.has(name));
  } finally {
    await browser.close();
    server.close();
  }
}

/** The script itself, for one that is served only while the suite runs (vite). */
const textOf = (url) => fetch(url).then((r) => (r.ok ? r.text() : null), () => null);

async function record(page) {
  const cdp = await page.createCDPSession();
  await cdp.send("Profiler.enable");
  await cdp.send("Profiler.startPreciseCoverage", { callCount: false, detailed: false });
  // A worker has run something by the time it can be asked, so all of it counts.
  const workers = new Set();
  page.on("workercreated", (worker) => workers.add(worker.url()));
  // The one thing of Pulse's that stands in a frame with an address: a page of the computer, with Pulse's script in it.
  let previews = false;
  page.on("framenavigated", (frame) => { previews ||= frame !== page.mainFrame() && frame.url().startsWith("http"); });
  let saved;
  const save = () => saved ??= (async () => {
    const { result } = await cdp.send("Profiler.takePreciseCoverage");
    const scripts = await Promise.all(result.filter(({ url }) => /^http/.test(url)).map(async ({ url, functions }) => ({
      url,
      text: /\/src\/|\/@/.test(new URL(url).pathname) ? await textOf(url) : undefined,
      // Start, end and whether it ran, one after the other.
      functions: functions.flatMap(({ ranges: [{ startOffset, endOffset, count }] }) => [startOffset, endOffset, count ? 1 : 0]),
    })));
    writeFileSync(join(FOLDER, `${process.pid}-${files++}.json`), JSON.stringify({ scripts, workers: [...workers], previews }));
  })();
  const close = page.close.bind(page);
  page.close = async (...args) => {
    await save();
    return close(...args);
  };
  return save;
}

/** Write down something about a suite besides what its pages ran. */
function note(facts) {
  if (!FOLDER) return;
  mkdirSync(FOLDER, { recursive: true });
  writeFileSync(join(FOLDER, `note-${process.pid}-${files++}.json`), JSON.stringify({ scripts: [], workers: [], ...facts }));
}

/** For a suite that serves the client's scripts under other names, by name, with every position in them the same. */
export const recordCopies = (copies) => note({ copies });

/**
 * For a suite that bundles parts of the client itself and shows them in a browser of its own: the modules in the bundle, all of
 * each. A plugin for that build.
 */
export function recordBundle() {
  const modules = new Set();
  return {
    name: "record-bundle",
    moduleParsed({ id }) { modules.add(id.split("?")[0]); },
    buildEnd() { note({ files: [...modules] }); },
  };
}

/** Record every page of `browser` that is opened from here on, until it or the browser is closed. */
export async function recordCoverage(browser) {
  if (!FOLDER) return browser;
  // There until the browser is closed and everything is saved: a suite that leaves it open, or a page that ran something
  // before it was watched, must not look like one that ran nothing.
  const unknown = join(FOLDER, `unknown-${process.pid}-${files++}`);
  mkdirSync(FOLDER, { recursive: true });
  writeFileSync(unknown, "");
  let complete = true;
  const saves = [];
  const watched = new WeakSet();
  const watch = async (page) => {
    if (!page || watched.has(page)) return page;
    watched.add(page);
    // Another site is another process, with a record of its own.
    const hosts = new Set();
    page.on("framenavigated", (frame) => {
      if (frame !== page.mainFrame() || !frame.url().startsWith("http")) return;
      if (hosts.add(new URL(frame.url()).hostname).size > 1) complete = false;
    });
    saves.push(await record(page));
    return page;
  };
  const patch = (owner) => {
    const newPage = owner.newPage.bind(owner);
    owner.newPage = async (...args) => watch(await newPage(...args));
  };
  patch(browser);
  const createBrowserContext = browser.createBrowserContext.bind(browser);
  browser.createBrowserContext = async (...args) => {
    const context = await createBrowserContext(...args);
    patch(context);
    const close = context.close.bind(context);
    context.close = async () => {
      await Promise.all((await context.pages()).map((page) => page.close()));
      return close();
    };
    return context;
  };
  // Opened by the page itself: it may have run something before it was seen here.
  browser.on("targetcreated", (target) => {
    if (target.type() === "page" && target.opener()) complete = false;
  });
  const close = browser.close.bind(browser);
  browser.close = async () => {
    await Promise.all(saves.map((save) => save().catch(() => { complete = false; })));
    if (complete) rmSync(unknown);
    return close();
  };
  return browser;
}
