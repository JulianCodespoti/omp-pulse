/**
 * A shell script taken apart into its simple commands, from its text alone: quotes, heredocs, pipes,
 * loops and `$(…)` respected, nothing executed. The tool rows name what a command did with it
 * (`app/parts/tools/shell-describe.ts`), and the line under a reply finds the checks in it (`checks.ts`).
 */

/** What stands between a command and the next one: "" after the last. */
export type ShellJoin = "&&" | "||" | ";" | "|" | "&" | "\n" | "";

/** One simple command as the shell would run it, with its unquoted words. */
export interface SimpleCommand {
  words: string[];
  /** Words as written, quotes kept; a pattern reads better with them gone, a path without. */
  heredoc: string | null;
  redirects: { op: string; target: string }[];
  /** Position in its pipeline (0 = first) and the pipeline it belongs to. */
  stage: number;
  pipeline: SimpleCommand[];
  background: boolean;
  /** As written, redirects included and heredoc body not. */
  text: string;
  join: ShellJoin;
}

/** Reads `$(…)`, `${…}` or a backtick span starting at `i`; returns the end index (exclusive). */
export function skipSubstitution(src: string, i: number): number {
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
  let from = 0;
  /** The last command is the end of a `( … )` or `{ … }`: what follows that joins it to the next one. */
  let closed = false;
  const pendingHeredocs: { cmd: SimpleCommand; delim: string; strip: boolean }[] = [];

  function fresh(): SimpleCommand {
    return { words: [], heredoc: null, redirects: [], stage: 0, pipeline: [], background: false, text: "", join: "" };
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
  function endCommand(op: ShellJoin) {
    endWord();
    if (cmd.words.length || cmd.redirects.length) {
      cmd.text = src.slice(from, i).trimEnd();
      cmd.join = op;
      cmd.stage = pipeline.length;
      pipeline.push(cmd);
      cmd.pipeline = pipeline;
      if (op === "&") cmd.background = true;
      out.push(cmd);
    } else if (closed) out.at(-1)!.join = op;
    closed = false;
    if (op !== "|") pipeline = [];
    cmd = fresh();
  }

  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (!inWord && pendingRedirect === null && !cmd.words.length && !cmd.redirects.length) from = i;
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
    if (c === ")" || !inWord && (c === "(" || c === "{" || c === "}")) {
      // Subshells and groups: the commands inside are what matter. A `)` ends a word, as in `(cd web && npm test)`.
      if (c === ")" || c === "}") { endCommand(";"); closed = out.length > 0; }
      else endWord();
      i++; continue;
    }
    word += c; inWord = true; i++;
  }
  endCommand("");
  return out;
}

const WRAPPERS = new Set(["xargs", "sudo", "env", "nice", "ionice", "timeout", "nohup", "exec", "command", "time", "stdbuf", "setsid", "chronic", "doas", "unbuffer"]);
const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "time", "{", "}"]);

/**
 * The words of the program a command really runs, without the assignments, keywords and wrappers in
 * front of it. `header`: it is the head of a loop or a function, which runs nothing itself.
 */
export function unwrapCommand(words: string[]): { words: string[]; viaXargs: boolean; header: boolean } {
  let viaXargs = false;
  for (;;) {
    const head = words[0];
    if (head === undefined) break;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head) || KEYWORDS.has(head)) { words = words.slice(1); continue; }
    if (head === "for" || head === "case" || head === "select" || head === "function") return { words, viaXargs, header: true };
    if (WRAPPERS.has(head)) {
      words = words.slice(1);
      if (head === "xargs") {
        viaXargs = true;
        while (words[0]?.startsWith("-")) words = words.slice(/^-[IdEnPsL]$/.test(words[0]) ? 2 : 1);
        continue;
      }
      if (head === "timeout") while (words[0] && (words[0].startsWith("-") || /^\d+(?:\.\d+)?[smhd]?$/.test(words[0]))) words = words.slice(1);
      else if (head === "nice" || head === "ionice") { while (words[0]?.startsWith("-")) words = words.slice(words[0] === "-n" || words[0] === "-c" ? 2 : 1); }
      else while (words[0]?.startsWith("-") || (head === "env" && /^[A-Za-z_]\w*=/.test(words[0] ?? ""))) words = words.slice(head === "env" && words[0] === "-u" ? 2 : 1);
      continue;
    }
    if (head === "mise" && words[1] === "exec") { const dash = words.indexOf("--"); words = dash >= 0 ? words.slice(dash + 1) : words.slice(2); continue; }
    break;
  }
  return { words, viaXargs, header: false };
}
