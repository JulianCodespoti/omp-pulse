import { fileKind, type FileKind } from "./file-kind";
import type { UiMessage, UiPart } from "./messages";

/**
 * The files a turn produced, for the list under its reply.
 *
 * Nothing in a transcript says "this is the result": a report is written by a
 * script the agent ran. What it does do is name the result in its reply. So a
 * reply's named files are candidates, and the daemon's word on each (it
 * exists, and it changed since the turn began) decides. A file the agent wrote
 * itself needs no naming. Source code is left to "Edited N files".
 */

/** As the daemon's `/api/file-info` accepts in one request, shared by every reply on screen. */
export const MAX_CANDIDATES = 24;
/** A file system may round a time down to the second, or two on FAT. */
const CLOCK_SLACK_MS = 2_000;

export interface FileInfo {
  path: string;
  size: number;
  mtime: number;
}

export interface MadeFile extends FileInfo {
  name: string;
  /** The folder it was named in, "" for the project folder. */
  folder: string;
  kind: FileKind;
  /** The computer found it by its time: neither the reply nor a `write` call names it. */
  found?: true;
  /** Nor does a command of the turn. That it changed while one ran is all that is known. */
  guess?: true;
}

/** A result file that changed while one of the turn's commands ran, by the daemon's `/api/changed-files`. */
export interface ChangedFile extends FileInfo {
  /** One of the commands names it, or the end of a short output. */
  named: boolean;
}

export interface Candidates {
  /** Named by the reply: offered only when the turn changed them. */
  named: string[];
  /** Written by the agent's own `write` tool in this turn. */
  written: string[];
}

const NAMED_RE = /!?\[[^\]\n]*\]\(<?([^)\n>]+?)>?(?:\s+"[^"\n]*")?\)|`([^`\n]+)`|([^\s"'`<>|()[\]{}*,;]+)/g;

function resultPath(token: string): string | null {
  const path = token.trim().replace(/^file:\/\/(?=\/)/i, "").replace(/[.:!?]+$/, "").replace(/(?::\d+){1,2}$/, "");
  if (!path || path.length > 1024 || /:\/\/|[*{}$"'<>|\n]/.test(path) || fileKind(path) === "text") return null;
  // `.pdf` alone is a type, not a file.
  const name = path.split(/[\\/]/).pop()!;
  return name.startsWith(".") ? null : path;
}

/**
 * The file a finished `write` call saved, as the call named it. Not read from
 * recorded edits: a write reports where it saved, never a diff.
 */
function writtenPath(part: UiPart): string | null {
  if (part.kind !== "tool" || part.state !== "ok" || part.name.toLowerCase().split(/[.:/]/).at(-1) !== "write") return null;
  const args = part.args;
  return typeof args === "object" && args !== null && "path" in args && typeof args.path === "string" ? args.path : null;
}

const nameOf = (path: string) => path.split(/[\\/]/).pop()!;

export function madeFileCandidates(reply: string, turn: readonly UiMessage[]): Candidates {
  const named: string[] = [];
  for (const match of reply.matchAll(NAMED_RE)) {
    // A picture in the reply is already in front of the reader.
    if (match[0].startsWith("![")) continue;
    const path = resultPath(match[1] ?? match[2] ?? match[3] ?? "");
    if (path && !named.includes(path)) named.push(path);
  }
  const written: string[] = [];
  for (const message of turn) {
    for (const part of message.parts) {
      const path = writtenPath(part);
      const kind = path === null ? "text" : fileKind(path);
      // Notes and docs an agent writes along the way are edits; one worth reading gets named.
      if (path !== null && kind !== "text" && kind !== "markdown" && !written.includes(path)) written.push(path);
    }
  }
  // The last files named and written are the likeliest results of a long turn.
  return { named: named.slice(-MAX_CANDIDATES), written: written.slice(-MAX_CANDIDATES) };
}

/**
 * This turn's results: first those the reply names, in its order, then those the agent wrote, then those its commands left
 * behind (`changed`), the newest first.
 */
export function madeFiles(candidates: Candidates, info: readonly FileInfo[], startedAt: number | undefined, changed: readonly ChangedFile[] = []): MadeFile[] {
  const byPath = new Map(info.map((file) => [file.path, file]));
  const out: MadeFile[] = [];
  const add = ({ path, size, mtime }: FileInfo, how?: Pick<MadeFile, "found" | "guess">) => {
    const name = nameOf(path);
    // One file, named by two paths: `out/report.pdf` and its full path.
    if (out.some((made) => made.name === name && made.size === size && made.mtime === mtime)) return;
    out.push({ path, size, mtime, name, folder: path.slice(0, path.length - name.length).replace(/^\.\//, ""), kind: fileKind(path), ...how });
  };
  for (const path of [...candidates.named, ...candidates.written]) {
    const file = byPath.get(path);
    if (file && (candidates.written.includes(path) || startedAt !== undefined && file.mtime >= startedAt - CLOCK_SLACK_MS)) add(file);
  }
  for (const { named, ...file } of changed) add(file, named ? { found: true } : { found: true, guess: true });
  return out;
}
