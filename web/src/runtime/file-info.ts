import type { FileInfo } from "@/domain/made-files";
import { readPairingToken } from "@/platform/browser-storage";
import { DaemonApi } from "./rpc-client";

/** `MAX_INFO_PATHS` in src/server/http/files/readable.rs. */
const PATHS_PER_REQUEST = 64;

interface Ask {
  paths: readonly string[];
  resolve: (files: FileInfo[]) => void;
  reject: (error: unknown) => void;
}

const waiting = new Map<string, Ask[]>();

/**
 * Which of `paths` exist for this chat, with their size and time. Replies on
 * screen each ask for their own few files in the same moment (opening a chat
 * mounts a dozen), and the daemon reads the transcript once per request, so
 * they travel together.
 */
export function readFileInfo(session: string, paths: readonly string[]): Promise<FileInfo[]> {
  return new Promise((resolve, reject) => {
    const asks = waiting.get(session);
    if (asks) asks.push({ paths, resolve, reject });
    else {
      waiting.set(session, [{ paths, resolve, reject }]);
      setTimeout(() => void ask(session), 0);
    }
  });
}

async function ask(session: string): Promise<void> {
  const asks = waiting.get(session) ?? [];
  waiting.delete(session);
  const all = [...new Set(asks.flatMap((one) => one.paths))];
  try {
    const api = new DaemonApi(readPairingToken());
    const found = new Map<string, FileInfo>();
    for (let from = 0; from < all.length; from += PATHS_PER_REQUEST) {
      for (const file of await api.fileInfo(session, all.slice(from, from + PATHS_PER_REQUEST))) found.set(file.path, file);
    }
    for (const one of asks) one.resolve(one.paths.flatMap((path) => found.get(path) ?? []));
  } catch (error) {
    for (const one of asks) one.reject(error);
  }
}
