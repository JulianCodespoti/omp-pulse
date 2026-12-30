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
  ensureDirectorSession,
  fetchDirectorSession,
  isDirectorSessionPath,
  resetDirectorSession,
} from "./director-state";
import { takeHandover, type Brought } from "../../platform/handover";
import { onReturn } from "../../platform/shared";
import { getDraftNamespace, recoverDraft } from "../composer/use-draft";
import { showErrorToast, showToast } from "../Notices";
import { useKnownComputers } from "../nav/other-chats";
import { useMachineSwitch } from "../use-machine-switch";
import { askElsewhere, chatElsewhere, DIRECTOR_LINK, goToChat, readDirectorComputers, savedAddress, useDirectorComputers, type DirectorComputers } from "./computers";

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
  /** Pending quoted reply attached via "Discuss with Director" from another chat. */
  pendingContext: QuotedDirectorContext | null;
  /** Drop the quote; given the one a message was sent with, only while it is still that one. */
  clearPendingContext: (sent?: QuotedDirectorContext) => void;
  /** Open the persistent Director conversation (optionally carrying a quoted reply), wherever Director lives. */
  open: (source?: Source) => void;
  /** Ensure a Director session exists on the daemon (called before sending the first message). */
  ensureSession: (prewarm?: boolean) => Promise<string>;
  /** Start a fresh persistent Director conversation. */
  resetSession: () => Promise<string>;
  /** Ask the daemon again which conversation is Director's, and whether it is at work. */
  refresh: () => Promise<void>;
  /** Jump from Director (an action card, or how the chats stand) into any target chat. */
  openChat: (path: string) => void;
  /** Open another chat with this in its message box, after whatever is typed there already. */
  edit: (path: string, text: string) => void;
  /** Send a message to another chat, as its own composer would. */
  send: (path: string, text: string) => Promise<void>;
  /** Have another chat's agent started, for a message that may be about to go there. */
  warm: (path: string) => void;
  /** Back to the chat on another computer's page that Director was opened from. False when it was not. */
  goBack: () => boolean;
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
  /** They asked to call Director on another computer's page, and it is here. */
  onCall?: () => void;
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
  onCall,
  onSend,
  onWarm,
}: DirectorScopeProps) {
  const destination = useRef<Destination | null>(null);
  const [sessionPath, setSessionPath] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [pendingContext, setPendingContext] = useState<QuotedDirectorContext | null>(null);
  const sessionPathRef = useRef<string | null>(sessionPath);
  sessionPathRef.current = sessionPath;

  // Keep sessionPath synced if App opened a Director session directly (e.g. deep link or reload).
  useEffect(() => {
    if (activeSessionPath && isDirectorSessionPath(activeSessionPath) && activeSessionPath !== sessionPathRef.current) {
      setSessionPath(activeSessionPath);
    }
  }, [activeSessionPath]);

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
    setPendingContext(null);
    onEnterDirector?.(info.sessionPath);
    return info.sessionPath;
  }, [onEnterDirector, invalidate]);

  const clearPendingContext = useCallback((sent?: QuotedDirectorContext) => {
    setPendingContext((current) => sent && current !== sent ? current : null);
  }, []);

  const { data: computers } = useDirectorComputers(directorActive);
  const known = useKnownComputers();
  const changeMachine = useMachineSwitch();

  /** Goes to a chat on another computer's page, once nothing typed here can be lost. */
  const leaveFor = useCallback((computer: { url: string; name: string }, path: string, bring?: Brought, needed?: boolean) => {
    const address = savedAddress(computer.url);
    if (address && known.some(({ url, state }) => url === address && state === "offline")) {
      showToast(`${computer.name} is offline.`, "error");
      return;
    }
    changeMachine(() => goToChat(computer, path, bring, needed), (refusal) => showToast(refusal, "error"), closePanels, { url: computer.url, path, via: "director" });
  }, [changeMachine, known]);

  /** Where Director was opened from, if that was another computer's page. */
  const cameFrom = useRef<Brought["from"]>(undefined);
  const inChat = activeSessionPath !== null && !isDirectorSessionPath(activeSessionPath) ? activeSessionPath : null;
  // Another chat was opened here since.
  useEffect(() => {
    if (inChat) cameFrom.current = undefined;
  }, [inChat]);
  const goBack = useCallback(() => {
    const from = cameFrom.current;
    if (!from) return false;
    cameFrom.current = undefined;
    leaveFor(from, from.path);
    return true;
  }, [leaveFor]);

  const open = useCallback(
    (source?: Source) => {
      const origin = destination.current?.origin ?? null;
      const go = (known?: DirectorComputers) => {
        if (known?.home) {
          const from = inChat ? { url: window.location.origin, name: known.here, path: inChat } : undefined;
          const quote = source && { origin: origin && { path: origin.path, id: origin.id, title: origin.title }, source };
          leaveFor(known.home, DIRECTOR_LINK, { from, quote }, quote !== undefined);
          return;
        }
        // App closes Chats itself: it needs to know the drawer is open
        // to wait for its exit before replacing the conversation.
        if (source) setPendingContext({ origin, source });
        onEnterDirector?.(sessionPathRef.current);
      };
      if (computers) go(computers);
      // Without an answer it is the Director of this computer, whose page says what is wrong.
      else void readDirectorComputers().then(go, () => go());
    },
    [onEnterDirector, computers, inChat, leaveFor],
  );

  // What was taken along from another computer's page.
  useEffect(() => {
    const take = () => {
      const brought = takeHandover();
      if (!brought) return;
      cameFrom.current = brought.from;
      if (brought.quote) {
        const { origin, source } = brought.quote;
        setPendingContext({ origin: origin && { ...origin, visit: {} }, source });
      }
      if (brought.draft) {
        try {
          recoverDraft(brought.draft.path, brought.draft.text, getDraftNamespace());
        } catch (error) {
          showErrorToast(error);
        }
      }
      if (brought.call) onCall?.();
    };
    take();
    return onReturn(take);
  }, [onCall]);

  /** Opens a chat, on the page of the computer that it is on. */
  const visit = useCallback((path: string, draft?: string) => {
    const chat = chatElsewhere(path);
    if (!chat) {
      // Added after anything already typed there, never in its place.
      if (draft) recoverDraft(path, draft, getDraftNamespace());
      closePanels();
      onOpenChat?.(path);
      return;
    }
    const computer = computers?.computers.find((one) => one.id === chat.computer);
    if (computer) leaveFor(computer, chat.path, draft ? { draft: { path: chat.path, text: draft } } : undefined, true);
    else showToast("Director no longer looks after that computer.", "error");
  }, [onOpenChat, computers, leaveFor]);
  const openChat = useCallback((path: string) => visit(path), [visit]);

  /** What was sent to other computers without an answer: a second try is the same message, not another one. */
  const unanswered = useRef(new Map<string, string>());
  const send = useCallback(
    async (path: string, text: string) => {
      if (chatElsewhere(path)) {
        const message = `${path}\n${text}`;
        const commandId = unanswered.current.get(message) ?? crypto.randomUUID();
        unanswered.current.set(message, commandId);
        const refusal = await askElsewhere(path, "prompt", { commandId, text });
        unanswered.current.delete(message);
        if (refusal) throw new Error(refusal);
        return;
      }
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
      if (chatElsewhere(path)) void askElsewhere(path, "prewarm").catch(() => undefined);
      else onWarm?.(path);
    },
    [onWarm],
  );

  const port = useMemo<DirectorPort>(
    () => ({
      destination,
      sessionPath,
      active: directorActive,
      working,
      pendingContext,
      clearPendingContext,
      open,
      ensureSession,
      resetSession,
      refresh,
      openChat,
      edit: visit,
      send,
      warm,
      goBack,
    }),
    [
      sessionPath,
      directorActive,
      working,
      pendingContext,
      clearPendingContext,
      open,
      ensureSession,
      resetSession,
      refresh,
      openChat,
      visit,
      send,
      warm,
      goBack,
    ],
  );

  return <Director.Provider value={port}>{children}</Director.Provider>;
}
