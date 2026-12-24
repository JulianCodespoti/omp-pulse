// Machine-specific inputs for the browser and model-backed suites, resolved in
// one place so the same suite runs on any machine.
//
// Every knob has an environment override; without one the suites resolve what
// this repo ships (web/node_modules) and fall back to sensible defaults.
//
//   OMP_PULSE_PUPPETEER    puppeteer module file      $OMP_PULSE_OMP_MODULES → web/node_modules
//   OMP_PULSE_WS           ws module file             $OMP_PULSE_OMP_MODULES → web/node_modules
//   OMP_PULSE_OMP_MODULES  node_modules dir of an omp checkout to borrow puppeteer-core/ws from (optional)
//   OMP_PULSE_CHROMIUM     browser executable         puppeteer default → /usr/bin/chromium
//   OMP_PULSE_HEADLESS_SHELL  chrome-headless-shell   the one Playwright keeps beside that browser → none
//   OMP_PULSE_TEST_MODEL   provider/id                Muse Contributor when offered, else a cheap one

import { existsSync, readdirSync } from "fs";
import { createRequire } from "module";
import { join } from "path";
import { fileURLToPath } from "url";
import { spawn, execFileSync } from "child_process";
import { recordCoverage, recordingArgs } from "./coverage.mjs";

const env = process.env;
const WEB = fileURLToPath(new URL("../../web/", import.meta.url));
const webRequire = createRequire(join(WEB, "package.json"));

const ompModule = (file) => (env.OMP_PULSE_OMP_MODULES ? join(env.OMP_PULSE_OMP_MODULES, file) : null);

function resolveModule(override, ompFile, names) {
  if (override) return override;
  if (ompFile && existsSync(ompFile)) return ompFile;
  for (const name of names) {
    try {
      return webRequire.resolve(name);
    } catch {}
  }
  throw new Error(`none of ${names.join(", ")} is installed in web/ (run npm ci there) and no override is set`);
}

let puppeteerModule;
let bundledChromium;
/** The puppeteer API; puppeteer-core and full puppeteer are interchangeable here. */
export async function loadPuppeteer() {
  if (puppeteerModule) return puppeteerModule;
  puppeteerModule = await import(
    resolveModule(
      env.OMP_PULSE_PUPPETEER,
      ompModule("puppeteer-core/lib/puppeteer/puppeteer-core.js"),
      ["puppeteer-core", "puppeteer"],
    )
  ).then((m) => m.default || m);
  try {
    // Sync in older releases, async since; puppeteer-core has no browser of
    // its own and throws, full puppeteer names the one it downloaded.
    const path = await puppeteerModule.executablePath();
    if (path && existsSync(path)) bundledChromium = path;
  } catch {}
  return puppeteerModule;
}

/** The `ws` WebSocket class (Node's built-in WebSocket has no `.on`). */
export async function loadWs() {
  return import(resolveModule(env.OMP_PULSE_WS, ompModule("ws/index.js"), ["ws"])).then(
    (m) => m.default || m,
  );
}

/** Browser executable for `puppeteer.launch`; call after `loadPuppeteer()`. */
export function chromium() {
  return env.OMP_PULSE_CHROMIUM || bundledChromium || "/usr/bin/chromium";
}

/**
 * Chromium's headless shell, or null. Unlike the browser it draws a frame when it is told to, so it can stand in for a
 * screen that is faster than 60 Hz. `npx playwright install chromium-headless-shell` puts it beside Playwright's Chromium.
 */
export function headlessShell() {
  if (env.OMP_PULSE_HEADLESS_SHELL) return env.OMP_PULSE_HEADLESS_SHELL;
  const [, cache, build] = /^(.+)\/chromium(-\d+)\//.exec(chromium()) ?? [];
  const home = cache && join(cache, `chromium_headless_shell${build}`);
  if (!home || !existsSync(home)) return null;
  return readdirSync(home).map((dir) => join(home, dir, "chrome-headless-shell")).find(existsSync) ?? null;
}

/**
 * A Chromium with a profile of its own, which goes when it is closed. `args` are added to the flags every suite needs.
 *
 * Every browser here is driven through a `pipe`, whose end it notices. Over a port it does not: one whose suite had been
 * killed went on drawing its page for 15 hours, with 2 GB of memory.
 *
 * @param {import("puppeteer-core").LaunchOptions} [options]
 */
export async function launchBrowser({ args = [], ...options } = {}) {
  const puppeteer = await loadPuppeteer();
  return recordCoverage(await puppeteer.launch({
    headless: true, pipe: true, executablePath: chromium(), ...options, args: ["--no-sandbox", "--disable-dev-shm-usage", ...recordingArgs, ...args],
  }));
}

/**
 * The web app of the test daemon at `base`: the client that a deploy would ship, which the daemon serves
 * (e2e/with-test-daemon.sh). With `vite: true` it is `web/src` through vite instead, for suites that import
 * `/src/...` modules in the page. That compiles the app again for each page, so take it for nothing else.
 *
 * @param {{ base: string, vite?: boolean }} options
 * @returns {Promise<{ url: string, stop: () => void }>}
 */
export async function startWebApp({ base, vite = false }) {
  if (!vite) return { url: new URL("/app/", base).href, stop() {} };
  // The port is vite's own to pick. Suites used to look for a free one first and start vite on it: of two at a time
  // both saw the same port free, and the one whose vite moved on tested the other's daemon.
  const child = spawn(process.execPath, [join(WEB, "node_modules/vite/bin/vite.js"), "--host", "127.0.0.1", "--port", "0"], {
    cwd: WEB,
    env: { ...env, OMP_PULSE_WEB_TARGET: base, NO_COLOR: "1" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const stop = () => child.kill("SIGTERM");
  const url = await new Promise((resolve, reject) => {
    let said = "";
    // Read to the end: a full pipe would stop vite.
    child.stdout.on("data", (chunk) => {
      said += chunk;
      const [found] = /http:\/\/127\.0\.0\.1:\d+\//.exec(said) ?? [];
      if (found) resolve(found);
    });
    child.once("exit", () => reject(new Error(`vite did not come up:\n${said}`)));
  });
  return { url, stop };
}

/** The model the model-backed suites were written against. */
export const LAPTOP_MODEL = { provider: "opencode-go", id: "muse-spark-1.3-contributor" };
const CHEAP_MODELS = ["anthropic/claude-haiku-4-5", "anthropic/claude-haiku-4-5-20251001", "openai/gpt-5-mini"];

function parseModel(spec) {
  const slash = spec.indexOf("/");
  if (slash <= 0 || slash === spec.length - 1) throw new Error(`OMP_PULSE_TEST_MODEL must be provider/id, not ${JSON.stringify(spec)}`);
  return { provider: spec.slice(0, slash), id: spec.slice(slash + 1) };
}

async function catalogue({ base, token, sessionPath }) {
  if (base && sessionPath) {
    const body = await fetch(`${base}/api/rpc`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sessionPath, command: "get_available_models" }),
    }).then((r) => r.json());
    const data = body.data;
    return Array.isArray(data) ? data : data?.models ?? [];
  }
  const out = execFileSync(env.OMP_BIN || "omp", ["models", "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return JSON.parse(out).models ?? [];
}

let chosenModel;
/**
 * The model for suites that make real model calls: OMP_PULSE_TEST_MODEL, else
 * Muse Contributor when the child's catalogue offers it, else a cheap model the
 * catalogue does offer. The catalogue is read from the session's child when
 * `sessionPath` is given, otherwise from `omp models`.
 *
 * @param {{ base?: string, token?: string, sessionPath?: string }} [where]
 * @returns {Promise<{ provider: string, id: string }>}
 */
export async function testModel(where = {}) {
  if (chosenModel) return chosenModel;
  if (env.OMP_PULSE_TEST_MODEL) return (chosenModel = parseModel(env.OMP_PULSE_TEST_MODEL));
  const models = await catalogue(where);
  const offered = (spec) => models.find((m) => `${m.provider}/${m.id}` === spec);
  const pick =
    offered(`${LAPTOP_MODEL.provider}/${LAPTOP_MODEL.id}`) ??
    CHEAP_MODELS.map(offered).find(Boolean) ??
    [...models].filter((m) => typeof m.cost?.input === "number").sort((a, b) => a.cost.input - b.cost.input)[0] ??
    models[0];
  if (!pick) throw new Error("the model catalogue is empty; set OMP_PULSE_TEST_MODEL=provider/id");
  return (chosenModel = { provider: pick.provider, id: pick.id });
}
