//! Plain-English account of a shell command: what a `bash` call read, searched, changed or ran.
//!
//! Freehand mode gives the agent one tool, bash, so a whole turn is shell commands, and a row
//! that showed the raw first line ("Ran cd ~/Coding/x; python3 - <<'EOF'") told a phone reader
//! nothing. This splits a command into its simple commands (quotes, heredocs, pipes, loops and
//! `$(…)` respected), drops plumbing (cd, echo, export, filters in a pipe) and names each of the
//! rest the way a person would: "Read background.js lines 150–230", "Searched src for “toolFace”",
//! "Ran a Python script that edits work-fold.ts". It never executes anything; it is a guess from
//! the text, so every phrase falls back to "Ran <program>" rather than inventing a meaning.

export type ShellActionKind =
  | "read" | "search" | "list" | "write" | "edit" | "delete" | "move"
  | "test" | "build" | "install" | "git" | "fetch" | "process" | "wait"
  | "look" | "context" | "run";

export interface ShellAction {
  kind: ShellActionKind;
  /** Leading words: "Read", "Searched for", "Ran". */
  verb: string;
  /** The things acted on; consecutive actions with the same verb and tail are merged. */
  items: string[];
  /** Words after the items: " in src", " in the background". */
  tail: string;
}

/** One simple command as the shell would run it, with its unquoted words. */
interface SimpleCommand {
  words: string[];
  /** Words as written, quotes kept; a pattern reads better with them gone, a path without. */
  heredoc: string | null;
  redirects: { op: string; target: string }[];
  /** Position in its pipeline (0 = first) and the pipeline it belongs to. */
  stage: number;
  pipeline: SimpleCommand[];
  background: boolean;
}

// ---- Splitting ---------------------------------------------------------------------------------

/** Reads `$(…)`, `${…}` or a backtick span starting at `i`; returns the end index (exclusive). */
function skipSubstitution(src: string, i: number): number {
  if (src[i] === "`") {
    const end = src.indexOf("`", i + 1);
    return end < 0 ? src.length : end + 1;
  }
  const open = src[i + 1];
  const close = open === "(" ? ")" : "}";
  let depth = 0;
  for (let j = i + 1; j < src.length; j++) {
    const c = src[j];
    if (c === "'" ) { const e = src.indexOf("'", j + 1); j = e < 0 ? src.length : e; continue; }
    if (c === "\\") { j++; continue; }
    if (c === open) depth++;
    else if (c === close && --depth === 0) return j + 1;
  }
  return src.length;
}

/** Splits a script into simple commands. Heredoc bodies attach to the command that opened them. */
export function splitShell(src: string): SimpleCommand[] {
  const out: SimpleCommand[] = [];
  let pipeline: SimpleCommand[] = [];
  let cmd = fresh();
  let word = "";
  let inWord = false;
  let pendingRedirect: string | null = null;
  const pendingHeredocs: { cmd: SimpleCommand; delim: string; strip: boolean }[] = [];

  function fresh(): SimpleCommand {
    return { words: [], heredoc: null, redirects: [], stage: 0, pipeline: [], background: false };
  }
  function endWord() {
    if (!inWord) return;
    if (pendingRedirect !== null) {
      if (pendingRedirect.startsWith("<<") && pendingRedirect !== "<<<") {
        pendingHeredocs.push({ cmd, delim: word, strip: pendingRedirect === "<<-" });
        cmd.redirects.push({ op: "<<", target: word });
      } else cmd.redirects.push({ op: pendingRedirect, target: word });
      pendingRedirect = null;
    } else cmd.words.push(word);
    word = "";
    inWord = false;
  }
  function endCommand(op: string) {
    endWord();
    if (cmd.words.length || cmd.redirects.length) {
      cmd.stage = pipeline.length;
      pipeline.push(cmd);
      cmd.pipeline = pipeline;
      if (op === "&") cmd.background = true;
      out.push(cmd);
    }
    if (op !== "|") pipeline = [];
    cmd = fresh();
  }

  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === "\n") {
      endCommand("\n");
      i++;
      // Heredoc bodies start on the line after the one that declared them.
      while (pendingHeredocs.length) {
        const doc = pendingHeredocs.shift()!;
        const lines: string[] = [];
        while (i < src.length) {
          const nl = src.indexOf("\n", i);
          const line = src.slice(i, nl < 0 ? src.length : nl);
          i = nl < 0 ? src.length : nl + 1;
          if ((doc.strip ? line.replace(/^\t+/, "") : line).trim() === doc.delim) break;
          lines.push(line);
        }
        doc.cmd.heredoc = lines.join("\n");
      }
      continue;
    }
    if (c === " " || c === "\t") { endWord(); i++; continue; }
    if (c === "\\") {
      if (src[i + 1] === "\n") { i += 2; continue; }
      word += src[i + 1] ?? ""; inWord = true; i += 2; continue;
    }
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      word += src.slice(i + 1, end < 0 ? src.length : end); inWord = true;
      i = end < 0 ? src.length : end + 1; continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') {
        // Inside double quotes a backslash escapes only $ ` " \ and newline; `\b` stays `\b`.
        if (src[j] === "\\") { const next = src[j + 1] ?? ""; word += "$`\"\\\n".includes(next) ? next : `\\${next}`; j += 2; continue; }
        if (src[j] === "$" && (src[j + 1] === "(" || src[j + 1] === "{")) {
          const end = skipSubstitution(src, j); word += src.slice(j, end); j = end; continue;
        }
        word += src[j]; j++;
      }
      inWord = true; i = j + 1; continue;
    }
    if ((c === "$" && (src[i + 1] === "(" || src[i + 1] === "{")) || c === "`") {
      const end = skipSubstitution(src, i);
      word += src.slice(i, end); inWord = true; i = end; continue;
    }
    if (c === "#" && !inWord) {
      const nl = src.indexOf("\n", i);
      i = nl < 0 ? src.length : nl; continue;
    }
    if (c === ";" ) { endCommand(";"); i += src[i + 1] === ";" ? 2 : 1; continue; }
    if (c === "&") {
      if (src[i + 1] === "&") { endCommand("&&"); i += 2; continue; }
      if (src[i + 1] === ">") { endWord(); pendingRedirect = src[i + 2] === ">" ? ">>" : ">"; i += src[i + 2] === ">" ? 3 : 2; continue; }
      endCommand("&"); i++; continue;
    }
    if (c === "|") {
      if (src[i + 1] === "|") { endCommand("||"); i += 2; continue; }
      endCommand("|"); i += src[i + 1] === "&" ? 2 : 1; continue;
    }
    if (c === ">" || c === "<") {
      // A bare number just before it is a file descriptor: `2>/dev/null`, `2>&1`.
      const fd = inWord && /^\d+$/.test(word) ? word : "";
      if (fd) { word = ""; inWord = false; } else endWord();
      let op = c;
      let j = i + 1;
      if (c === "<" && src.startsWith("<<", i)) {
        op = src.startsWith("<<<", i) ? "<<<" : src.startsWith("<<-", i) ? "<<-" : "<<";
        j = i + op.length;
      } else if (src[j] === c) { op = c + c; j++; }
      if (src[j] === "&") {
        // `>&2`, `2>&1`: a duplicate, not a file.
        j++;
        while (j < src.length && /[\d-]/.test(src[j]!)) j++;
        i = j; continue;
      }
      if (src[j] === "(") {
        // Process substitution `<(cmd)`: keep its text as a word.
        const end = skipSubstitution(src, j - 1);
        word += src.slice(i, end); inWord = true; i = end; continue;
      }
      pendingRedirect = fd === "2" ? "2>" : op;
      i = j;
      while (src[i] === " " || src[i] === "\t") i++;
      continue;
    }
    if ((c === "(" || c === ")" || c === "{" || c === "}") && !inWord) {
      // Subshells and groups: the commands inside are what matter.
      if (c === ")" || c === "}") endCommand(";");
      else endWord();
      i++; continue;
    }
    word += c; inWord = true; i++;
  }
  endCommand("\n");
  return out;
}

// ---- Naming --------------------------------------------------------------------------------------

const PLUMBING = new Set([
  "cd", "pushd", "popd", "echo", "printf", "true", "false", ":", "set", "unset", "export", "source", ".",
  "shopt", "trap", "read", "local", "declare", "typeset", "return", "exit", "wait", "clear", "fi", "done",
  "esac", "then", "else", "do", "in", "break", "continue", "eval", "hash", "ulimit", "umask", "shift",
  "[", "[[", "test", "let", "alias", "disown", "nohup", "date", "seq", "basename", "dirname", "realpath", "readlink",
  "id", "whoami", "hostname", "pwd", "uname", "printenv", "tput", "numfmt", "mktemp", "sync", "yes",
]);
const FILTERS = new Set([
  "head", "tail", "sort", "uniq", "wc", "grep", "egrep", "fgrep", "rg", "sed", "awk", "cut", "tr", "jq",
  "column", "less", "more", "cat", "nl", "fold", "tac", "rev", "paste", "xxd", "od", "base64", "fmt", "tee",
]);
const WRAPPERS = new Set(["xargs", "sudo", "env", "nice", "ionice", "timeout", "nohup", "exec", "command", "time", "stdbuf", "setsid", "chronic", "doas", "unbuffer"]);
const SCRIPT_EXT = /\.(?:sh|bash|zsh|py|mjs|cjs|js|ts|rb|pl|ps1)$/;

const quote = (s: string) => `“${s}”`;

function clip(text: string, max = 48): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** A path as a reader names it: the file name, or the last folder; `~/x` and `./x` lose their prefix. */
export function pathLabel(raw: string): string {
  let path = raw.replace(/^['"]|['"]$/g, "");
  if (!path || /\$\(|`|[{}]/.test(path)) return "";
  if (path === "." || path === "./") return "this folder";
  if (path === "~" || path === "$HOME") return "the home folder";
  if (path.startsWith("/dev/") || path === "/") return "";
  path = path.replace(/\/+$/, "");
  const name = path.split("/").pop() ?? path;
  if (/^\$\{?\w+\}?$/.test(name)) return "";
  return name;
}

function files(args: string[]): string[] {
  const out: string[] = [];
  for (const arg of args) {
    if (arg.startsWith("-") || arg === "--") continue;
    const label = pathLabel(arg);
    if (label && !out.includes(label)) out.push(label);
  }
  return out;
}

/** A search pattern as words: regex escapes and anchors removed, alternatives joined with "or". */
function patternLabel(raw: string): string {
  // Split on top-level alternation only: `Map\(Get\|Post\)` is one pattern with a group in it.
  const alternatives: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    const escaped = raw[i] === "\\";
    const c = escaped ? raw[i + 1] : raw[i];
    if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (c === "|" && depth === 0) { alternatives.push(raw.slice(start, i)); start = i + (escaped ? 2 : 1); }
    if (escaped) i++;
  }
  alternatives.push(raw.slice(start));
  const parts = alternatives.map((part) =>
    part.replace(/\[(?:\\.|[^\]])*\][*+?]?/g, "…").replace(/\\[bBsSwWdD<>]/g, " ").replace(/\\(.)/g, "$1")
      .replace(/^\^|\$$/g, "").replace(/\.[*+]\??|[*+?]/g, "…").replace(/…+/g, "…").replace(/\s+/g, " ").trim(),
  ).filter((part) => part && part !== "…");
  if (!parts.length) return quote(clip(raw, 40));
  if (parts.length === 1) return quote(clip(parts[0]!, 40));
  const shown = parts.slice(0, 3).map((part) => quote(clip(part, 24)));
  return parts.length > 3 ? `${shown.join(", ")} and ${parts.length - 3} more` : `${shown.slice(0, -1).join(", ")} or ${shown.at(-1)}`;
}

function act(kind: ShellActionKind, verb: string, items: string[] = [], tail = ""): ShellAction {
  return { kind, verb, items, tail };
}

/** The value of a flag that takes one: `-n 20`, `-n20`, `--lines=20`. */
function flagValue(args: string[], ...names: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    for (const name of names) {
      if (arg === name) return args[i + 1] ?? null;
      if (name.startsWith("--") && arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
      if (!name.startsWith("--") && arg.startsWith(name) && arg.length > name.length && /^-\w$/.test(name)) return arg.slice(name.length);
    }
  }
  return null;
}

/** Positional arguments, skipping flags and the values of the flags listed in `valued`. */
function positionals(args: string[], valued: readonly string[] = []): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") { out.push(...args.slice(i + 1)); break; }
    if (arg.startsWith("-") && arg.length > 1) {
      if (valued.includes(arg)) i++;
      continue;
    }
    out.push(arg);
  }
  return out;
}

/** What an inline script (Python, JavaScript) does to files, from its text. */
function scriptEffect(body: string, argv: readonly string[] = []): { kind: ShellActionKind; verb: string; items: string[] } | null {
  if (/transcript\.json/.test(body) || argv.some((arg) => arg.endsWith("transcript.json"))) {
    if (/["']image["']/.test(body) && /b64encode|base64|toString\(["']base64/.test(body) && /append|insert|push|\+=/.test(body)) {
      const caption = body.match(/["']text["']\s*:\s*["']\[?([^"'\]]{3,80})/)?.[1];
      return { kind: "look", verb: "Looked at", items: [caption ? clip(caption, 60) : "a screenshot"] };
    }
    return { kind: "context", verb: "Tidied its own context", items: [] };
  }
  const literal = String.raw`["']([^"'\n]{1,200})["']`;
  const written = new Set<string>();
  const read = new Set<string>();
  const add = (set: Set<string>, raw: string | undefined) => { const label = raw ? pathLabel(raw) : ""; if (label) set.add(label); };
  for (const m of body.matchAll(new RegExp(String.raw`open\(\s*${literal}\s*,\s*["'][wa]`, "g"))) add(written, m[1]);
  for (const m of body.matchAll(new RegExp(String.raw`(?:Path\(\s*${literal}\s*\)|\w+)\.write_(?:text|bytes)\(`, "g"))) add(written, m[1]);
  for (const m of body.matchAll(new RegExp(String.raw`(?:writeFileSync|writeFile|appendFileSync)\(\s*${literal}`, "g"))) add(written, m[1]);
  for (const m of body.matchAll(new RegExp(String.raw`open\(\s*${literal}\s*(?:\)|,\s*["']r)`, "g"))) add(read, m[1]);
  for (const m of body.matchAll(new RegExp(String.raw`Path\(\s*${literal}\s*\)\.read_(?:text|bytes)\(`, "g"))) add(read, m[1]);
  for (const m of body.matchAll(new RegExp(String.raw`(?:readFileSync|readFile)\(\s*${literal}`, "g"))) add(read, m[1]);
  // A path held in a variable: `p='x.json'` then `open(p, 'w')`.
  const vars = new Map<string, string>();
  for (const m of body.matchAll(new RegExp(String.raw`^\s*(\w+)\s*=\s*(?:Path\()?${literal}`, "gm"))) vars.set(m[1]!, m[2]!);
  for (const m of body.matchAll(/open\(\s*(\w+)\s*,\s*["'][wa]/g)) add(written, vars.get(m[1]!));
  for (const m of body.matchAll(/\b(\w+)\.write_(?:text|bytes)\(/g)) add(written, vars.get(m[1]!));
  for (const m of body.matchAll(/open\(\s*(\w+)\s*(?:\)|,\s*["']r)/g)) add(read, vars.get(m[1]!));
  for (const m of body.matchAll(/\b(\w+)\.read_(?:text|bytes)\(/g)) add(read, vars.get(m[1]!));
  // Images: `Image.open('a.png')`, `im.save('b.png')`.
  for (const m of body.matchAll(new RegExp(String.raw`Image\.open\(\s*${literal}`, "g"))) add(read, m[1]);
  for (const m of body.matchAll(new RegExp(String.raw`\.save\(\s*${literal}`, "g"))) add(written, m[1]);
  // Paths passed on the command line: `python3 - "$F" <<EOF … open(sys.argv[1])`.
  const argPaths = argv.map(pathLabel).filter(Boolean);
  if (argPaths.length && /sys\.argv|process\.argv/.test(body)) {
    if (/open\(\s*sys\.argv\[\d\]\s*,\s*["'][wa]/.test(body)) argPaths.forEach((path) => written.add(path));
    else argPaths.forEach((path) => read.add(path));
  }
  // A write through a helper (`def edit(p): … open(p, 'w')`) names its files only as literals.
  if (!written.size && /open\(\s*[A-Za-z_][\w.[\]]*\s*,\s*["'][wa]|\.write_text\(|writeFileSync\(/.test(body)) {
    const literals = [...body.matchAll(/["']([^"'\s]+\.(?:md|tsx?|jsx?|mjs|json|py|rs|cs|css|html|ya?ml|toml|txt|sh|java|kt|xml|csv|svg|png))["']/g)].map((m) => pathLabel(m[1]!)).filter(Boolean);
    if (literals.length) literals.forEach((path) => written.add(path));
    else written.add("files");
  }
  if (written.size) {
    const items = [...written];
    const edits = items.every((item) => read.has(item)) || /\.replace\(|re\.sub\(/.test(body);
    return { kind: "edit", verb: edits ? "Edited" : "Wrote", items };
  }
  if (/\bsqlite3\b/.test(body)) return { kind: "read", verb: "Queried a database", items: [] };
  if (/\b(?:requests\.|urllib|urlopen|fetch\()/.test(body)) return { kind: "fetch", verb: "Called a web API", items: [] };
  if (read.size) return { kind: "read", verb: "Read", items: [...read] };
  return null;
}

function scriptAction(language: string, body: string, tail = "", argv: readonly string[] = []): ShellAction {
  const effect = scriptEffect(body, argv);
  if (effect && (effect.kind === "look" || effect.kind === "context")) return act(effect.kind, effect.verb, effect.items, tail);
  if (effect) return act(effect.kind, `${effect.verb}`, effect.items, ` with a ${language} script${tail}`);
  return act("run", `Ran a ${language} script`, [], tail);
}

const LANGUAGE: Record<string, string> = {
  python: "Python", python3: "Python", node: "Node", bun: "Bun", deno: "Deno", ruby: "Ruby", perl: "Perl", php: "PHP", tsx: "TypeScript", "ts-node": "TypeScript", uv: "Python",
};

function gitAction(args: string[]): ShellAction {
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-")) i += ["-C", "-c", "--git-dir", "--work-tree"].includes(args[i]!) ? 2 : 1;
  const sub = args[i] ?? "";
  const rest = args.slice(i + 1);
  const named = files(positionals(rest, ["-m", "-n", "-b", "-B", "-C", "--format", "--pretty", "-U"]));
  switch (sub) {
    case "status": return act("git", "Checked git status");
    case "diff": {
      const changed = named.filter((item) => item.includes("."));
      return act("git", "Looked at the changes", [], changed.length ? ` to ${listItems(changed)}` : "");
    }
    case "log": case "shortlog": case "reflog": return act("git", "Looked at the git history");
    case "show": return act("git", "Looked at a commit");
    case "blame": return act("git", "Looked at who changed", named.slice(0, 1));
    case "add": return act("git", "Staged", named.length ? named : ["changes"]);
    case "commit": {
      const message = flagValue(rest, "-m", "--message");
      return act("git", "Committed", message ? [quote(clip(message.split("\n")[0]!, 50))] : []);
    }
    case "push": return act("git", "Pushed to git");
    case "pull": return act("git", "Pulled from git");
    case "fetch": return act("git", "Fetched from git");
    case "clone": return act("git", "Cloned", files(rest).slice(0, 1));
    case "checkout": case "switch":
      return rest.includes("--") ? act("git", "Restored", named) : act("git", "Switched to", positionals(rest, ["-b", "-B", "-c"]).slice(0, 1).concat(flagValue(rest, "-b", "-c") ?? []).slice(0, 1));
    case "restore": return act("git", "Restored", named);
    case "branch": return act("git", "Looked at branches");
    case "stash": return act("git", "Stashed changes");
    case "merge": case "rebase": case "cherry-pick": case "revert": case "reset": case "tag": case "worktree":
      return act("git", `Ran git ${sub}`);
    case "rm": return act("delete", "Removed", named, " from git");
    case "mv": return act("move", "Moved", named.slice(0, 1));
    case "grep": return act("search", "Searched the repository for", [patternLabel(positionals(rest, ["-e"])[0] ?? flagValue(rest, "-e") ?? "")]);
    case "rev-parse": case "config": case "remote": case "ls-files": case "describe": case "check-ignore": case "cat-file": case "ls-tree": case "merge-base": case "rev-list": case "for-each-ref": case "ls-remote":
      return act("git", "Checked the git repository");
    default: return act("git", sub ? `Ran git ${sub}` : "Ran git");
  }
}

function packageAction(tool: string, args: string[]): ShellAction {
  const pos = positionals(args, ["--prefix", "-C", "-w", "--workspace", "-p", "--filter"]);
  let sub = pos[0] ?? "";
  if (sub === "run" || sub === "run-script") sub = pos[1] ?? "";
  if (["install", "i", "ci", "add", "remove", "uninstall", "update", "upgrade"].includes(sub)) return act("install", "Installed packages");
  if (/^(?:t|test|tests|vitest|jest)$/.test(sub) || /test/.test(sub)) return act("test", "Ran the tests");
  if (/^(?:typecheck|tsc|check-types)$/.test(sub)) return act("test", "Type-checked the code");
  if (/^(?:lint|format|fmt|prettier)$/.test(sub)) return act("test", sub === "lint" ? "Linted the code" : "Formatted the code");
  if (/^(?:build|compile|bundle)/.test(sub)) return act("build", "Built the project");
  if (/^(?:dev|start|serve|preview)$/.test(sub)) return act("run", "Started the dev server");
  return act("run", `Ran ${tool} ${sub}`.trim());
}

function npxAction(args: string[]): ShellAction {
  const pos = positionals(args, ["-p", "--package"]);
  const tool = pathLabel(pos[0] ?? "");
  const sub = pos[1] ?? "";
  if (tool === "tsc") return act("test", "Type-checked the code");
  if (/^(?:vitest|jest|mocha|playwright|cypress|ava)$/.test(tool)) return act("test", "Ran the tests");
  if (tool === "vite" && sub === "build") return act("build", "Built the web app");
  if (/^(?:eslint|biome|oxlint)$/.test(tool)) return act("test", "Linted the code");
  if (tool === "prettier") return act("edit", "Formatted the code");
  if (tool === "cap" || tool === "capacitor") return act("build", `Ran Capacitor ${sub}`.trim());
  return act("run", `Ran ${tool || "a package"}`);
}

function urlTarget(args: string[]): string {
  const url = args.find((arg) => /^(?:https?:\/\/|localhost|127\.0\.0\.1|\$\{?\w+\}?\/)/.test(arg));
  if (!url) return "";
  const m = url.match(/^(?:https?:\/\/)?([^/?#]+)([^?#]*)/);
  if (!m) return "";
  const host = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(m[1]!) || /^\$/.test(m[1]!) ? "the local server" : m[1]!;
  const path = m[2] && m[2] !== "/" ? clip(m[2], 32) : "";
  return path ? `${host} ${path}` : host;
}

/** Names one simple command; null for plumbing that says nothing on its own. */
function describeCommand(cmd: SimpleCommand): ShellAction | null {
  let words = cmd.words;
  let viaXargs = false;
  // Strip leading assignments, compound keywords and wrappers.
  for (;;) {
    const head = words[0];
    if (head === undefined) break;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head) || ["if", "then", "else", "elif", "do", "while", "until", "!", "time", "{", "}"].includes(head)) { words = words.slice(1); continue; }
    if (head === "for" || head === "case" || head === "select" || head === "function") return null;
    if (WRAPPERS.has(head)) {
      words = words.slice(1);
      if (head === "xargs") {
        viaXargs = true;
        while (words[0]?.startsWith("-")) words = words.slice(/^-[IdEnPsL]$/.test(words[0]) ? 2 : 1);
        continue;
      }
      if (head === "timeout") while (words[0] && (words[0].startsWith("-") || /^\d+(?:\.\d+)?[smhd]?$/.test(words[0]))) words = words.slice(1);
      else if (head === "nice" || head === "ionice") { while (words[0]?.startsWith("-")) words = words.slice(words[0] === "-n" || words[0] === "-c" ? 2 : 1); }
      else while (words[0]?.startsWith("-") || (head === "env" && /^[A-Za-z_]\w*=/.test(words[0] ?? ""))) words = words.slice(1);
      continue;
    }
    if (head === "mise" && words[1] === "exec") { const dash = words.indexOf("--"); words = dash >= 0 ? words.slice(dash + 1) : words.slice(2); continue; }
    break;
  }
  const program = words[0];
  const args = words.slice(1);
  const out = cmd.redirects.find((r) => r.op === ">" || r.op === ">>");
  const outFile = out ? pathLabel(out.target) : "";
  const piped = cmd.stage > 0 && !viaXargs;
  const bg = cmd.background || cmd.words[0] === "nohup" || cmd.words[0] === "setsid" ? " in the background" : "";

  if (program === undefined) return outFile ? act("write", "Wrote", [outFile]) : null;
  const name = program.split("/").pop() ?? program;

  // A filter fed by a pipe adds nothing a reader needs ("| head -20", "| grep x").
  if (piped && FILTERS.has(name) && !(name === "tee" && files(args).length)) return null;

  if (PLUMBING.has(name)) {
    if ((name === "echo" || name === "printf") && outFile) return act("write", "Wrote", [outFile]);
    return null;
  }

  // The writing forms first: `cat > f <<EOF`, `tee f`.
  if ((name === "cat" || name === "tee") && (outFile || name === "tee")) {
    const targets = name === "tee" ? files(args) : [outFile];
    return targets.length ? act("write", out?.op === ">>" || args.includes("-a") ? "Added to" : "Wrote", targets) : null;
  }

  switch (name) {
    case "cat": case "bat": case "batcat": case "less": case "more": case "nl": case "tac": case "xxd": case "od": case "hexdump": {
      const named = files(args);
      return named.length ? act("read", "Read", named) : null;
    }
    case "head": case "tail": {
      const named = files(positionals(args, ["-n", "-c"]));
      if (!named.length) return null;
      if (name === "tail" && args.some((a) => /^-[a-zA-Z]*[fF]/.test(a))) return act("read", "Followed", named);
      const n = flagValue(args, "-n", "--lines") ?? args.find((a) => /^-\d+$/.test(a))?.slice(1);
      const count = n && /^\+?\d+$/.test(n) ? ` (${name === "head" ? "first" : "last"} ${n.replace("+", "")} lines)` : "";
      return act("read", "Read", named, count || (name === "head" ? " (the start)" : " (the end)"));
    }
    case "sed": {
      const inPlace = args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith("--in-place"));
      const scripts = flagValue(args, "-e") ? [flagValue(args, "-e")!] : [];
      const pos = positionals(args, ["-e", "-f"]);
      const script = scripts[0] ?? pos[0] ?? "";
      const targets = files(scripts.length ? pos : pos.slice(1));
      if (inPlace) return act("edit", "Edited", targets.length ? targets : ["a file"]);
      if (!targets.length) return null;
      const range = script.match(/^(\d+)(?:,(\d+|\$))?p$/);
      if (range) return act("read", "Read", targets, range[2] ? range[2] === "$" ? ` from line ${range[1]}` : ` lines ${range[1]}–${range[2]}` : ` line ${range[1]}`);
      return act("read", "Read", targets);
    }
    case "awk": case "gawk": case "cut": case "sort": case "uniq": case "column": case "jq": case "yq": {
      const pos = positionals(args, ["-F", "-v", "-f", "-d", "-k", "-t", "--arg", "--argjson"]);
      const targets = files(pos.slice(name === "jq" || name === "yq" || name === "awk" || name === "gawk" ? 1 : 0));
      return targets.length ? act("read", "Read", targets) : null;
    }
    case "wc": {
      const targets = files(args);
      return targets.length ? act("read", "Counted lines in", targets) : null;
    }
    case "grep": case "egrep": case "fgrep": case "rg": case "ag": case "ack": case "zgrep": {
      const valued = ["-e", "-f", "-m", "-A", "-B", "-C", "-g", "-t", "-T", "--glob", "--type", "--max-count", "--include", "--exclude", "--exclude-dir", "-M", "--max-columns", "-d", "--max-depth"];
      const explicit = flagValue(args, "-e", "--regexp");
      const pos = positionals(args, valued);
      const pattern = explicit ?? pos[0] ?? "";
      const where = files(explicit ? pos : pos.slice(1));
      const counting = args.some((a) => /^-[a-zA-Z]*c/.test(a) && !a.startsWith("--"));
      const tail = where.length ? ` in ${where.length > 2 ? `${where.slice(0, 2).join(", ")} and ${where.length - 2} more` : where.join(" and ")}` : "";
      return act("search", counting ? "Counted" : "Searched for", [patternLabel(pattern)], tail);
    }
    case "find": case "fd": case "fdfind": {
      const glob = flagValue(args, "-name", "-iname", "-path", "-ipath", "-regex", "-e", "--extension", "-g", "--glob");
      const pos = positionals(args, ["-name", "-iname", "-path", "-ipath", "-type", "-maxdepth", "-mindepth", "-newer", "-mtime", "-size", "-regex", "-exec", "-e", "-t", "-d", "--max-depth", "--extension", "-g", "--glob", "-E", "--exclude"]);
      const dir = name === "find" ? pathLabel(pos[0] ?? ".") : pathLabel(pos[1] ?? ".");
      const pattern = glob ?? (name === "find" ? "" : pos[0] ?? "");
      if (args.includes("-delete")) return act("delete", "Deleted files matching", [quote(clip(pattern || "*", 30))], dir ? ` in ${dir}` : "");
      return act("list", pattern ? "Looked for" : "Listed files in", pattern ? [quote(clip(pattern, 30))] : [dir || "this folder"], pattern && dir ? ` in ${dir}` : "");
    }
    case "ls": case "tree": case "eza": case "exa": case "dir": {
      const targets = files(args);
      return act("list", "Listed", targets.length ? targets : ["this folder"]);
    }
    case "stat": case "file": return act("read", "Checked", files(args));
    case "du": return act("read", "Checked the size of", files(args).length ? files(args) : ["this folder"]);
    case "df": return act("read", "Checked disk space");
    case "diff": case "cmp": case "delta": case "difft": return act("read", "Compared", files(args).slice(0, 2));
    case "which": case "type": case "whereis": return act("read", "Checked where", files(args).slice(0, 2), " is installed");
    case "sleep": {
      const seconds = Number.parseFloat(args[0] ?? "0");
      return seconds >= 2 ? act("wait", `Waited ${Math.round(seconds)}s`) : null;
    }
    case "mkdir": return act("write", "Created folder", files(args));
    case "touch": return act("write", "Created", files(args));
    case "rm": case "rmdir": case "unlink": case "trash": return act("delete", "Deleted", files(args).length ? files(args) : ["files"]);
    case "cp": case "rsync": case "scp": case "install": {
      const pos = files(positionals(args, ["-t", "-e", "--exclude", "-m"]));
      if (pos.length < 2) return act("write", "Copied", pos);
      return act("write", "Copied", pos.slice(0, -1).slice(0, 3), ` to ${pos.at(-1)}`);
    }
    case "mv": {
      const pos = files(args);
      return pos.length >= 2 ? act("move", "Moved", pos.slice(0, -1), ` to ${pos.at(-1)}`) : act("move", "Moved", pos);
    }
    case "ln": return act("write", "Linked", files(args).slice(-1));
    case "chmod": return act("write", args.some((a) => /\+x/.test(a)) ? "Made executable:" : "Changed permissions of", files(args.filter((a) => !/^[ugoa]*[+-=][rwxXst]+$|^\d{3,4}$/.test(a))));
    case "chown": return act("write", "Changed the owner of", files(args.slice(1)));
    case "tar": case "unzip": case "zip": case "gzip": case "gunzip": case "7z":
      return act("write", /^-?[a-z]*x|unzip|gunzip/.test(`${name === "tar" ? args[0] ?? "" : name}`) ? "Unpacked" : "Packed", files(args).slice(0, 1));
    case "git": return gitAction(args);
    case "gh": return act("fetch", `Used GitHub: ${positionals(args).slice(0, 2).join(" ")}`.trim());
    case "npm": case "pnpm": case "yarn": return packageAction(name, args);
    case "bun": if (args[0] && !args[0].startsWith("-") && !SCRIPT_EXT.test(args[0]) && args[0] !== "-e") return packageAction(name, args); break;
    case "npx": case "bunx": case "pnpx": return npxAction(args);
    case "tsc": return act("test", "Type-checked the code");
    case "vitest": case "jest": case "pytest": case "mocha": case "playwright": return act("test", "Ran the tests");
    case "cargo": {
      const sub = positionals(args, ["--target", "-p", "--package", "--features", "--manifest-path", "-j"])[0] ?? "";
      const label: Record<string, [ShellActionKind, string]> = {
        build: ["build", "Built the Rust code"], b: ["build", "Built the Rust code"], test: ["test", "Ran the Rust tests"], t: ["test", "Ran the Rust tests"],
        check: ["test", "Checked the Rust code compiles"], c: ["test", "Checked the Rust code compiles"], clippy: ["test", "Linted the Rust code"],
        fmt: ["edit", "Formatted the Rust code"], run: ["run", "Ran the Rust program"], tree: ["read", "Looked at the Rust dependencies"], add: ["install", "Added a Rust dependency"],
      };
      const [kind, verb] = label[sub] ?? ["run", `Ran cargo ${sub}`.trim()];
      return act(kind, verb, [], bg);
    }
    case "go": return act(args[0] === "test" ? "test" : "build", args[0] === "test" ? "Ran the Go tests" : `Ran go ${args[0] ?? ""}`.trim());
    case "make": case "just": case "ninja": return act("build", `Ran ${name} ${positionals(args, ["-C", "-j", "-f"])[0] ?? ""}`.trim());
    case "gradle": case "gradlew": case "mvn": return act("build", `Built with ${name === "mvn" ? "Maven" : "Gradle"}`);
    case "dotnet": return act(args[0] === "test" ? "test" : "build", args[0] === "test" ? "Ran the .NET tests" : `Ran dotnet ${args[0] ?? ""}`.trim());
    case "curl": case "wget": case "http": case "https": case "xh": case "curlie": {
      const target = urlTarget(args);
      const saved = flagValue(args, "-o", "--output", "-O");
      if (saved && name === "curl" && saved !== "/dev/null" && pathLabel(saved)) return act("fetch", "Downloaded", [pathLabel(saved)], target ? ` from ${target}` : "");
      const sending = args.some((a) => /^(?:-d|--data.*|-F|--form|--json)$/.test(a)) || /^(?:POST|PUT|PATCH|DELETE)$/.test(flagValue(args, "-X", "--request") ?? "");
      return act("fetch", sending ? "Sent a request to" : "Fetched", target ? [target] : ["a URL"]);
    }
    case "ps": return act("process", "Checked running processes", [], grepQualifier(cmd));
    case "pgrep": case "pidof": return act("process", "Checked whether", [clip(positionals(args)[0] ?? "it", 30)], " is running");
    case "kill": case "pkill": case "killall": {
      const target = name === "kill" ? "" : positionals(args)[0] ?? "";
      return act("process", target ? "Stopped" : "Stopped a process", target ? [clip(target, 30)] : []);
    }
    case "systemctl": {
      const pos = positionals(args);
      const verb = pos[0] ?? "";
      const unit = (pos[1] ?? "").replace(/\.service$/, "");
      const said: Record<string, string> = { status: "Checked", restart: "Restarted", start: "Started", stop: "Stopped", enable: "Enabled", disable: "Disabled", "is-active": "Checked", reload: "Reloaded" };
      return act("process", said[verb] ? `${said[verb]} the service` : `Ran systemctl ${verb}`.trim(), unit ? [unit] : []);
    }
    case "journalctl": {
      const unit = flagValue(args, "-u", "--unit", "--user-unit");
      return act("read", unit ? "Read the logs of" : "Read the system logs", unit ? [unit.replace(/\.service$/, "")] : []);
    }
    case "lsof": case "ss": case "netstat": case "fuser": return act("process", "Checked open ports and files");
    case "free": case "uptime": case "top": case "htop": case "vmstat": case "nproc": return act("process", "Checked the system load");
    case "magick": case "convert": {
      const last = files(args).at(-1);
      return last ? act("write", "Made", [last]) : act("write", "Edited an image");
    }
    case "identify": return act("read", "Checked the size of", files(positionals(args, ["-format", "-define"])).slice(0, 2));
    case "grim": case "scrot": case "screencapture": case "hyprshot": return act("look", "Took a screenshot");
    case "ffmpeg": case "ffprobe": return act("run", name === "ffprobe" ? "Inspected a media file" : "Converted media");
    case "hyprctl": return act("process", args[0] === "dispatch" ? "Moved windows (Hyprland)" : "Queried Hyprland");
    case "notify-send": return act("run", "Showed a notification");
    case "xdg-open": case "open": return act("run", "Opened", files(args).slice(0, 1).length ? files(args).slice(0, 1) : [urlTarget(args) || "a link"]);
    case "adb": return act("run", args.includes("install") ? "Installed the app on the phone" : "Ran a command on the phone");
    case "ssh": { const host = positionals(args, ["-p", "-i", "-o", "-l", "-J"])[0]; return act("run", "Ran a command on", [host ? clip(host.replace(/^.*@/, ""), 30) : "another machine"]); }
    case "pacman": case "yay": case "paru": case "apt": case "apt-get": case "dnf": case "brew": {
      const flag = args.find((a) => a.startsWith("-")) ?? "";
      const sub = positionals(args)[0] ?? "";
      if (/^-S(?!s|i)/.test(flag) || ["install", "add", "upgrade"].includes(sub)) return act("install", "Installed packages");
      if (/^-R/.test(flag) || ["remove", "uninstall", "purge"].includes(sub)) return act("delete", "Removed packages");
      return act("read", "Checked installed packages");
    }
    case "docker": case "podman": return act("run", `Ran ${name} ${positionals(args)[0] ?? ""}`.trim());
    case "sqlite3": return act("read", "Queried", files(args).slice(0, 1).length ? files(args).slice(0, 1) : ["a database"]);
    case "bash": case "sh": case "zsh": {
      const inline = flagValue(args, "-c", "-lc");
      if (inline) return describeShell(inline)[0] ?? null;
      const script = files(args)[0];
      return script ? act(/test|ci|check/i.test(script) ? "test" : "run", "Ran", [script], bg) : null;
    }
    case "ast_grep": case "sg": return act("search", "Searched the code structure", [], "");
    case "ast_edit": return act("edit", "Edited code by pattern");
    case "lsp": return act("read", "Asked the language server", [], args[0] ? ` (${args[0]})` : "");
    case "gpt": return act("fetch", "Asked ChatGPT");
    case "aimode": return act("fetch", "Asked Google AI");
    case "generate_image": return act("write", "Generated an image");
    case "messh": return act("run", "Used messh", [], args[0] ? ` (${args[0]})` : "");
    case "debug": return act("run", "Used the debugger");
  }
  if (name.startsWith("mcp__")) {
    const parts = name.slice(5).split("_").filter(Boolean);
    return act("fetch", `Used ${parts[0] ?? "a tool"}`, [], parts.length > 1 ? `: ${parts.slice(1).join(" ")}` : "");
  }
  if (LANGUAGE[name] && name !== "bun" || (name === "bun" && (args[0] === "-e" || SCRIPT_EXT.test(args[0] ?? "")))) {
    const language = LANGUAGE[name]!;
    if (name === "uv" && args[0] === "run") return act("run", "Ran", files(args.slice(1)).slice(0, 1), bg);
    const inline = flagValue(args, "-c", "-e", "--eval", "-p", "--print");
    const module = flagValue(args, "-m");
    if (module === "pytest" || module === "unittest") return act("test", "Ran the tests");
    if (module === "http.server") return act("run", "Started a web server", [], bg);
    if (module === "pip") return act("install", "Installed packages");
    if (module === "json.tool") return null;
    if (module) return act("run", `Ran python -m ${module}`);
    if (name === "perl" && args.some((a) => /^-[a-zA-Z]*i/.test(a))) return act("edit", "Edited", files(positionals(args, ["-e"])) .length ? files(positionals(args, ["-e"])) : ["a file"]);
    const body = inline ?? (cmd.heredoc !== null && (positionals(args)[0] ?? "-") === "-" ? cmd.heredoc : null);
    if (body !== null) {
      // A script fed by a pipe that only reads stdin is a filter, like `| jq`.
      if (piped && /sys\.stdin|process\.stdin|readFileSync\(0|\/dev\/stdin/.test(body) && !/open\([^)]*["'][wa]|write_text|writeFileSync/.test(body)) return null;
      const argv = positionals(args, ["-c", "-e", "--eval", "-p", "--print"]).filter((arg) => arg !== "-");
      return scriptAction(language, body, bg, inline !== null ? argv.filter((arg) => arg !== inline) : argv);
    }
    const file = positionals(args)[0];
    if (file && file !== "-") return act(/test/i.test(file) ? "test" : "run", "Ran", [pathLabel(file) + subcommand(args.slice(args.indexOf(file) + 1))], bg);
    return act("run", `Ran a ${language} script`, [], bg);
  }
  // A script by path: `./scripts/ci.sh`, `scripts/deploy/pulse-restart.sh --status`.
  if ((program.includes("/") && !/^\/(?:usr\/|opt\/|bin\/|sbin\/)/.test(program)) || SCRIPT_EXT.test(program)) {
    const label = (program.split("/").pop() ?? program) + subcommand(args);
    const kind: ShellActionKind = /test|ci\.sh|check|verify/i.test(label) ? "test" : /build|deploy|install/i.test(label) ? "build" : "run";
    return act(kind, "Ran", [label], bg);
  }
  const sub = args[0] && /^[a-z][\w-]{1,24}$/.test(args[0]) ? ` ${args[0]}` : "";
  return act("run", `Ran ${clip(name, 30)}${sub}`, [], `${outFile ? `, saving the output to ${outFile}` : ""}${bg}`);
}

/** " snap" for `mach.py snap --why x`: a first argument that reads as a subcommand. */
function subcommand(args: readonly string[]): string {
  const first = args[0];
  return first && /^[a-z][a-z0-9-]{1,20}$/.test(first) ? ` ${first}` : "";
}

/** " for “chrome”" when a later stage of the pipeline greps the output. */
function grepQualifier(cmd: SimpleCommand): string {
  for (const stage of cmd.pipeline.slice(cmd.stage + 1)) {
    const name = stage.words[0]?.split("/").pop() ?? "";
    if (!["grep", "egrep", "rg", "fgrep"].includes(name) || stage.words.some((w) => /^-[a-zA-Z]*v/.test(w) && !w.startsWith("--"))) continue;
    const pattern = flagValue(stage.words.slice(1), "-e") ?? positionals(stage.words.slice(1), ["-e", "-m", "-A", "-B", "-C"])[0];
    if (pattern) return ` for ${patternLabel(pattern)}`;
  }
  return "";
}

/** Every meaningful action in a command, in order; identical neighbours merged. */
export function describeShell(command: string, depth = 0): ShellAction[] {
  const actions: ShellAction[] = [];
  for (const cmd of splitShell(command)) {
    let action: ShellAction | null;
    try {
      action = describeCommand(cmd);
    } catch {
      action = null;
    }
    // `$(…)` inside a word runs too: `echo "x: $(jq .a f.json)"`, `MAIN=$(python3 -c …)`.
    const inner: ShellAction[] = [];
    if (depth < 3) {
      for (const word of cmd.words) {
        let covered = 0;
        for (const m of word.matchAll(/\$\(/g)) {
          if (m.index < covered) continue;
          const end = skipSubstitution(word, m.index);
          covered = end;
          inner.push(...describeShell(word.slice(m.index + 2, end - 1), depth + 1));
        }
      }
    }
    for (const next of action ? [action, ...inner] : inner) push(cmd, next);
  }
  return actions;

  function push(cmd: SimpleCommand, action: ShellAction) {
    if (!action.tail && action.kind === "read" && action.verb === "Read") {
      const qualifier = grepQualifier(cmd);
      if (qualifier) { action.kind = "search"; action.verb = "Searched"; action.tail = qualifier; }
    } else if (!action.tail && action.kind === "list") action.tail = grepQualifier(cmd);
    const last = actions.at(-1);
    if (last && last.verb === action.verb && last.tail === action.tail && last.kind === action.kind) {
      for (const item of action.items) if (!last.items.includes(item)) last.items.push(item);
      return;
    }
    if (last && last.verb === action.verb && last.kind === action.kind && !last.items.length && !action.items.length) return;
    actions.push(action);
  }
}

function listItems(items: readonly string[], max = 3): string {
  if (items.length <= 1) return items[0] ?? "";
  if (items.length > max) return `${items.slice(0, max - 1).join(", ")} and ${items.length - max + 1} more`;
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

export function actionText(action: ShellAction): string {
  const items = listItems(action.items);
  return `${action.verb}${items ? ` ${items}` : ""}${action.tail}`;
}

// What a reader most wants to know first: changes and checks beat lookups.
const WEIGHT: Record<ShellActionKind, number> = {
  look: 10, edit: 9, write: 9, delete: 9, move: 8, test: 8, build: 7, install: 7, git: 7, fetch: 6,
  context: 5, process: 5, run: 4, search: 3, read: 3, list: 2, wait: 1,
};

/** The dominant kind of a command, for its icon. */
export function shellKind(actions: readonly ShellAction[]): ShellActionKind | null {
  let best: ShellAction | null = null;
  for (const action of actions) if (!best || WEIGHT[action.kind] > WEIGHT[best.kind]) best = action;
  return best?.kind ?? null;
}

/** One line for a step row: the `max` weightiest actions in command order, and how many more. */
export function shellSummary(actions: readonly ShellAction[], max = 2): string {
  if (!actions.length) return "";
  const keep = new Set(
    actions.map((action, index) => ({ index, weight: WEIGHT[action.kind] }))
      .sort((a, b) => b.weight - a.weight || a.index - b.index)
      .slice(0, max)
      .map(({ index }) => index),
  );
  const shown = actions.filter((_, index) => keep.has(index)).map(actionText);
  const more = actions.length - shown.length;
  return `${shown.join(" · ")}${more > 0 ? ` · ${more} more` : ""}`;
}

const PRESENT: Record<string, string> = {
  Ran: "Running", Read: "Reading", Searched: "Searching", Listed: "Listing", Wrote: "Writing", Edited: "Editing",
  Deleted: "Deleting", Moved: "Moving", Copied: "Copying", Created: "Creating", Checked: "Checking", Looked: "Looking",
  Fetched: "Fetching", Downloaded: "Downloading", Sent: "Sending", Installed: "Installing", Built: "Building",
  Committed: "Committing", Staged: "Staging", Pushed: "Pushing", Pulled: "Pulling", Waited: "Waiting", Stopped: "Stopping",
  Restarted: "Restarting", Started: "Starting", "Type-checked": "Type-checking", Linted: "Linting", Formatted: "Formatting",
  Queried: "Querying", Counted: "Counting", Compared: "Comparing", Took: "Taking", Made: "Making", Used: "Using",
  Asked: "Asking", Tidied: "Tidying", Followed: "Following", Restored: "Restoring", Switched: "Switching", Removed: "Removing",
  Unpacked: "Unpacking", Packed: "Packing", Linked: "Linking", Called: "Calling", Converted: "Converting", Opened: "Opening",
};

/** "Ran the tests" as it happens: "Running the tests". Unknown verbs are left as they are. */
export function presentTense(text: string): string {
  const space = text.indexOf(" ");
  const first = space < 0 ? text : text.slice(0, space);
  const doing = PRESENT[first];
  return doing ? doing + text.slice(first.length) : text;
}

// ---- Intent from reasoning -------------------------------------------------------------------------

// Sentences split at a full stop followed by a capital, so "background.js" and "e.g." stay whole.
const SENTENCE_END = /(?<=[.!?])\s+(?=["'(A-Z])|\n+/;
// "I'll check", "Next I'm checking", "Let me", "I need to": the sentence that says what comes next.
const FORWARD = /^(?:(?:so|now|next|then|first|okay|ok)[,:]?\s+)*(?:I(?:'ll| will| need to| want to| should| have to| plan to|'m going to| am going to)|Let me|Let's|My next step|Time to|Next,? I|I'm (?!noting|noticing|seeing|wondering|thinking|guessing|realizing|realising|weighing|considering|not\b)[a-z]+ing\b)/i;

/**
 * Reasoning often opens on what the last result showed ("The policy isn't found under that
 * name.") and says what it will do next only after. The step is the forward-looking sentence;
 * without one, the first sentence stands.
 */
function pickIntentSentence(text: string): string {
  const sentences = text.split(/\n\s*\n/).slice(0, 3).join(" ").split(SENTENCE_END).map((x) => x.replace(/\s+/g, " ").trim()).filter(Boolean);
  const forward = sentences.slice(0, 6).find((sentence) => FORWARD.test(sentence));
  const chosen = (forward ?? sentences[0] ?? text).replace(/[.!?]$/, "");
  const colon = chosen.search(/:\s/);
  return colon > 12 ? chosen.slice(0, colon) : chosen;
}

const DOUBLE_FINAL = new Set(["stop", "run", "get", "set", "put", "cut", "plan", "drop", "grep", "skip", "swap", "strip", "trim", "ship", "map", "tap", "wrap", "pin", "dig", "scan", "log", "rerun", "commit", "begin", "chat", "hit", "let", "shut", "spin", "step", "tag", "trip", "nap", "zip", "jog", "pop", "prop", "rub", "scrub", "snap", "split", "submit", "upset", "admit"]);

/** "Close Chrome" → "Closing Chrome": base-form steps read like the "I'm checking…" ones. */
function gerund(verb: string): string {
  const lower = verb.toLowerCase();
  let ing: string;
  if (DOUBLE_FINAL.has(lower)) ing = `${verb}${verb.at(-1)}ing`;
  else if (/ie$/.test(lower)) ing = `${verb.slice(0, -2)}ying`;
  else if (/[^aeiouy]e$/.test(lower) && lower !== "be") ing = `${verb.slice(0, -1)}ing`;
  else ing = `${verb}ing`;
  return ing;
}

const BASE_VERB_LEAD = /^(?:I(?:'ll| will| need to| want to| should| have to| must|'d like to| plan to| can| am going to|'m going to|'m about to| am about to)|Let me|Let's|Now let me|My next step is to|Time to)\s+/i;

/**
 * The first sentence of a step's reasoning, turned into a title: "I'm checking whether the
 * port is free, since…" becomes "Checking whether the port is free". A bold heading (as some
 * models write their summaries) is used as is. Null when there is nothing usable.
 */
export function intentFromThought(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const heading = trimmed.match(/^\*\*([^*\n]{3,120})\*\*/);
  let s = heading ? heading[1]! : pickIntentSentence(trimmed.replace(/`([^`]+)`/g, "$1").replace(/\*\*?([^*]+)\*\*?/g, "$1"));
  let base = false;
  for (let i = 0; i < 3; i++) {
    const before = s;
    s = s.replace(/^(?:ok(?:ay)?|alright|so|now|next|first|then|great|good|right|hmm|also|finally)[,:]?\s+/i, "");
    const led = s.replace(BASE_VERB_LEAD, "");
    if (led !== s) { base = true; s = led; }
    s = s.replace(/^I(?:'m| am)\s+(?:now\s+|also\s+|still\s+)?/i, "");
    s = s.replace(/^I(?:'ve| have)\s+/i, "");
    s = s.replace(/^I\s+(?=[a-z]+ed\b)/i, "");
    if (s === before) break;
  }
  // "close Chrome" after "I'll" is a plan; as a title it reads as what is happening: "Closing Chrome".
  if (base) s = s.replace(/^([A-Za-z]+)(?=\s|$)/, (verb) => (/ing$/i.test(verb) || !/^[a-z]+$/i.test(verb) ? verb : gerund(verb)));
  // A clause after the point ("…, since X" / "…, so I'll Y") is reasoning, not the step.
  const clause = s.search(/,\s+(?:since|because|so|which|as|but|and\b|then|though|while|using|with|so that|both)\b| — | – /);
  if (clause > 20) s = s.slice(0, clause);
  s = s.trim().replace(/[.:;,]+$/, "");
  if (s.length < 4) return null;
  if (s.length > 120) s = `${s.slice(0, 119).replace(/\s+\S*$/, "")}…`;
  return s.charAt(0).toUpperCase() + s.slice(1);
}
