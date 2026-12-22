import type { WorkspaceFileSummary } from "../runtime/api-types";

/** Git reports the entire repository, even from a subfolder. File reads
 * and draft keys are relative to the session folder. Don't offer a sibling
 * file or guess a path when the two roots cannot be matched literally. */
export function changedFilePath(root: string | null, cwd: string, file: WorkspaceFileSummary): string | null {
  if (!root || !cwd || file.binary || file.status === "deleted") return null;
  if (/[\\:\0]/.test(file.path) || file.path.split("/").some(part => !part || part === "." || part === "..")) return null;
  const directory = (path: string) => {
    const normal = /^[A-Za-z]:[\\/]/.test(path) ? path.replaceAll("\\", "/") : path;
    return normal.endsWith("/") ? normal : `${normal}/`;
  };
  const repo = directory(root);
  const folder = directory(cwd);
  if (!folder.startsWith(repo)) return null;
  const prefix = folder.slice(repo.length);
  return file.path.startsWith(prefix) ? file.path.slice(prefix.length) : null;
}
