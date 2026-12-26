/** Titles and counters in the catalogue; fetch text only for an open page. */
import { useState } from "react";
import { readPairingToken } from "../../platform/browser-storage";
import { invalidateResourceScopes, resourceKeys } from "../../runtime/resource-cache";
import { DaemonApi } from "../../runtime/rpc-client";
import { showErrorToast } from "../Notices";
import { useDirectorResource } from "./knowledge";

export type Mode = "off" | "capture" | "use";
export type PageState = "active" | "expired" | "stale" | "retired";
export type Change = "save" | "retire" | "restore" | "promote" | "helpful" | "harmful";
export interface Title {
  id: number;
  revision: number;
  title: string;
  author: "agent" | "director" | "dream" | "you";
  action: Change;
  at: number;
  expires: number | null;
  project: string | null;
  locked: boolean;
  skill: boolean;
}
export interface Card extends Title { state: PageState; helpful: boolean }
interface Version extends Title {
  text: string;
  source: { session: string; entryId?: string } | null;
  basedOn: number[];
}
export interface Detail { page: Version; state: PageState; versions: Version[]; helpful: boolean }
export interface Catalogue {
  setting: { mode: Mode; revision: number };
  usage: { searches: number; historySearches: number; reads: number; returnedBytes: number };
  changes: number;
  helpful: number;
  harmful: number;
  pages: Card[];
  activity: Card[];
}
const PATH = "/api/director/library";
export function useCatalogue(active: boolean) {
  return useDirectorResource<Catalogue>(resourceKeys.directorLibrary(), PATH, active);
}
export function usePage(id: number, active: boolean) {
  return useDirectorResource<Detail>(resourceKeys.directorLibrary(id), `${PATH}?id=${id}`, active);
}

type Edit = { action: "mode"; mode: Mode; revision: number }
  | { action: "save"; id?: number; revision?: number; title: string; text: string; days: number; basedOn?: number[] }
  | { action: "forget" | Exclude<Change, "save">; id: number; revision: number; to?: number };

export function useLibraryChange() {
  const [busy, setBusy] = useState(false);
  const change = async (edit: Edit): Promise<boolean> => {
    setBusy(true);
    const token = readPairingToken() ?? "";
    try {
      await new DaemonApi(token).fetchJson(PATH, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(edit),
      });
      return true;
    } catch (error) {
      showErrorToast(error);
      return false;
    } finally {
      // A rejected edit often means another owner got there first.
      invalidateResourceScopes(token, ["director"]);
      setBusy(false);
    }
  };
  return { busy, change };
}
