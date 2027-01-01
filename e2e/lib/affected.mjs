// Which suites a change can affect. A suite that passed, and of whose inputs
// nothing has changed since, would only pass again, so `e2e/run.sh --changed`
// leaves it out.
//
// The inputs of a suite are what it really used the last time it passed:
//
// - the functions of the web client that the browser ran for it, and what the
//   files it loaded do when they are loaded (coverage.mjs,
//   scripts/test/sources.mjs). A function it never entered can change without it;
// - if it opened a page in a preview, all of the script that Pulse puts there
//   (web/src/preview-agent): what of it ran is not recorded;
// - the daemon, all of it: the identity of its sources;
// - everything else the client is made from (styles, the page, packages), the
//   suite and the helpers it imports, the harness, omp and the browser.
//
// INVARIANT: when it is not known what a suite used, it runs. A page whose
// record was lost, a script without a source map, a worker that was already
// going: each counts as everything it might have used.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix } from "node:path";
import { keepsRecord } from "./coverage.mjs";
import { chromium, loadPuppeteer } from "./env.mjs";
import { digest, ROOT } from "../../scripts/test/digest.mjs";
import { Script, Sources } from "../../scripts/test/sources.mjs";

/** One file for each suite: what it used when it last passed. */
const PASSED = join(ROOT, "target/e2e/passed");
/** Changes when what is written there does. */
const FORMAT = 3;

const read = (path) => readFileSync(join(ROOT, path), "utf8");
/** The client a deploy would ship, whose scripts have their source maps beside them (scripts/release/build-part.sh). */
class Client {
  #scripts = new Map();

  constructor(sources, dir) {
    this.sources = sources;
    this.dir = dir;
  }

  /** The script at /app/`path`; null for one of another build. */
  script(path) {
    if (!this.#scripts.has(path)) {
      const file = join(this.dir, path), map = join(`${this.dir}.maps`, `${basename(path)}.map`);
      // Only the bundler's own runtime has no map.
      const { sources, mappings } = existsSync(map) ? JSON.parse(readFileSync(map, "utf8")) : { sources: [], mappings: "" };
      this.#scripts.set(path, existsSync(file)
        ? new Script(this.sources, readFileSync(file, "utf8"), { sources, mappings }, (source) => source.replace(/^(\.\.\/)+/, ""))
        : null);
    }
    return this.#scripts.get(path);
  }
}

/** The files that make the client, apart from its modules. A type error or a licence changes no behaviour. */
let staticHash;
function clientSurroundings() {
  return staticHash ??= (() => {
    const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "--", "web", "protocol-version.json"], { cwd: ROOT, encoding: "utf8" })
      .split("\n").filter((path) => path && !/^web\/(test|scripts)\/|^web\/src\/.*\.tsx?$|\.md$/.test(path) && existsSync(join(ROOT, path)));
    return digest(...files.sort().flatMap((path) => [path, readFileSync(join(ROOT, path))]));
  })();
}

const stamp = (path) => {
  if (!existsSync(path)) return "none";
  const real = realpathSync(path), { size, mtimeMs } = statSync(real);
  return `${real} ${size} ${mtimeMs}`;
};
/** Empty where there is none: the daemon tier does without. */
const ompVersion = () => spawnSync(process.env.OMP_BIN || "omp", ["--version"], { encoding: "utf8" }).stdout ?? "";

/** The suite's own file and everything of this repository that it imports, and the harness. */
function suiteHash(suite, command) {
  const files = new Set();
  const add = (path) => {
    if (files.has(path) || !existsSync(join(ROOT, path))) return;
    files.add(path);
    if (!/\.(mjs|js|ts|tsx|jsx|py|sh)$/.test(path)) return;
    // What a comment names is not used.
    const text = read(path).replace(/^\s*(?:\/\/|\*|\/\*|#).*$/gm, "");
    for (const [, name] of text.matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g)) add(posix.join(posix.dirname(path), name));
    // A folder that it copies, as the app in dev-app.mjs is.
    for (const [, name] of text.matchAll(/["'](\.\.?\/[^"']+)["']/g)) {
      const folder = posix.join(posix.dirname(path), name);
      if (!folder.startsWith("e2e/") || !existsSync(join(ROOT, folder)) || !statSync(join(ROOT, folder)).isDirectory()) continue;
      for (const entry of readdirSync(join(ROOT, folder), { recursive: true, withFileTypes: true })) if (entry.isFile()) add(join(entry.parentPath, entry.name).slice(ROOT.length));
    }
    // Named in any other way: read, run, or handed to omp.
    for (const [name] of text.matchAll(/\b[\w-]+\.(?:mjs|ts|jsx|py|sh|json)\b/g)) {
      for (const dir of [posix.dirname(path), "e2e/lib", "e2e/omp/fixtures"]) if (name !== posix.basename(path)) add(posix.join(dir, name));
    }
  };
  add(suite);
  add("e2e/with-test-daemon.sh");
  for (const part of command) if (part.startsWith("e2e/")) add(part);
  return digest(command.filter((part) => !part.startsWith("/")).join(" "), ...[...files].sort().flatMap((path) => [path, read(path)]));
}

let toolsHash;
/**
 * What is not in this repository. Of omp its version: on a computer where omp is worked on as well, it is built many times a
 * day, and that is no part of a change to Pulse. A tier that is run whole still finds what such a build breaks.
 */
const tools = () => toolsHash ??= digest(ompVersion(), stamp(chromium()), process.version);

/** Whether this browser can be trusted with the record, remembered for its build. */
async function trusted() {
  const path = join(dirname(PASSED), "browser.json"), build = digest(stamp(chromium()), read("e2e/lib/coverage.mjs"));
  const known = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  if (known.build === build) return known.keeps;
  const puppeteer = await loadPuppeteer();
  const keeps = await keepsRecord((options) => puppeteer.launch({ pipe: true, executablePath: chromium(), ...options }));
  if (!keeps) console.log("  this browser forgets what ran before a reload, so --changed cannot leave out browser suites (e2e/lib/coverage.mjs)");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ build, keeps }));
  return keeps;
}

const fileOf = (suite) => join(PASSED, `${suite.replaceAll("/", "-")}.json`);

const usedBy = (suite) => (existsSync(fileOf(suite)) && JSON.parse(readFileSync(fileOf(suite), "utf8")).used) || {};

export class Affected {
  /** `client` and `daemon` are the parts that the suites run against, `browser` whether any of them opens a page. */
  static async of({ client, daemon, browser }) {
    const affected = new Affected({ client, daemon });
    affected.trusted = !browser || await trusted();
    return affected;
  }

  constructor({ client, daemon }) {
    this.sources = new Sources();
    this.client = new Client(this.sources, client);
    this.daemon = basename(daemon);
  }

  #around(suite, command) {
    // Suites of the other tiers open no page.
    return { format: FORMAT, daemon: this.daemon, client: suite.startsWith("e2e/browser/") ? clientSurroundings() : "", suite: suiteHash(suite, command), tools: tools() };
  }

  /** Why `suite` has to run, in a few words, or null when it would only pass again. */
  reason(suite, command) {
    const path = fileOf(suite);
    if (!existsSync(path)) return "has not passed here";
    const { around, used } = JSON.parse(readFileSync(path, "utf8"));
    const now = this.#around(suite, command);
    const names = { format: "the way this is worked out", daemon: "the daemon", client: "styles, the page or packages", suite: "the suite or its helpers", tools: "omp, the browser or node" };
    for (const key in now) if (around[key] !== now[key]) return `${names[key]} changed`;
    if (!used) return "it is not known what it uses";
    const [gone] = this.gone(suite);
    return gone ? `${gone.split(" ")[0].replace("web/src/", "")} changed` : null;
  }

  /** What `suite` ran of the client and is not there any more, as "path hash". */
  gone(suite) {
    return Object.entries(usedBy(suite)).flatMap(([file, pieces]) => pieces.flatMap(([kind, ...hashes]) =>
      hashes.filter((hash) => !this.sources.has(file, kind, hash)).map((hash) => `${file} ${hash}`)));
  }

  /** The hash of every piece of the client that any of `suites` passed with. */
  known(suites) { return new Set(suites.flatMap((suite) => Object.values(usedBy(suite)).flat(2))); }

  /** Remember that `suite` passed, and from the browser's records in `folder` what it used. */
  passed(suite, command, folder) {
    mkdirSync(PASSED, { recursive: true });
    writeFileSync(fileOf(suite), JSON.stringify({ around: this.#around(suite, command), used: this.#used(suite, folder) }));
  }

  #used(suite, folder) {
    const records = existsSync(folder) ? readdirSync(folder) : [];
    // Its browser was not started by `launchBrowser`, so nobody was watching.
    if (suite.startsWith("e2e/browser/") && (!records.length || !this.trusted)) return null;
    if (records.some((name) => name.startsWith("unknown"))) return null;
    const loaded = new Set(), whole = new Set(), ran = new Map();
    const add = (file, fn) => {
      if (!ran.has(file)) ran.set(file, new Set());
      ran.get(file).add(fn);
    };
    const inline = new Map();
    const read = records.map((record) => JSON.parse(readFileSync(join(folder, record), "utf8")));
    const copies = Object.assign({}, ...read.map((record) => record.copies));
    /** The script that a page loaded from `pathname`, or null. */
    const loadedFrom = (pathname) => {
      const path = pathname.slice("/app/".length);
      return this.client.script(copies[path] ?? path);
    };
    if (read.some(({ previews }) => previews)) {
      const folder = "web/src/preview-agent/";
      for (const name of readdirSync(join(ROOT, folder))) whole.add(this.sources.file(folder + name));
    }
    for (const { scripts, workers, files = [] } of read) {
      for (const path of files) {
        const file = path.startsWith(ROOT) && this.sources.file(path.slice(ROOT.length));
        if (file) whole.add(file);
      }
      for (const { url, text, functions } of scripts) {
        const { pathname } = new URL(url);
        let script;
        if (pathname.startsWith("/app/assets/")) {
          script = loadedFrom(pathname);
          if (!script) return null;
        } else if (pathname.startsWith("/src/")) {
          // Compiled by vite for this suite, with its map in it.
          const path = `web${pathname}`, [, map] = /\/\/# sourceMappingURL=data:application\/json;(?:charset=utf-8;)?base64,(\S+)\s*$/.exec(text ?? "") ?? [];
          if (!this.sources.file(path)) continue;
          if (!map) { whole.add(this.sources.file(path)); continue; }
          if (!inline.has(url)) inline.set(url, new Script(this.sources, text, JSON.parse(Buffer.from(map, "base64").toString()), () => path));
          script = inline.get(url);
        }
        if (!script) continue;
        for (const file of script.files) loaded.add(file);
        script.mark(functions, add);
      }
      for (const url of workers) {
        const { pathname } = new URL(url, "http://x");
        const script = pathname.startsWith("/app/assets/") ? loadedFrom(pathname) : null;
        // One of another build, or in development, where it is a tree of modules nobody has a list of.
        if (!script && /^\/(app\/assets|src)\//.test(pathname)) return null;
        for (const file of script?.files ?? []) whole.add(file);
      }
    }
    const used = {};
    const note = (file, kind, hashes) => { if (hashes.length) (used[file.path] ??= []).push([kind, ...new Set(hashes)]); };
    for (const file of loaded) note(file, "effects", [this.sources.effectsHash(file)]);
    for (const file of whole) note(file, "whole", [this.sources.wholeHash(file)]);
    for (const [file, fns] of ran) note(file, "function", [...fns].map((fn) => this.sources.functionHash(file, fn)));
    return used;
  }
}
