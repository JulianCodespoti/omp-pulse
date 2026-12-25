import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { usePerformance } from "../../platform/performance";
import { readPairingToken } from "../../platform/browser-storage";
import { closePanels } from "../nav/panels";
import type { Source } from "./source";
import {
  EMPTY_FLEET,
  ensureDirectorSession,
  fetchDirectorSession,
  isDirectorSessionPath,
  readDotAccent,
  resetDirectorSession,
  writeDotAccent,
  type DirectorFleetSummary,
  type DotAccentId,
} from "./director-state";

export type Origin = { path: string; id?: string; title: string; visit: object };

export type QuotedDirectorContext = {
  origin: Origin | null;
  source: Source;
};

export type Destination = { origin: Origin; insert: (text: string) => string | null };

export interface DirectorPort {
  destination: RefObject<Destination | null>;
  /** Current persistent Director session path, or null before the first message. */
  sessionPath: string | null;
  /** True when the user is currently viewing the Director conversation. */
  active: boolean;
  /** True while Director is streaming a turn. */
  working: boolean;
  /** Live fleet counts (total / running / awaiting) across regular coding chats. */
  fleet: DirectorFleetSummary;
  /** Chosen Dot accent palette. */
  accent: DotAccentId;
  setAccent: (accent: DotAccentId) => void;
  /** Pending quoted reply attached via "Discuss with Director" from another chat. */
  pendingContext: QuotedDirectorContext | null;
  /** Drop the quote; given the one a message was sent with, only while it is still that one. */
  clearPendingContext: (sent?: QuotedDirectorContext) => void;
  /** Open the persistent Director conversation (optionally carrying a quoted reply). */
  open: (source?: Source) => void;
  /** Ensure a Director session exists on the daemon (called before sending the first message). */
  ensureSession: (prewarm?: boolean) => Promise<string>;
  /** Start a fresh persistent Director conversation. */
  resetSession: () => Promise<string>;
  /** Refresh Director session + fleet summary from the daemon. */
  refresh: () => Promise<void>;
  /** Jump from Director (action card or fleet sheet) into any target chat. */
  openChat: (path: string) => void;
  /** Send a message to another chat, as its own composer would. */
  send: (path: string, text: string) => Promise<void>;
  /** Have another chat's agent started, for a message that may be about to go there. */
  warm: (path: string) => void;
}

const Director = createContext<DirectorPort | null>(null);
export const useDirector = () => useContext(Director);

/** Only the mounted regular chat composer registers as a handoff origin. */
export function useDirectorDestination(destination: Destination | null) {
  const port = useDirector();
  useLayoutEffect(() => {
    if (!port) return;
    port.destination.current = destination;
    return () => {
      if (port.destination.current === destination) port.destination.current = null;
    };
  }, [port, destination]);
}

export interface DirectorScopeProps {
  children: ReactNode;
  /** Active regular or Director chat path currently open in App. */
  activeSessionPath?: string | null;
  /** True while the app is displaying the Director conversation screen. */
  directorActive?: boolean;
  /** Navigate directly into the persistent Director room. */
  onEnterDirector?: (sessionPath: string | null) => void;
  /** Navigate from Director to any coding chat. */
  onOpenChat?: (path: string) => void;
  /** Send to a chat that is not on screen. */
  onSend?: (path: string, text: string) => Promise<unknown>;
  /** Start the agent of a chat that is not on screen. */
  onWarm?: (path: string) => void;
}

/**
 * Persistent Director conversation scope. Lives inside the pairing scope so
 * pairing changes reset Director session state cleanly.
 */
export function DirectorScope({
  children,
  activeSessionPath = null,
  directorActive = false,
  onEnterDirector,
  onOpenChat,
  onSend,
  onWarm,
}: DirectorScopeProps) {
  const destination = useRef<Destination | null>(null);
  const [sessionPath, setSessionPath] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [fleet, setFleet] = useState<DirectorFleetSummary>(EMPTY_FLEET);
  const [accent, setAccentState] = useState<DotAccentId>(readDotAccent);
  const [pendingContext, setPendingContext] = useState<QuotedDirectorContext | null>(null);
  const sessionPathRef = useRef<string | null>(sessionPath);
  sessionPathRef.current = sessionPath;

  // Keep sessionPath synced if App opened a Director session directly (e.g. deep link or reload).
  useEffect(() => {
    if (activeSessionPath && isDirectorSessionPath(activeSessionPath) && activeSessionPath !== sessionPathRef.current) {
      setSessionPath(activeSessionPath);
    }
  }, [activeSessionPath]);

  const setAccent = useCallback((next: DotAccentId) => {
    writeDotAccent(next);
    setAccentState(next);
  }, []);

  const pollScale = usePerformance().profile.pollScale;
  const pending = useRef<AbortController | null>(null);
  const validator = useRef<{ token: string; etag?: string } | null>(null);
  const invalidate = useCallback(() => {
    pending.current?.abort();
    pending.current = null;
    validator.current = null;
  }, []);
  const refresh = useCallback(async () => {
    const token = readPairingToken();
    if (!token || pending.current) return;
    const request = new AbortController();
    pending.current = request;
    const timeout = window.setTimeout(() => request.abort(), 12_000);
    try {
      const tag = validator.current?.token === token ? validator.current.etag : undefined;
      const result = await fetchDirectorSession(token, request.signal, tag);
      if (!result || request.signal.aborted || token !== readPairingToken()) return;
      const { info, etag } = result;
      validator.current = { token, etag };
      setSessionPath(info.sessionPath ?? null);
      setWorking(Boolean(info.running));
      if (info.fleet) setFleet(info.fleet);
    } catch {
      // Best-effort background refresh; keep last known state while offline.
    } finally {
      window.clearTimeout(timeout);
      if (pending.current === request) pending.current = null;
    }
  }, []);

  // Entering Director owns the initial request, including from a cold deep
  // link. Doing this in open() too raced two responses on every tab switch.
  useEffect(() => {
    if (!directorActive) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    onVisible();
    document.addEventListener("visibilitychange", onVisible);
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 20_000 * pollScale);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.clearInterval(interval);
      invalidate();
    };
  }, [directorActive, refresh, pollScale, invalidate]);

  useLayoutEffect(() => {
    const token = readPairingToken();
    const clear = () => {
      invalidate();
      setSessionPath(null);
      setWorking(false);
      setFleet(EMPTY_FLEET);
      setPendingContext(null);
    };
    const check = () => {
      if (readPairingToken() !== token) clear();
    };
    window.addEventListener("storage", check);
    window.addEventListener("app:pairing-stored", check);
    window.addEventListener("app:drafts-cleared", clear);
    return () => {
      window.removeEventListener("storage", check);
      window.removeEventListener("app:pairing-stored", check);
      window.removeEventListener("app:drafts-cleared", clear);
    };
  }, [invalidate]);

  const ensureSession = useCallback(async (prewarm = false): Promise<string> => {
    const token = readPairingToken() ?? "";
    const info = await ensureDirectorSession(token, { prewarm });
    if (!info.sessionPath) {
      throw new Error("Director chat could not be created.");
    }
    invalidate();
    setSessionPath(info.sessionPath);
    setWorking(Boolean(info.running));
    if (info.fleet) setFleet(info.fleet);
    return info.sessionPath;
  }, [invalidate]);

  const resetSession = useCallback(async (): Promise<string> => {
    const token = readPairingToken() ?? "";
    const info = await resetDirectorSession(token);
    if (!info.sessionPath) {
      throw new Error("Could not start a fresh Director chat.");
    }
    invalidate();
    setSessionPath(info.sessionPath);
    setWorking(false);
    if (info.fleet) setFleet(info.fleet);
    setPendingContext(null);
    onEnterDirector?.(info.sessionPath);
    return info.sessionPath;
  }, [onEnterDirector, invalidate]);

  const clearPendingContext = useCallback((sent?: QuotedDirectorContext) => {
    setPendingContext((current) => sent && current !== sent ? current : null);
  }, []);

  const open = useCallback(
    (source?: Source) => {
      closePanels();
      if (source) {
        const origin = destination.current?.origin ?? null;
        setPendingContext({ origin, source });
      }
      onEnterDirector?.(sessionPathRef.current);
    },
    [onEnterDirector],
  );

  const openChat = useCallback(
    (path: string) => {
      closePanels();
      onOpenChat?.(path);
    },
    [onOpenChat],
  );

  const send = useCallback(
    async (path: string, text: string) => {
      if (!onSend) throw new Error("This message cannot be sent from here.");
      await onSend(path, text);
    },
    [onSend],
  );

  // A draft that is scrolled out and back is drawn anew, and asks anew.
  const warmed = useRef({ path: "", at: -Infinity });
  const warm = useCallback(
    (path: string) => {
      const now = Date.now();
      if (warmed.current.path === path && now - warmed.current.at < 60_000) return;
      warmed.current = { path, at: now };
      onWarm?.(path);
    },
    [onWarm],
  );

  const port = useMemo<DirectorPort>(
    () => ({
      destination,
      sessionPath,
      active: directorActive,
      working,
      fleet,
      accent,
      setAccent,
      pendingContext,
      clearPendingContext,
      open,
      ensureSession,
      resetSession,
      refresh,
      openChat,
      send,
      warm,
    }),
    [
      sessionPath,
      directorActive,
      working,
      fleet,
      accent,
      setAccent,
      pendingContext,
      clearPendingContext,
      open,
      ensureSession,
      resetSession,
      refresh,
      openChat,
      send,
      warm,
    ],
  );

  return <Director.Provider value={port}>{children}</Director.Provider>;
}
