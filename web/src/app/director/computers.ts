/**
 * Director lives on one computer and looks after the chats of others too. What this page knows of that: which
 * computers those are, or where Director is if it is not here.
 */
import { getOmpLocal, openChatOnComputer, readLocalState } from "../../platform/local-mode";
import { DaemonApi } from "../../runtime/rpc-client";
import { handOver, type Brought } from "../../platform/handover";
import { readPairingToken } from "../../platform/browser-storage";
import { resourceKeys, type UseCachedResourceResult } from "../../runtime/resource-cache";
import { useDirectorResource } from "./knowledge";

export interface DirectorComputer {
  id: string;
  name: string;
  url: string;
  reach: "online" | "offline" | "refused" | "unknown";
}

export interface DirectorComputers {
  /** What this page's computer is called. */
  here: string;
  /** Where Director lives, when that is another computer. */
  home: { name: string; url: string } | null;
  /** The others that it looks after from here. */
  computers: DirectorComputer[];
}

/** The app reads this as it starts (`hydrateFromBootstrap`). `active`: Director is on screen, so it is kept up to date. */
export function useDirectorComputers(active: boolean): UseCachedResourceResult<DirectorComputers> {
  return useDirectorResource<DirectorComputers>(resourceKeys.directorComputers(), "/api/computers", active);
}

/** In a link (`#s=`), the place of a chat's path: whichever conversation Director is in there. */
export const DIRECTOR_LINK = "director";

/** A chat of another computer goes by `pulse://<computer>/<its path there>` (src/server/computers.rs). */
export function chatElsewhere(path: string): { computer: string; path: string } | null {
  const [, computer, there] = /^pulse:\/\/([^/]+)\/([^]*)$/.exec(path) ?? [];
  return computer && there ? { computer, path: there } : null;
}

/** What the computer of a chat is called, when that is another one. */
export function useComputerOf(path: string | null | undefined): string | undefined {
  const { data } = useDirectorComputers(true);
  const chat = path ? chatElsewhere(path) : null;
  return chat ? data?.computers.find((computer) => computer.id === chat.computer)?.name : undefined;
}

/**
 * Has something done in a chat of another computer, through the one that Director lives on. Returns why it was not
 * done; it throws when nobody knows whether it was.
 */
export async function askElsewhere(path: string, what: "prompt" | "prewarm", body: Record<string, unknown> = {}): Promise<string | null> {
  const chat = chatElsewhere(path);
  if (!chat) return "This chat is not on another computer.";
  const answer = await new DaemonApi(readPairingToken() ?? "").fetchJson<{ receipt?: { state?: string; error?: string } }>(
    `/api/computers/${encodeURIComponent(chat.computer)}/${what}`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionPath: chat.path, ...body }) },
  );
  return answer.receipt?.state === "failed" ? answer.receipt.error || "It was not sent." : null;
}

/** For somebody who goes to Director before the app has read where that is. */
export function readDirectorComputers(): Promise<DirectorComputers> {
  return new DaemonApi(readPairingToken() ?? "").fetchJson<DirectorComputers>("/api/computers");
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
};

/** The address that this phone has saved for a computer, null when it is not paired with that. A browser goes to any. */
export function savedAddress(url: string): string | null {
  const bridge = getOmpLocal();
  if (!bridge) return url;
  return readLocalState(bridge)?.computers?.find((saved) => hostOf(saved) === hostOf(url)) ?? null;
}

/**
 * Goes to a chat on another computer's page, with what is taken along. `needed`: without that there is no use in
 * going. Returns why not, else null.
 */
export function goToChat({ url, name }: { url: string; name: string }, path: string, bring?: Brought, needed = false): string | null {
  const bridge = getOmpLocal();
  const address = savedAddress(url);
  if (!address) return `This phone isn’t paired with ${name}. Pair it to go there.`;
  if (bring && !handOver(url, bring) && needed) return `Update the Pulse app to take this to ${name}.`;
  if (bridge) return openChatOnComputer(bridge, address, path);
  window.location.assign(`${address.replace(/\/+$/, "").replace(/\/app$/, "")}/app/#s=${encodeURIComponent(path)}`);
  return null;
}
