// The web client's sources as pieces that can change by themselves: every
// function, and what each file does when it is loaded. Tests are compared by the
// pieces they ran (e2e/lib/affected.mjs, web/test/run.mjs).
//
// A function is its own text without its comments and without the functions
// inside it, which are pieces of their own, together with the module-level
// values it names: a changed `const LIMIT = 5` changes everyone who reads it,
// through any chain of imports. Names are matched without regard to scope, so a
// local that is called like a constant only makes a test run once too often.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { decode } from "../../web/node_modules/@jridgewell/sourcemap-codec/dist/sourcemap-codec.mjs";
import { parseSync } from "../../web/node_modules/rolldown/dist/utils-index.mjs";
import { digest, ROOT } from "./digest.mjs";

const FUNCTION = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
/** Where a type stands: nothing there runs. */
const TYPES = new Set(["typeAnnotation", "typeParameters", "typeArguments", "returnType", "superTypeArguments", "implements", "decorators"]);
/** What may do something when a module-level value is worked out, rather than only name one. */
const ACTS = new Set(["CallExpression", "NewExpression", "TaggedTemplateExpression", "AwaitExpression", "AssignmentExpression", "UpdateExpression", "ImportExpression"]);

const namesIn = (pattern) => {
  if (!pattern) return [];
  switch (pattern.type) {
    case "Identifier": return [pattern.name];
    case "ObjectPattern": return pattern.properties.flatMap((p) => namesIn(p.value ?? p.argument));
    case "ArrayPattern": return pattern.elements.flatMap(namesIn);
    case "AssignmentPattern": return namesIn(pattern.left);
    case "RestElement": return namesIn(pattern.argument);
    default: return [];
  }
};
const nameOf = (node) => node.name ?? node.value;

/** Index of the first of `items`, which are in order, that starts at `start` or after it. */
function firstFrom(items, start) {
  let low = 0, high = items.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (items[middle].start < start) low = middle + 1;
    else high = middle;
  }
  return low;
}

class File {
  /** Every function, outer before inner: `parent` is an index here, `owner` the class it is a direct member of. */
  functions = [];
  /** Identifiers that are read as values, with the function each stands in (-1: the module). */
  reads = [];
  /** Module-level names: a value, or something imported. Functions are left out, for they count by being run. */
  bindings = new Map();
  exports = new Map();
  stars = [];
  /** The parts that run when the file is loaded. */
  effects = [];

  constructor(path, text) {
    this.path = path;
    this.text = text;
    const { program, comments } = parseSync(path, text);
    this.comments = comments;
    this.#walk(program, -1, null);
    this.readsOf = Map.groupBy(this.reads, (r) => r.fn);
    for (const statement of program.body) this.#top(statement);
    this.childrenOf = new Map();
    this.functions.forEach((f, i) => {
      if (!this.childrenOf.has(f.parent)) this.childrenOf.set(f.parent, []);
      this.childrenOf.get(f.parent).push(i);
    });
    this.lines = [0];
    for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) this.lines.push(i + 1);
  }

  #walk(node, fn, owner) {
    const { type } = node;
    const method = (type === "MethodDefinition" || (type === "Property" && (node.method || node.kind !== "init"))) && node.value;
    if (method || FUNCTION.has(type)) {
      this.functions.push({ start: node.start, end: node.end, parent: fn, owner });
      fn = this.functions.length - 1;
      owner = null;
    } else if (type === "ClassDeclaration" || type === "ClassExpression") owner = node;
    else if (type === "Identifier" || type === "JSXIdentifier") this.reads.push({ name: node.name, at: node.start, fn });
    else if (type === "TSTypeAliasDeclaration" || type === "TSInterfaceDeclaration") return;
    for (const key in node) {
      if (TYPES.has(key)) continue;
      const child = node[key];
      if (child === null || typeof child !== "object") continue;
      // `a.limit` and `{ limit: 1 }` name no variable.
      if (!node.computed && ((key === "property" && type === "MemberExpression") || (key === "key" && !node.shorthand))) continue;
      for (const inner of Array.isArray(child) ? child : [child]) {
        if (typeof inner?.type !== "string") continue;
        if (method && inner === method) for (const part of [...inner.params, inner.body]) part && this.#walk(part, fn, null);
        else this.#walk(inner, fn, owner);
      }
    }
  }

  #top(statement) {
    const { type } = statement;
    const value = (names, node, acts) => {
      for (const name of names) this.bindings.set(name, { node });
      if (acts) this.effects.push(node);
    };
    switch (type) {
      case "ImportDeclaration":
        if (statement.importKind === "type") return;
        if (!statement.specifiers.length) this.effects.push(statement);
        for (const s of statement.specifiers) {
          this.bindings.set(s.local.name, { from: statement.source.value, name: s.type === "ImportSpecifier" ? nameOf(s.imported) : s.type === "ImportDefaultSpecifier" ? "default" : "*" });
        }
        return;
      case "ExportAllDeclaration":
        this.stars.push(statement.source.value);
        return;
      case "ExportNamedDeclaration":
        for (const s of statement.specifiers) {
          this.exports.set(nameOf(s.exported), statement.source ? { from: statement.source.value, name: nameOf(s.local) } : { local: nameOf(s.local) });
        }
        if (statement.declaration) {
          const { declaration } = statement;
          for (const name of declaration.declarations?.flatMap((d) => namesIn(d.id)) ?? [declaration.id?.name]) this.exports.set(name, { local: name });
          this.#top(declaration);
        }
        return;
      case "ExportDefaultDeclaration":
        this.exports.set("default", { local: statement.declaration.id?.name ?? statement.declaration.name ?? "default" });
        if (statement.declaration.id || FUNCTION.has(statement.declaration.type)) this.#top(statement.declaration);
        else value(["default"], statement, this.#acts(statement.declaration));
        return;
      case "FunctionDeclaration": case "TSTypeAliasDeclaration": case "TSInterfaceDeclaration": case "EmptyStatement":
        return;
      case "ArrowFunctionExpression": case "FunctionExpression":
        return;
      case "ClassDeclaration":
        return value([statement.id?.name ?? "default"], statement, this.#acts(statement));
      case "TSEnumDeclaration":
        return value([statement.id.name], statement, false);
      case "VariableDeclaration":
        for (const declarator of statement.declarations) {
          if (declarator.init && !FUNCTION.has(declarator.init.type)) value(namesIn(declarator.id), declarator, statement.kind !== "const" || this.#acts(declarator.init));
          else if (!declarator.init) value(namesIn(declarator.id), declarator, false);
        }
        return;
      default:
        this.effects.push(statement);
    }
  }

  #acts(node) {
    if (ACTS.has(node.type)) return true;
    if (FUNCTION.has(node.type)) return false;
    return Object.entries(node).some(([key, child]) => !TYPES.has(key) && child && typeof child === "object" &&
      (Array.isArray(child) ? child : [child]).some((inner) => typeof inner?.type === "string" && this.#acts(inner)));
  }

  /** The text from `start` to `end` without comments and, with `fn`, without the functions directly inside that one. */
  own(start, end, fn) {
    const holes = [];
    for (let i = firstFrom(this.comments, start); this.comments[i]?.end <= end; i++) holes.push([this.comments[i].start, this.comments[i].end, ""]);
    if (fn !== undefined) {
      for (const i of this.childrenOf.get(fn) ?? []) {
        const f = this.functions[i];
        if (f.start >= start && f.end <= end) holes.push([f.start, f.end, "\u0001"]);
      }
    }
    let text = "", at = start;
    for (const [from, to, mark] of holes.sort((a, b) => a[0] - b[0])) {
      if (from < at) continue;
      text += this.text.slice(at, from) + mark;
      at = to;
    }
    return text + this.text.slice(at, end);
  }

  /** The functions directly in `fn`, or in any that it is in, with nothing in them that a source map would point to. */
  bareAround(fn) {
    const bare = [];
    for (; ; fn = this.functions[fn].parent) {
      for (const i of this.childrenOf.get(fn) ?? []) {
        const { start, end } = this.functions[i];
        if (!/\w/.test(this.own(start, end, i).replace(/\b(async|return|void|null|undefined|true|false)\b/g, ""))) bare.push(i);
      }
      if (fn < 0) return bare;
    }
  }

  /** What the module itself reads between `start` and `end`. */
  topReads(start, end) {
    return (this.readsOf.get(-1) ?? []).filter((r) => r.at >= start && r.at < end);
  }

  /** The innermost function around `offset`, or -1. */
  functionAt(offset) {
    let low = 0, high = this.functions.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.functions[middle].start <= offset) low = middle + 1;
      else high = middle;
    }
    let i = low - 1;
    while (i >= 0 && this.functions[i].end <= offset) i = this.functions[i].parent;
    return i;
  }
}

export class Sources {
  #files = new Map();
  #values = new Map();

  /** Of the source tree at `root`: this one, but for this file's own tests. */
  constructor(root = ROOT) {
    this.root = root;
    const src = join(root, "web/src");
    this.paths = readdirSync(src, { recursive: true }).filter((p) => /\.tsx?$/.test(p) && !p.endsWith(".d.ts")).map((p) => posix.join("web/src", p.replaceAll("\\", "/")));
  }

  /** The file at `path`, or null when it is not one of the client's. */
  file(path) {
    if (!this.#files.has(path)) {
      const real = path.startsWith("web/src/") && /\.tsx?$/.test(path) && existsSync(join(this.root, path));
      this.#files.set(path, real ? new File(path, readFileSync(join(this.root, path), "utf8")) : null);
    }
    return this.#files.get(path);
  }

  #resolve(from, source) {
    const base = source.startsWith("@/") ? `web/src/${source.slice(2)}` : source.startsWith(".") ? posix.join(posix.dirname(from), source) : null;
    if (!base) return null;
    return [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`].map((path) => this.file(path)).find(Boolean) ?? null;
  }

  /** What `name` stands for at the top of `file`: a value's text and what that names. Empty for a function. */
  #value(file, name) {
    const key = `${file.path}\0${name}`;
    if (this.#values.has(key)) return this.#values.get(key);
    this.#values.set(key, "");
    const binding = file.bindings.get(name);
    let value = "";
    if (binding?.node) {
      const { start, end } = binding.node;
      value = digest(file.own(start, end, -1), this.#named(file, file.topReads(start, end).filter((r) => r.name !== name)));
    } else if (binding) {
      const target = this.#resolve(file.path, binding.from);
      value = digest(binding.from, binding.name, target && binding.name !== "*" ? this.#exported(target, binding.name) : "");
    }
    this.#values.set(key, value);
    return value;
  }

  #exported(file, name, seen = new Set()) {
    if (seen.has(file)) return "";
    seen.add(file);
    const found = file.exports.get(name);
    if (found?.local !== undefined) return this.#value(file, found.local);
    if (found) {
      const target = this.#resolve(file.path, found.from);
      return digest(found.from, found.name, target ? this.#exported(target, found.name, seen) : "");
    }
    return file.stars.map((from) => this.#resolve(file.path, from)).filter(Boolean).map((target) => this.#exported(target, name, seen)).join("");
  }

  #named(file, reads) {
    const names = [...new Set(reads.map((r) => r.name))].filter((name) => file.bindings.has(name)).sort();
    return names.map((name) => `${name}=${this.#value(file, name)}`).join(",");
  }

  /** What function `i` of `file` is. */
  functionHash(file, i) {
    file.hashes ??= [];
    return file.hashes[i] ??= (() => {
      const { start, end, owner } = file.functions[i];
      const own = file.own(start, end, i);
      // Fields and `extends` are what a method works with, and it names neither.
      const around = owner ? file.own(owner.start, owner.end, file.functions[i].parent) : "";
      return digest(file.path, own, around, this.#named(file, file.readsOf.get(i) ?? []));
    })();
  }

  /** All of a file, for when it is not known what in it ran. */
  wholeHash(file) {
    return file.whole ??= digest("whole", file.path, file.own(0, file.text.length), this.#named(file, file.reads));
  }

  /** What loading `file` does. */
  effectsHash(file) {
    return file.effect ??= digest("effects", file.path, ...file.effects.flatMap(({ start, end }) =>
      [file.own(start, end, -1), this.#named(file, file.topReads(start, end))]));
  }

  /** Whether the piece `hash` of `path` is still there. `kind` says which of the above made it. */
  has(path, kind, hash) {
    const file = this.file(path);
    if (!file) return false;
    if (kind === "effects") return this.effectsHash(file) === hash;
    if (kind === "whole") return this.wholeHash(file) === hash;
    file.all ??= new Set(file.functions.map((_, i) => this.functionHash(file, i)));
    return file.all.has(hash);
  }
}

const lineStarts = (text) => {
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
};

/** A script that was run, as positions in it and the function of the client that each comes from. */
export class Script {
  constructor(sources, text, map, pathOf) {
    const starts = lineStarts(text);
    const files = map.sources.map((source) => sources.file(pathOf(source)));
    this.files = files.filter(Boolean);
    const points = [];
    decode(map.mappings).forEach((line, i) => {
      for (const [column, source, sourceLine, sourceColumn] of line) {
        const file = files[source];
        // A package's: not ours to follow, but it says whose function this is.
        if (!file) { points.push({ at: starts[i] + column, file: null }); continue; }
        const at = file.lines[sourceLine] + sourceColumn, fn = file.functionAt(at);
        // Where a function begins is as much a part of what makes it as of itself.
        points.push({ at: starts[i] + column, file, fn, edge: fn >= 0 && file.functions[fn].start === at });
      }
    });
    this.points = points.sort((a, b) => a.at - b.at);
  }

  #from(at) {
    let low = 0, high = this.points.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.points[middle].at < at) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  /**
   * Calls `ran(file, fn)` for each of the client's functions that was entered. `functions` holds the start, the end and
   * whether it ran of each function of the script, in any order.
   */
  mark(functions, ran) {
    const ranges = [];
    for (let i = 0; i < functions.length; i += 3) ranges.push({ start: functions[i], end: functions[i + 1], entered: functions[i + 2] === 1, inside: [] });
    ranges.sort((a, b) => a.start - b.start || b.end - a.end);
    const open = [];
    for (const range of ranges) {
      while (open.length && open.at(-1).end <= range.start) open.pop();
      open.at(-1)?.inside.push(range);
      open.push(range);
    }
    for (const { start, end, entered, inside } of ranges) {
      if (!entered) continue;
      let known = false, edge, next = 0;
      for (let i = this.#from(start); i < this.points.length && this.points[i].at < end; i++) {
        const point = this.points[i];
        while (inside[next]?.end <= point.at) next++;
        if (inside[next]?.start <= point.at) continue;
        if (point.edge) { edge ??= point; continue; }
        known = true;
        if (point.file && point.fn >= 0) ran(point.file, point.fn);
      }
      if (known) continue;
      if (edge) { ran(edge.file, edge.fn); continue; }
      // The map says nothing of `() => {}` or the outer one of `() => () => undo()`. It is one of the functions as bare
      // as that around here, and those all count, or it is the bundler's own.
      const after = this.#from(start);
      for (const near of [this.points[after - 1], this.points[after]]) {
        if (near?.file) for (const fn of near.file.bareAround(near.fn)) ran(near.file, fn);
      }
    }
  }
}
