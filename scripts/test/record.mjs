// Preloaded into a test (`node --import`), it writes down what of this repository
// the test used, so that scripts/test/unchanged.mjs can tell when it would only
// pass again:
//
// - which functions of the web client it ran, from V8's own coverage, also inside
//   the bundles that tests make (scripts/test/sources.mjs);
// - every other file that node loaded, or that the test read or looked for.
//
// INVARIANT: what cannot be followed counts as all it might have used, and a test
// that did something which cannot be told at all is unknown and always runs. A
// child that is not node is one of those things.

import childProcess from "node:child_process";
import fs from "node:fs";
import { Session } from "node:inspector";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ROOT } from "./digest.mjs";
import { Script, Sources } from "./sources.mjs";

const { OMP_PULSE_TEST_RECORD: FOLDER } = process.env;
const { appendFileSync, readFileSync } = fs;
const used = new Set();
/** What is looked up from here on is this file's own work. */
let over = false;

/** `path` as this repository names it, or null for anything else than its sources. */
function ours(path) {
  if (path instanceof URL || (typeof path === "string" && path.startsWith("file:"))) path = fileURLToPath(path);
  if (typeof path !== "string") return null;
  const inside = relative(ROOT, resolve(path));
  return !inside || inside.startsWith("..") || isAbsolute(inside) || /(^|[\\/])(node_modules|\.git|target)([\\/]|$)/.test(inside) ? null : inside.split(sep).join("/");
}
/** `kind` is "file" for its contents, "dir" for the names in it, "tree" for both, "there" for whether it exists. */
function use(kind, path) {
  const name = over ? null : ours(path);
  if (name) used.add(`${kind} ${name}`);
}
const unknown = (why) => used.add(`unknown ${why}`);

function watch(module, kind, names) {
  for (const name of names) {
    const real = module[name];
    if (typeof real !== "function") continue;
    module[name] = Object.assign(function (path, ...rest) {
      use(kind, path);
      return real.call(this, path, ...rest);
    }, real);
  }
}
watch(fs, "file", ["readFileSync", "readFile", "createReadStream", "openSync", "open", "copyFileSync", "copyFile"]);
watch(fs, "dir", ["readdirSync", "readdir", "opendirSync"]);
watch(fs, "tree", ["cpSync", "cp"]);
watch(fs, "there", ["existsSync", "statSync", "lstatSync", "stat", "accessSync", "access"]);
watch(fs.promises, "file", ["readFile", "open", "copyFile"]);
watch(fs.promises, "dir", ["readdir", "opendir"]);
watch(fs.promises, "tree", ["cp"]);
watch(fs.promises, "there", ["stat", "lstat", "access"]);
for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "fork"]) {
  const real = childProcess[name];
  childProcess[name] = Object.assign(function (command, ...rest) {
    // This preload is in NODE_OPTIONS, so a node child keeps its own record.
    if (name !== "fork" && !/^node(\.exe)?$/.test(basename(String(command)))) unknown(`runs ${basename(String(command))}`);
    return real.call(this, command, ...rest);
  }, real);
}
for (const name of ["exec", "execSync"]) {
  const real = childProcess[name];
  childProcess[name] = Object.assign(function (...args) { unknown("runs a shell"); return real.apply(this, args); }, real);
}
syncBuiltinESMExports();

const isClient = (path) => /^web\/src\/.*\.tsx?$/.test(path ?? "");
/** What the test bundled: the code, its source map, and the client's modules in it. */
const bundles = [];

/** Bundlers read their inputs themselves, out of node's sight, so they are asked. */
globalThis.__recordBundler = (rolldown) => async (options) => {
  const modules = new Set();
  const bundle = await rolldown({ ...options, plugins: [options.plugins, {
    name: "record-modules",
    moduleParsed({ id, code }) {
      // An id that is no path is a module the test wrote itself.
      const path = isAbsolute(id) ? ours(id.split("?")[0]) : null;
      // One that a plugin of the test has rewritten may differ anywhere.
      if (isClient(path) && code === readFileSync(join(ROOT, path), "utf8")) modules.add(path);
      else if (path) used.add(`file ${path}`);
    },
  }] });
  const seen = (make) => async (output) => {
    const result = await make({ ...output, sourcemap: output?.sourcemap || "hidden" });
    for (const chunk of result.output) if (chunk.type === "chunk") bundles.push({ code: chunk.code, map: chunk.map, modules });
    // The test sees the files it asked for.
    return output?.sourcemap ? result : { output: result.output.filter(({ fileName }) => !fileName.endsWith(".map")) };
  };
  return new Proxy(bundle, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key === "generate" || key === "write") return seen(value.bind(target));
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
};
const BUNDLER = pathToFileURL(join(ROOT, "web/node_modules/rolldown/dist/index.mjs")).href;
registerHooks({
  load(url, context, next) {
    // The client's own modules are followed by what runs in them.
    if (url.startsWith("file:") && !isClient(ours(url.split("?")[0]))) use("file", url.split("?")[0]);
    if (url === BUNDLER) {
      return { format: "module", shortCircuit: true, source: `
        import * as real from ${JSON.stringify(`${BUNDLER}?real`)};
        export * from ${JSON.stringify(`${BUNDLER}?real`)};
        export const rolldown = globalThis.__recordBundler(real.rolldown);` };
    }
    return next(url, context);
  },
});

const inspector = new Session();
inspector.connect();
inspector.post("Profiler.enable");
inspector.post("Profiler.startPreciseCoverage", { callCount: false, detailed: false });

/** A source map names its sources from wherever the bundle would have been written. */
const clientPath = (source) => source.includes("node_modules") ? source : source.replace(/^.*?(?=src\/)/, "web/");

/** What of the client ran, by the coverage of `scripts`. */
function followClient(scripts) {
  const sources = new Sources();
  const ran = (file, fn) => used.add(`function ${file.path} ${sources.functionHash(file, fn)}`);
  const loaded = (file) => used.add(`effects ${file.path} ${sources.effectsHash(file)}`);
  const made = new Map();
  const length = (functions) => Math.max(0, ...functions.map(({ ranges: [range] }) => range.endOffset));
  let lost = false;
  for (const { url, functions } of scripts) {
    if (url.startsWith("node:") || !functions.length) continue;
    const path = url.startsWith("file:") ? ours(url.split("?")[0]) : null;
    if (isClient(path)) {
      // Node only blanks the types out, so every position is still the source's.
      const file = sources.file(path);
      loaded(file);
      for (const { ranges: [{ startOffset, count }] } of functions) {
        const fn = count ? file.functionAt(startOffset) : -1;
        if (fn >= 0) ran(file, fn);
      }
      continue;
    }
    if (url.startsWith("file:") && (path || url.includes("/node_modules/") || !bundles.length)) continue;
    // A bundle that was run, under whatever name: told by its length.
    const same = bundles.filter(({ code }) => code.length === length(functions));
    // jsdom evaluates pieces of its own. A bundle that the test has edited is about as long as it was.
    if (!same.length) { lost ||= bundles.some(({ code }) => length(functions) > code.length / 2); continue; }
    for (const bundle of same) {
      if (!made.has(bundle)) made.set(bundle, new Script(sources, bundle.code, bundle.map, clientPath));
      const script = made.get(bundle);
      script.files.forEach(loaded);
      script.mark(functions.flatMap(({ ranges: [{ startOffset, endOffset, count }] }) => [startOffset, endOffset, count ? 1 : 0]), ran);
    }
  }
  // Something ran that no bundle accounts for: it may be a bundle that was changed first.
  for (const bundle of bundles) if (lost || !made.has(bundle)) for (const path of bundle.modules) used.add(`file ${path}`);
}

process.on("exit", () => {
  over = true;
  inspector.post("Profiler.takePreciseCoverage", (error, { result } = {}) => {
    if (error) unknown("coverage failed");
    else followClient(result);
  });
  appendFileSync(join(FOLDER, `${process.pid}`), [...used, `memory ${process.resourceUsage().maxRSS * 1024}`, ""].join("\n"));
});
