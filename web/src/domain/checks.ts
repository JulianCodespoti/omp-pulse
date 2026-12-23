/**
 * Which checks a turn really ran, and how each ended.
 *
 * An agent that says "all tests pass" may have run them before its last edit, or
 * not at all. So nothing here is read from what it wrote: a check is a test,
 * type-check, lint, format-check or build command among the turn's tool calls,
 * and its outcome is the exit status omp recorded.
 *
 * INVARIANT: a result nobody recorded is "unknown". `cargo test | tail` ends like
 * `tail`, and "passed" for it would be the very claim this line is there to check.
 */
import { fileExtension, fileKind } from "./file-kind";
import { landedEdits, type UiMessage, type UiPart } from "./messages";
import { resolveInFolder } from "./page-link";
import { splitShell, unwrapCommand, type SimpleCommand } from "./shell";

export type ToolPart = Extract<UiPart, { kind: "tool" }>;

/** `unfinished`: stopped or timed out, so it says nothing about the code. */
export type CheckResult = "passed" | "failed" | "running" | "unfinished" | "unknown";

export interface Check {
  key: string;
  /** The command, without the folder change, variables and pipes around it. */
  command: string;
  /** The folder it ran in as the script named it, "" for the project's. */
  folder: string;
  result: CheckResult;
  /** What the result rests on, for the reader: "exit 101". "" when there is nothing to add. */
  detail: string;
  /** Files changed after it ran. `sure` when the agent's own edits did it, false when a command may have. */
  stale: { sure: boolean; files: string[] } | null;
  /** The call it was part of, which has the output. */
  part: ToolPart;
}

export interface TurnChecks {
  /** The last run of each, in the order they ran. */
  checks: Check[];
  /** The turn changed code, so that a check was to be expected. */
  editedCode: boolean;
  /** It started agents, whose checks are in their own transcripts. */
  delegated: boolean;
}

const toolName = (part: ToolPart) => part.name.toLowerCase().split(/[.:/]/).at(-1)!;
const isShell = (name: string) => /^(?:bash|shell|run)$/.test(name);
const isCode = (name: string) => /^(?:eval|js|python|ipython|repl)$/.test(name);

function argument(part: ToolPart, key: string): string {
  const { args } = part;
  const value = typeof args === "object" && args !== null ? (args as Record<string, unknown>)[key] : undefined;
  return typeof value === "string" ? value : "";
}

// ---- Which commands are checks -------------------------------------------------------------------

/** Asks a tool about itself, or leaves it waiting for changes: neither checks anything. */
const NO_RUN = /^(?:--help|-h|--version|-V|--list|--listTests|--list-tests|--collect-only|--co|--showConfig|--print-config|--init|--watch|--watchAll)$/;
/** Programs that check whatever their arguments are. */
const CHECKERS = new Set([
  "pytest", "py.test", "vitest", "jest", "mocha", "ava", "karma", "ctest", "tox", "nox", "rspec", "phpunit", "tsc", "vue-tsc", "tsgo",
  "svelte-check", "mypy", "pyright", "basedpyright", "eslint", "oxlint", "stylelint", "shellcheck", "flake8", "pylint", "golangci-lint",
  "hadolint", "actionlint", "yamllint", "markdownlint", "markdownlint-cli2", "phpstan", "knip", "tsup",
]);
/** Programs whose first argument decides. */
const SUBCOMMANDS: Readonly<Record<string, RegExp>> = {
  cargo: /^(?:test|t|nextest|check|c|clippy|build|b)$/, go: /^(?:test|vet|build)$/, dotnet: /^(?:test|build)$/, ruff: /^check$/,
  biome: /^(?:check|lint|ci)$/, deno: /^(?:test|check|lint)$/, playwright: /^test$/, cypress: /^run$/, vite: /^build$/, next: /^(?:build|lint)$/,
  astro: /^(?:build|check)$/, nuxt: /^(?:build|typecheck)$/, ng: /^(?:build|test|lint)$/, webpack: /^build$/, swift: /^(?:test|build)$/,
  zig: /^(?:build|test)$/, flutter: /^(?:test|analyze|build)$/, dart: /^(?:test|analyze)$/, mix: /^(?:test|compile|credo)$/,
  bazel: /^(?:test|build)$/, terraform: /^validate$/, helm: /^lint$/,
};
/** A formatter checks only when told not to write. */
const FORMATTERS = /^(?:prettier|black|isort|rustfmt|shfmt)$/;
const CHECK_ONLY = /^(?:--check|-c|-l|--list-different|--verify-no-changes|--diff|-d)$/;
/** Runs the command that follows its own words. */
const RUNNERS: Readonly<Record<string, RegExp | null>> = {
  npx: null, bunx: null, pnpx: null, uvx: null, "xvfb-run": null, "cross-env": null, flock: null,
  uv: /^run$/, poetry: /^run$/, pipenv: /^run$/, pdm: /^run$/, hatch: /^run$/, rye: /^run$/, bundle: /^exec$/, direnv: /^exec$/,
};
/** Folders a project keeps its own tools in. */
const TOOL_FOLDER = /(?:^|\/)(?:scripts?|bin|ci|tools?|e2e|tests?|specs?|__tests__|hack|dev|\.github)\//;
const SCRIPT = /\.(?:sh|bash|zsh|mjs|cjs|js|ts|mts|py|rb|ps1)$/;

/** What a project calls a script or target that checks: "test:unit", "typecheck", "check-docs". */
function namedCheck(name: string): boolean {
  const words = new Set(name.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/));
  const has = (...any: string[]) => any.some((word) => words.has(word));
  if (has("watch", "dev", "serve", "fix", "write", "update", "clean", "deploy", "publish", "install", "setup", "report", "generate", "gen")) return false;
  if (has("format", "fmt", "prettier")) return has("check", "verify", "ci", "lint", "test");
  return has("test", "tests", "spec", "e2e", "unit", "coverage", "vitest", "jest", "pytest", "playwright", "t", "selftest",
    "typecheck", "tsc", "types", "lint", "eslint", "clippy", "build", "compile", "bundle", "ci", "check", "checks", "verify", "validate", "gate", "precommit");
}

/** `scripts/ci.sh`, `./check.sh`, `tests/run.py`, `test_api.py`. A `build_report.py` makes a report and checks nothing. */
function scriptCheck(path: string): boolean {
  const name = path.split("/").pop()!, stem = name.replace(SCRIPT, "");
  if (/^test_|[._-](?:test|spec)$/i.test(stem)) return true;
  const own = TOOL_FOLDER.test(path);
  if (own && /(?:^|\/)(?:e2e|tests?)\//.test(path) && /^run\b/i.test(stem)) return true;
  if (!own && !/\.(?:sh|bash|zsh|ps1)$/.test(name)) return false;
  return /(?:^|[^a-z])build(?:[^a-z]|$)/i.test(stem) ? /^build$/i.test(stem) : namedCheck(stem);
}

/** Words that are not options, nor the value of one of `valued`. */
function positionals(args: readonly string[], valued?: RegExp): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--") return [...out, ...args.slice(i + 1)];
    if (args[i]!.startsWith("-") && args[i] !== "-") { if (valued?.test(args[i]!)) i++; }
    else out.push(args[i]!);
  }
  return out;
}

const PACKAGE_OPTION = /^(?:--prefix|-C|--dir|-w|--workspace|-F|--filter|--cwd)$/;

const programName = (program: string) => program.split(/[\\/]/).pop()!.replace(/\.(?:exe|cmd|bat)$/i, "");

/** `npx tsc` is `tsc`, and so is `flock /tmp/x npx --no-install tsc`. */
function withoutRunner(words: readonly string[]): readonly string[] {
  const [program = "", ...args] = words, name = programName(program);
  if (!Object.hasOwn(RUNNERS, name)) return words;
  const verb = RUNNERS[name];
  if (verb && !verb.test(args[0] ?? "")) return words;
  let rest = verb ? args.slice(1) : args;
  while (rest[0]?.startsWith("-") || /^\w+=/.test(rest[0] ?? "")) rest = rest.slice(/^(?:-p|--package|--with|--python|--group|-w)$/.test(rest[0]!) ? 2 : 1);
  return withoutRunner(name === "flock" || name === "direnv" ? rest.slice(1) : rest);
}

function isCheck(written: readonly string[]): boolean {
  const [program, ...args] = withoutRunner(written);
  if (!program || args.some((arg) => NO_RUN.test(arg))) return false;
  const name = programName(program);
  if (CHECKERS.has(name)) return !args.includes("--fix");
  if (FORMATTERS.test(name)) return args.some((arg) => CHECK_ONLY.test(arg));
  switch (name) {
    case "npm": case "pnpm": case "yarn": case "bun": {
      const [verb = "", ...rest] = positionals(args, PACKAGE_OPTION);
      if (/^(?:exec|dlx|x)$/.test(verb)) return isCheck(rest);
      if (name === "bun" && SCRIPT.test(verb === "run" ? rest[0] ?? "" : verb)) return scriptCheck(verb === "run" ? rest[0]! : verb);
      if (/^(?:run|run-script)$/.test(verb)) return namedCheck(rest[0] ?? "");
      // `npm build` and `npm lint` run nothing; the others take a script's name as it is.
      return name === "npm" ? /^(?:t|tst|test)$/.test(verb) : !/^(?:install|i|add|remove|update|up|link|why|list|publish|create|init)$/.test(verb) && namedCheck(verb);
    }
    case "cargo": case "ruff": case "deno": case "dotnet": case "biome": {
      const [verb = ""] = positionals(args.filter((arg) => !arg.startsWith("+")), /^(?:--manifest-path|--target|--color|--config|-Z|-C)$/);
      if (args.some((arg) => /^--(?:fix|write|apply)/.test(arg))) return false;
      return SUBCOMMANDS[name]!.test(verb) || (/^(?:fmt|format)$/.test(verb) && args.some((arg) => CHECK_ONLY.test(arg)));
    }
    case "make": case "gmake": case "ninja": case "just": case "task": case "mage": {
      if (args.some((arg) => /^(?:-n|--dry-run|--just-print)$/.test(arg))) return false;
      const targets = positionals(args, /^(?:-C|-f|-j|--file|--directory)$/).filter((target) => !target.includes("=") && !/^\d+$/.test(target));
      // Alone, make and ninja build; the others list what they could do.
      return targets.length ? targets.some(namedCheck) : name !== "just" && name !== "task" && name !== "mage";
    }
    case "gradle": case "gradlew": case "mvn": case "mvnw":
      return positionals(args).some((task) => /^(?:assemble\w*|package)$/i.test(task) || namedCheck(task.split(":").pop()!));
    case "turbo": case "nx": return positionals(args).some(namedCheck);
    case "cmake": return args.includes("--build");
    case "xcodebuild": return args.includes("test") || args.includes("build");
    case "node": case "tsx": case "ts-node": {
      if (args.some((arg) => arg === "--test" || arg === "--check")) return true;
      return scriptCheck(positionals(args, /^(?:-r|--require|--import|--loader|--experimental-loader)$/)[0] ?? "");
    }
    case "python": case "python3": case "py": {
      const at = args.indexOf("-m");
      if (at >= 0) return /^(?:unittest|compileall|py_compile|build)$/.test(args[at + 1] ?? "") || isCheck(args.slice(at + 1));
      const [script = "", verb] = positionals(args);
      return (/(?:^|\/)manage\.py$/.test(script) && verb === "test") || scriptCheck(script);
    }
    case "bash": case "sh": case "zsh": {
      const [script = ""] = positionals(args);
      return args.includes("-n") ? script !== "" : scriptCheck(script);
    }
  }
  if (Object.hasOwn(SUBCOMMANDS, name)) return SUBCOMMANDS[name]!.test(positionals(args)[0] ?? "");
  return SCRIPT.test(program) || TOOL_FOLDER.test(program) ? scriptCheck(program) : false;
}

// ---- Which commands change files -----------------------------------------------------------------

/** Files that belong to no project. */
const SCRATCH = /^(?:\/tmp\/|\/var\/(?:tmp|folders)\/|\/private\/|\/dev\/|\$\{?TMPDIR|[A-Za-z]:[\\/](?:Windows[\\/]Temp|Temp)[\\/])/i;
const isSource = (path: string) => fileKind(path) === "text" && !SCRATCH.test(path)
  && !["", "txt", "log", "out", "lock", "tmp", "pid"].includes(fileExtension(path)) || /(?:^|\/)(?:Makefile|Dockerfile)$/.test(path);
const TREE_CHANGES = /^(?:apply|am|checkout|switch|restore|stash|reset|merge|rebase|pull|cherry-pick|revert|clean)$/;

/** The source files a command may have changed; [] for "some", null for none that its words show. */
function changedBy(cmd: SimpleCommand, words: readonly string[]): string[] | null {
  const [program = "", ...args] = withoutRunner(words);
  const name = programName(program), [verb = ""] = positionals(args);
  const files = positionals(args).filter(isSource);
  const written = cmd.redirects.filter(({ op, target }) => /^(?:>|>>)$/.test(op) && isSource(target)).map(({ target }) => target);
  if (written.length) return written;
  switch (name) {
    case "sed": case "perl": return args.some((arg) => /^-[a-zA-Z]*i|^--in-place/.test(arg)) ? files : null;
    case "tee": case "mv": case "cp": case "rm": return files.length ? files : null;
    case "patch": case "ast_edit": case "edit": case "apply_patch": return [];
    case "git": return TREE_CHANGES.test(positionals(args, /^(?:-C|-c)$/)[0] ?? "") ? [] : null;
    case "python": case "python3": case "node": case "ruby": {
      const at = args.findIndex((arg) => arg === "-c" || arg === "-e"), body = cmd.heredoc ?? args[at + 1] ?? "";
      if (at < 0 && cmd.heredoc === null) return null;
      return /open\([^)]*["'][wa]\+?["']|\.write_text\(|writeFileSync\(/.test(body)
        ? [...body.matchAll(/["'`]([^"'`\s]+\.\w{1,5})["'`]/g)].map((match) => match[1]!).filter(isSource).slice(0, 5) : null;
    }
  }
  if (args.some((arg) => /^(?:--fix|--write)$/.test(arg)) || /^(?:prettier|gofmt|goimports|shfmt)$/.test(name) && args.includes("-w")) return [];
  const formats = /^(?:black|isort|rustfmt)$/.test(name) || /^(?:cargo|ruff|deno|dotnet)$/.test(name) && /^(?:fmt|format|fix)$/.test(verb);
  if (formats && !args.some((arg) => CHECK_ONLY.test(arg))) return [];
  return /^(?:npm|pnpm|yarn|bun)$/.test(name) && args.some((arg) => /^(?:format|fmt|prettier|(?:lint|format)[:-](?:fix|write))$/.test(arg)) ? [] : null;
}

/** The files an `edit` or `write` call changed; not a message, a plan or a tool that `write` also reaches. */
function editedBy(part: ToolPart, name: string): string[] {
  if (part.state === "running") return [];
  const paths = part.edits?.length ? landedEdits(part).map((edit) => edit.path)
    : part.state === "ok" && /^(?:write|edit|apply_patch|hashline|ast_edit)$/.test(name) ? [argument(part, "path")] : [];
  return paths.filter((path) => path && !/^[a-z][\w+.-]+:\/\//i.test(path) && !SCRATCH.test(path));
}

// ---- How they ended ------------------------------------------------------------------------------

type Ending = Pick<Check, "result" | "detail">;

const PASSED: Ending = { result: "passed", detail: "" };
const exited = (code: number): Ending => code === 0 ? PASSED : { result: "failed", detail: `exit ${code}` };
const TIMED_OUT: Ending = { result: "unfinished", detail: "timed out" };
const unknown = (detail: string): Ending => ({ result: "unknown", detail });

/** How the whole call ended. */
function endingOf(part: ToolPart): Ending {
  if (part.job) return { result: "running", detail: "in the background" };
  if (part.state === "running") return { result: "unfinished", detail: "stopped before it finished" };
  const { shell } = part, output = part.output ?? "";
  if (shell?.kind === "timeout") return TIMED_OUT;
  if (shell?.kind === "cancelled") return { result: "unfinished", detail: "cancelled" };
  if (shell?.kind === "exit") return exited(shell.code);
  if (part.state === "ok") return PASSED;
  if (/\[missing exit status\]/.test(output.slice(-400))) return unknown("no exit status was recorded");
  return /^Tool call denied\b/.test(output) ? { result: "unfinished", detail: "not allowed to run" } : { result: "failed", detail: "" };
}

/** Commands that cannot be what failed. */
const HARMLESS = new Set(["cd", "pushd", "popd", "echo", "printf", "export", "set", "source", ".", "true", ":", "unset", "sleep"]);
const COMPOUND = new Set(["if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac", "select", "function", "!"]);

/**
 * How the command at `at` ended, by how its script did. The script's status is that of its last command, and of those tied
 * to it with `&&`: of `a; b | c && d` that is c and d.
 */
function endingWithin(script: readonly SimpleCommand[], at: number, whole: Ending): Ending {
  if (whole.result === "running") return whole;
  const cmd = script[at]!;
  if (cmd.join === "&") return unknown("it was left running in the background");
  if (script.some(({ words }) => COMPOUND.has(words[0] ?? ""))) return unknown("the script did not report it");
  const options = script.flatMap(({ words }) => words[0] === "set" ? words.slice(1) : []);
  const strict = options.some((word) => /^-[a-z]*e/.test(word) || word === "errexit"), pipefail = options.includes("pipefail");
  const tied = ({ join }: SimpleCommand) => join === "&&" || strict && (join === ";" || join === "\n") || pipefail && join === "|";
  let first = script.length - 1;
  while (first > 0 && tied(script[first - 1]!)) first--;
  if (at < first) return unknown(cmd.join === "|" ? "a pipe hid it" : "a later command hid it");
  // After `||` it may never have run.
  if (first > 0 && script[first - 1]!.join === "||" && whole.result === "passed") return unknown("the script did not report it");
  if (whole.result === "passed") return whole;
  const suspects = script.slice(first).filter(({ words }) => !HARMLESS.has(words[0] ?? ""));
  if (suspects.length === 1) return whole;
  return unknown(whole.result === "failed" ? "a part of the command failed, and which one is not recorded" : `the command ${whole.detail}`);
}

// ---- A turn --------------------------------------------------------------------------------------

interface Ran {
  command: string;
  folder: string;
  ending: Ending;
}

interface Step {
  check?: Ran;
  /** Source files it may have changed, as `changedBy`. */
  changed?: string[];
}

/** How much a program prints does not make it another check. */
const QUIET = /^(?:-q|--quiet|-v|-vv|--verbose|--color(?:=.*)?|--no-color|--nocapture)$/;
const spaced = (text: string) => text.replace(/\s+/g, " ").trim();
/** omp leaves out a keyword in front, and the daemon the end of a very long command. */
function sameCommand(written: string, recorded: string): boolean {
  const all = spaced(written), part = spaced(recorded);
  return all === part || all.endsWith(` ${part}`) || part.length > 300 && all.includes(part);
}
const quoted = (word: string) => /[\s"'$;&|<>()]/.test(word) ? `'${word}'` : word;

/** The checks and changes in a script, in order. `ends`: how omp saw each of its commands end. */
function stepsOf(source: string, folder: string, whole: Ending, ends: ToolPart["commands"], depth = 0): Step[] {
  const script = splitShell(source), left = ends?.slice() ?? [], steps: Step[] = [];
  let here = folder;
  script.forEach((cmd, at) => {
    const { words, header } = unwrapCommand(cmd.words);
    const recorded = left.findIndex(({ text }) => sameCommand(cmd.text, text));
    const [end] = recorded < 0 ? [] : left.splice(recorded, 1);
    // `&&` passed over it.
    if (end?.status === null) return;
    if (header || !words.length && !cmd.redirects.length) return;
    if ((words[0] === "cd" || words[0] === "pushd") && words[1] && words[1] !== "-") {
      here = resolveInFolder(here && `${here}/`, words[1].replace(/\/+$/, "") || "/");
      return;
    }
    const ended = end && whole.result !== "running" ? exited(end.status) : endingWithin(script, at, whole);
    // What `timeout` exits with when it stopped the command.
    const ending = ended.detail === "exit 124" && /(?:^|\s)timeout\s/.test(cmd.text) ? TIMED_OUT : ended;
    const inline = /^(?:ba|z)?sh$/.test(words[0]?.split("/").pop() ?? "") ? words.findIndex((word) => /^-[a-z]*c$/.test(word)) : -1;
    if (inline > 0 && words[inline + 1] && depth < 3) {
      steps.push(...stepsOf(words[inline + 1]!, here, ending, undefined, depth + 1));
      return;
    }
    if (isCheck(words)) steps.push({ check: { command: words.map(quoted).join(" "), folder: here, ending } });
    const changed = changedBy(cmd, words);
    if (changed) steps.push({ changed });
  });
  return steps;
}

/** A check that a piece of code starts. What became of it, only the code knows. */
const IN_CODE = /\b(?:cargo (?:test|check|clippy|build)|(?:npm|pnpm|yarn|bun) (?:test|run [\w:-]*(?:test|lint|build|check)[\w:-]*)|npx (?:tsc|vitest|jest|eslint|playwright test)|node [^"'`\n]*--test|pytest|go (?:test|vet|build)|dotnet (?:test|build)|scripts\/ci\.sh)[^"'`\n)\]]{0,120}/;

/** What `turn` checked: the assistant's messages between two of the user's. */
export function turnChecks(turn: readonly UiMessage[]): TurnChecks {
  const last = new Map<string, Check>();
  let editedCode = false, delegated = false;
  const changed = (files: string[], sure: boolean) => {
    for (const check of last.values()) {
      const before = check.stale ?? { sure: false, files: [] };
      check.stale = { sure: before.sure || sure, files: [...new Set([...before.files, ...files])] };
    }
  };
  const ran = (part: ToolPart, { command, folder, ending }: Ran) => {
    const key = `${folder}\n${command.split(" ").filter((word) => !QUIET.test(word)).join(" ")}`;
    // The last run counts, and stands where it ran.
    last.delete(key);
    last.set(key, { key, command, folder, ...ending, stale: null, part });
  };
  for (const { role, parts } of turn) {
    if (role !== "assistant") continue;
    for (const part of parts) {
      if (part.kind !== "tool") continue;
      const name = toolName(part);
      if (name === "task") delegated = true;
      if (isShell(name)) {
        for (const step of stepsOf(argument(part, "command"), argument(part, "cwd"), endingOf(part), part.commands)) {
          if (step.check) ran(part, step.check);
          else if (step.changed) {
            changed(step.changed, false);
            editedCode ||= step.changed.length > 0;
          }
        }
        continue;
      }
      const inCode = isCode(name) ? IN_CODE.exec(argument(part, "code"))?.[0] : undefined;
      if (inCode) ran(part, { command: inCode.trim(), folder: "", ending: unknown("the code that ran it did not report it") });
      const files = editedBy(part, name);
      if (!files.length) continue;
      changed(files, true);
      editedCode ||= files.some(isSource);
    }
  }
  return { checks: [...last.values()], editedCode, delegated };
}

// ---- In words ------------------------------------------------------------------------------------

export type ChecksTone = "good" | "bad" | "unsure" | "none";

const many = (count: number) => `${count} ${count === 1 ? "check" : "checks"}`;

/** The line under the reply, or null when there is nothing to say. A result that files have changed since is not counted as passed. */
export function checksLine({ checks, editedCode, delegated }: TurnChecks): { text: string; tone: ChecksTone } | null {
  if (!checks.length) {
    if (!editedCode) return null;
    return { text: delegated ? "No checks ran in this chat" : "No checks ran", tone: "none" };
  }
  const failed = checks.filter(({ result }) => result === "failed");
  if (failed.length) {
    const text = checks.length === 1 ? "1 check failed" : `${failed.length} of ${many(checks.length)} failed`;
    return { text: failed.every(({ stale }) => stale) ? `${text}, then files changed` : text, tone: "bad" };
  }
  const count = (test: (check: Check) => boolean) => checks.filter(test).length;
  const old = count(({ stale }) => stale !== null), fresh = (result: CheckResult) => count((check) => !check.stale && check.result === result);
  const said: [number, string][] = [
    [fresh("passed"), "passed"], [old, "out of date"], [fresh("running"), "still running"], [fresh("unfinished"), "unfinished"], [fresh("unknown"), "unknown"],
  ];
  const [first, ...others] = said.filter(([number]) => number > 0);
  const text = [`${many(first![0])} ${first![1] === "unknown" ? "ran, result unknown" : first![1]}`, ...others.map(([number, words]) => `${number} ${words}`)].join(", ");
  return { text, tone: fresh("passed") === checks.length ? "good" : "unsure" };
}

const WORDS: Readonly<Record<CheckResult, string>> = {
  passed: "Passed", failed: "Failed", running: "Still running", unfinished: "Did not finish", unknown: "Result unknown",
};

/** How one check ended: "Failed · exit 101", and what makes that old news. */
export function checkWords({ result, detail, stale }: Check): { result: string; stale: string | null } {
  const names = stale?.files.map((path) => path.split(/[\\/]/).pop()!) ?? [];
  const shown = names.length > 3 ? `${names.slice(0, 2).join(", ")} and ${names.length - 2} more` : names.join(", ");
  return {
    result: [WORDS[result], detail].filter(Boolean).join(result === "unknown" ? ": " : " · "),
    stale: stale && `Files ${stale.sure ? "changed" : "may have changed"} after this ran${shown ? `: ${shown}` : ""}`,
  };
}

/** A call that can have made files, so that the computer looks for what changed while it ran: not one that only checked or read. */
export function mayMakeFiles(part: ToolPart): boolean {
  const name = toolName(part);
  if (part.state === "running" || part.job) return false;
  if (isCode(name)) return true;
  if (!isShell(name)) return false;
  const programs = splitShell(argument(part, "command")).map((cmd) => ({ cmd, words: unwrapCommand(cmd.words).words }));
  // Files that git brings are somebody's earlier work.
  if (programs.some(({ words }) => words[0] === "git" && (TREE_CHANGES.test(positionals(words.slice(1), /^(?:-C|-c)$/)[0] ?? "") || words.includes("clone")))) return false;
  return programs.some(({ cmd, words }) => cmd.redirects.some(({ op, target }) => /^(?:>|>>)$/.test(op) && !SCRATCH.test(target))
    || words.length > 0 && !READERS.has(programName(words[0]!)) && !/^(?:install|i|ci|add|remove|update|fmt|format|tree)$/.test(words[1] ?? "") && !isCheck(words));
}

const READERS = new Set([
  ...HARMLESS, "ls", "cat", "head", "tail", "grep", "egrep", "fgrep", "rg", "find", "fd", "wc", "sort", "uniq", "cut", "tr", "awk", "sed", "jq", "less",
  "stat", "file", "du", "df", "ps", "pgrep", "which", "type", "pwd", "date", "env", "printenv", "whoami", "hostname", "uname", "diff", "cmp", "test", "[", "[[",
  "git", "gh", "tree", "realpath", "readlink", "dirname", "basename", "mkdir", "rm", "rmdir", "touch", "chmod", "chown", "kill", "pkill", "wait", "exit", "return",
  "local", "read", "false", "sha256sum", "md5sum", "seq", "ln",
  "ssh", "systemctl", "journalctl", "ping", "ss", "lsof",
]);
