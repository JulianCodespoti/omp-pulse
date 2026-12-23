import { useCallback, useSyncExternalStore } from "react";
import { readPairingToken } from "../platform/browser-storage";
import type { MagicKeyword } from "../domain/magic-keywords";
import { DaemonApi } from "./rpc-client";

/** One change on the computer is told in several events; they share one read. */
const CHANGE_SETTLE_MS = 250;

interface PromptConfigOwner {
  sessionPath: string;
  keywords: readonly MagicKeyword[] | null;
  listeners: Set<() => void>;
  /** What was read may no longer hold: show nothing from it, and read again. */
  invalidate: () => void;
  stop: () => void;
}
const owners = new Map<string, PromptConfigOwner>();
const unavailable = () => null;

/**
 * Something the keywords depend on (omp's settings, model, tools or plan mode)
 * may have changed, in one chat or in all of them. omp has no event for the
 * keywords themselves, and asking it every 15 s took up to a second of its time
 * for as long as a chat was on screen.
 */
export function invalidatePromptConfig(sessionPath?: string): void {
  for (const owner of owners.values()) if (sessionPath === undefined || owner.sessionPath === sessionPath) owner.invalidate();
}

/** One read-only metadata owner per credential/session, shared by editor and transcript. */
export function usePromptKeywords(sessionPath: string | null | undefined): readonly MagicKeyword[] | null {
  // Assistant rows have no keywords. Opening or paging a large conversation
  // used to read synchronous browser storage for every one of them.
  const token = sessionPath ? readPairingToken() ?? "" : "";
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  const key = JSON.stringify([origin, token, sessionPath]);
  const subscribe = useCallback((listener: () => void) => {
    if (!sessionPath || !token) return () => {};
    let owner = owners.get(key);
    if (!owner) {
      let generation = 0, stopped = false, settling: number | null = null;
      const api = new DaemonApi(token, origin);
      owner = { sessionPath, keywords: null, listeners: new Set(), invalidate: () => {}, stop: () => {} };
      const current = owner;
      const publish = (keywords: readonly MagicKeyword[] | null) => {
        current.keywords = keywords;
        for (const notify of current.listeners) notify();
      };
      const settled = () => {
        if (settling !== null) window.clearTimeout(settling);
        settling = null;
      };
      const refresh = () => {
        settled();
        const request = ++generation;
        // A previous successful read is not proof after settings/tools change.
        publish(null);
        void Promise.resolve().then(() => {
          if (stopped || request !== generation || readPairingToken() !== token) return null;
          return api.getPromptConfig(sessionPath);
        }).then(config => {
          if (config && !stopped && request === generation && readPairingToken() === token) publish(config.magicKeywords);
        }, () => {
          if (!stopped && request === generation) publish(null);
        });
      };
      const focus = () => { if (document.visibilityState !== "hidden") refresh(); };
      current.invalidate = () => {
        settled();
        generation++;
        publish(null);
        // Showing the page again reads anyway.
        if (document.visibilityState !== "hidden") settling = window.setTimeout(refresh, CHANGE_SETTLE_MS);
      };
      window.addEventListener("focus", focus);
      document.addEventListener("visibilitychange", focus);
      current.stop = () => {
        stopped = true;
        generation++;
        settled();
        window.removeEventListener("focus", focus);
        document.removeEventListener("visibilitychange", focus);
      };
      owners.set(key, current);
      refresh();
    }
    owner.listeners.add(listener);
    return () => {
      owner.listeners.delete(listener);
      if (owner.listeners.size === 0) {
        owner.stop();
        if (owners.get(key) === owner) owners.delete(key);
      }
    };
  }, [key, origin, sessionPath, token]);
  const snapshot = useCallback(() => sessionPath && readPairingToken() === token ? owners.get(key)?.keywords ?? null : null, [key, sessionPath, token]);
  return useSyncExternalStore(subscribe, snapshot, unavailable);
}
