// What was passed, and with which files: a test that used only files which are
// still the same would only pass again (web/test/run.mjs, scripts/ci.sh --changed).

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { digest, ROOT } from "./digest.mjs";
import { Sources } from "./sources.mjs";

const now = new Map();
let sources;

/** What `use` ("file web/src/a.ts", as record.mjs writes it) comes to at present. */
function present(use) {
  if (!now.has(use)) now.set(use, look(use));
  return now.get(use);
}
/** Vite looks into `web/` itself, where packages and builds come and go. */
function namesBelow(folder) {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    if (/^(node_modules|dist|\..*)$/.test(entry.name)) return [];
    return [entry.name, ...(entry.isDirectory() ? namesBelow(join(folder, entry.name)).map((name) => `${entry.name}/${name}`) : [])];
  });
}
function look(use) {
  const [, kind, path] = /^(\w+) (.*)$/s.exec(use), full = join(ROOT, path);
  if (!existsSync(full)) return "";
  if (kind === "there") return "yes";
  if (!statSync(full).isDirectory()) return digest(readFileSync(full));
  const names = kind === "file" ? ["folder"] : namesBelow(full).sort();
  return digest(...names, ...(kind === "tree" ? names.map((name) => join(full, name)).filter((path) => statSync(path).isFile()).map((path) => readFileSync(path)) : []));
}

export const allSources = () => sources ??= new Sources();

/** Results by name in one file. `always` is what every one of them depends on. */
export class Passed {
  constructor(file, always) {
    this.path = join(ROOT, file);
    this.always = always;
    const kept = existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) : {};
    this.results = kept.always === always ? kept.results : {};
    this.notes = kept.notes ?? {};
  }

  /** Why `name` has to run, or null when it would only pass again. */
  reason(name) {
    const uses = this.results[name];
    if (!uses) return "has not passed here";
    const unknown = Object.keys(uses).find((use) => use.startsWith("unknown "));
    if (unknown) return unknown.slice(8);
    const [gone] = this.gone(name);
    return gone ? `${gone.split(" ")[0]} changed` : null;
  }

  /** What `name` used and is not there any more, as "path hash". */
  gone(name) {
    return Object.entries(this.results[name] ?? {}).flatMap(([use, was]) => {
      const [kind, path] = use.split(" ");
      if (kind === "unknown") return [];
      if (Array.isArray(was)) return was.filter((hash) => !allSources().has(path, kind, hash)).map((hash) => `${path} ${hash}`);
      return present(use) === was ? [] : [`${path} ${was}`];
    });
  }

  /** The hash of every piece that anything passed with. */
  get known() { return new Set(Object.values(this.results).flatMap((uses) => Object.values(uses).flat())); }

  /** `uses` are lines that record.mjs wrote, `notes` what to know about it the next time, changed or not. */
  pass(name, uses, notes) {
    const result = this.results[name] = {};
    for (const use of [...new Set(uses)].sort()) {
      const [kind, path, hash] = use.split(" ");
      if (kind === "function" || kind === "effects") (result[`${kind} ${path}`] ??= []).push(hash);
      else result[use] = kind === "unknown" ? "" : present(use);
    }
    this.notes[name] = notes;
  }

  fail(name) { delete this.results[name]; }

  save() {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, JSON.stringify({ always: this.always, notes: this.notes, results: this.results }));
  }
}
