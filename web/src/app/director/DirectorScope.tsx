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
  clearPendingContext: () => void;
  consumePendingContext: () => QuotedDirectorContext | null;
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
}: DirectorScopeProps) {
  const destination = useRef<Destination | null>(null);
  const [sessionPath, setSessionPath] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [fleet, setFleet] = useState<DirectorFleetSummary>(EMPTY_FLEET);
  const [accent, setAccentState] = useState<DotAccentId>(readDotAccent);
  const [pendingContext, setPendingContext] = useState<QuotedDirectorContext | null>(null);
  const pendingRef = useRef<QuotedDirectorContext | null>(null);
  pendingRef.current = pendingContext;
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

  const refresh = useCallback(async () => {
    const token = readPairingToken();
    if (!token) return;
    try {
      const info = await fetchDirectorSession(token);
      if (info.sessionPath) setSessionPath(info.sessionPath);
      setWorking(Boolean(info.running));
      if (info.fleet) setFleet(info.fleet);
    } catch {
      // Best-effort background refresh; keep last known state while offline.
    }
  }, []);

  // Refresh Director session + fleet summary only while the user is in
  // Director (or when open() is called), keeping cold boot and background
  // tabs free of unsolicited requests and timers.
  useEffect(() => {
    if (!directorActive) return;
    void refresh();
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 20_000);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.clearInterval(interval);
    };
  }, [directorActive, refresh]);

  useLayoutEffect(() => {
    const token = readPairingToken();
    const clear = () => {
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
  }, []);

  const ensureSession = useCallback(async (prewarm = false): Promise<string> => {
    const token = readPairingToken() ?? "";
    const info = await ensureDirectorSession(token, { prewarm });
    if (!info.sessionPath) {
      throw new Error("Director session could not be created.");
    }
    setSessionPath(info.sessionPath);
    setWorking(Boolean(info.running));
    if (info.fleet) setFleet(info.fleet);
    return info.sessionPath;
  }, []);

  const resetSession = useCallback(async (): Promise<string> => {
    const token = readPairingToken() ?? "";
    const info = await resetDirectorSession(token);
    if (!info.sessionPath) {
      throw new Error("Could not start a fresh Director conversation.");
    }
    setSessionPath(info.sessionPath);
    setWorking(false);
    if (info.fleet) setFleet(info.fleet);
    setPendingContext(null);
    onEnterDirector?.(info.sessionPath);
    return info.sessionPath;
  }, [onEnterDirector]);

  const clearPendingContext = useCallback(() => {
    setPendingContext(null);
  }, []);

  const consumePendingContext = useCallback((): QuotedDirectorContext | null => {
    const current = pendingRef.current;
    if (current) setPendingContext(null);
    return current;
  }, []);

  const open = useCallback(
    (source?: Source) => {
      closePanels();
      if (source) {
        const origin = destination.current?.origin ?? null;
        setPendingContext({ origin, source });
      }
      onEnterDirector?.(sessionPathRef.current);
      // Quietly check whether a Director session already exists on disk.
      void refresh();
    },
    [onEnterDirector, refresh],
  );

  const openChat = useCallback(
    (path: string) => {
      closePanels();
      onOpenChat?.(path);
    },
    [onOpenChat],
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
      consumePendingContext,
      open,
      ensureSession,
      resetSession,
      refresh,
      openChat,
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
      consumePendingContext,
      open,
      ensureSession,
      resetSession,
      refresh,
      openChat,
    ],
  );

  return <Director.Provider value={port}>{children}</Director.Provider>;
}
