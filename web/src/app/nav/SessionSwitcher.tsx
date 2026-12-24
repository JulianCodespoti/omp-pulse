import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { JSX, UIEvent } from "react";
import {
  ArrowLeftIcon,
  ChevronDownIcon,
  CloudOffIcon,
  FolderIcon,
  LayoutGridIcon,
  MessageSquarePlusIcon,
  MessageSquareTextIcon,
  SearchIcon,
  SettingsIcon,
  SquarePenIcon,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";

import type { OmpSessionSummary } from "../../domain/protocol";
import { projectName, recentProjects } from "../../domain/recent-projects";
import { readPairingToken } from "../../platform/browser-storage";
import { getOmpLocal, isPhoneMode, openChatOnComputer, readLocalState } from "../../platform/local-mode";
import { track } from "../../platform/telemetry";
import { probeLink } from "../../runtime/link-state";
import type { OmpSessionController } from "../../runtime/omp-session-controller";
import { DaemonApi, type MessageSearch, type SearchHit } from "../../runtime/rpc-client";
import { useBackLayer } from "../back-layer";
import { useLinkState, useOnLinkRecovered } from "../link-hooks";
import { showToast } from "../Notices";
import {
  activeTime,
  computerName,
  duplicateTitles,
  getLocalStateVersion,
  getPinnedSet,
  isUnsentChat,
  matchesQuery,
  sessionTitle,
  subscribeLocalState,
} from "../session-format";
import { resolveAnswerSession } from "../sessions/answer-session";
import { appendPage, firstPageOnly, refreshPages, type DrawerPages } from "../sessions/drawer-pages";
import { useDeletedPaths } from "../sessions/pending-delete";
import { sessionSearchPresentation } from "../sessions/search-presentation";
import { TranscriptSearch } from "../sessions/transcript-search";
import { withWaitingChats } from "../sessions/waiting-chats";
import { EmptyState } from "../ui/EmptyState";
import { errorRecoveryAction } from "../ui/error-recovery";
import { LazyMount } from "../ui/LazyMount";
import { LinkBanner } from "../ui/LinkBanner";
import { NoticeRoom } from "../ui/NoticeRoom";
import { Notice } from "../ui/Notice";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { retryableLazy as lazy } from "../ui/retryable-lazy";
import { SearchField } from "../ui/SearchField";
import { DrawerComputerRow } from "./DrawerComputerRow";
import { useDirector } from "../director/DirectorScope";
import { DotOrb } from "../director/DotOrb";
import { fleetSubtitle, getDotAccent } from "../director/director-state";
import { DrawerRowActions, type RowActionsTarget } from "./DrawerRowActions";
import { DrawerSessionRow, markMatches } from "./DrawerSessionRow";
import { useListedAlone } from "./list-scope";
import { chatsBeside, missingNote, statusOn, useKeptSeen, useOtherChats, useOtherComputers, type OtherComputer } from "./other-chats";
import { warmTail } from "../../runtime/offline-cache";
import { getSnapshot as readOutbox, subscribe as subscribeOutbox } from "../../runtime/offline-queue";
import { closePanels, openNewSession, openProjects, openSettings, openSwitcherProject, useSwitcherProject } from "./panels";
import { useMachineSwitch } from "../use-machine-switch";
import { usePerformance } from "../../platform/performance";
import { PluginSlot } from "../plugins/PluginSlot";

// Code-split: AnswerSheet loads only when a session with a pending question is tapped.
const LazyAnswerSheet = lazy(async () => {
  const module = await import("../sessions/AnswerSheet");
  return { default: module.AnswerSheet };
});

const RECENT_LIMIT = 12;
const NO_SESSIONS: OmpSessionSummary[] = [];
const NO_AWAITING: ReadonlySet<string> = new Set();
const NO_COMPUTERS: readonly OtherComputer[] = [];
/** The other computer's page is there sooner than this, unless it has yet to load. */
const OPENING_NOTE_MS = 300;
// Matches normalizeSessionListingScope({}) in session-listing.ts; empty
// string is the IndexedDB cache hydration scope (omp-store.ts setSessions).
const DEFAULT_UNSCOPED_SCOPE = '["",[],true,null]';
const NOOP_SUBSCRIBE = () => () => {};

const hostOf = (url: string): string => new URL(url).hostname;

/** The host of the computer this phone has known longest. */
function homeComputer(): string | null {
  const bridge = getOmpLocal();
  const oldest = (bridge && readLocalState(bridge)?.computers)?.at(-1);
  try {
    return oldest ? hostOf(oldest) : null;
  } catch {
    return null;
  }
}

/** Two computers can have a chat at the same path. */
const rowKey = (session: OmpSessionSummary, computer: OtherComputer | undefined): string =>
  computer ? `${computer.url} ${session.path}` : session.path;

interface MessageHitRow {
  path: string;
  title: string;
  line: string;
  entryId?: string;
}

const computerRow =
  "pressable mx-3.5 flex min-h-[52px] w-[calc(100%-1.75rem)] items-center gap-4 rounded-[14px] px-3.5 py-2 text-left outline-none transition-colors duration-[var(--dur-fast)] active:bg-foreground/[0.07] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring";

const featureNavRow =
  "pressable mx-3.5 flex min-h-[52px] w-[calc(100%-1.75rem)] items-center gap-4 rounded-[14px] px-3.5 py-2 text-left text-[1.25rem] font-medium tracking-[-0.015em] text-foreground outline-none transition-colors duration-[var(--dur-fast)] active:bg-foreground/[0.07] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring";

/**
 * The app's left drawer, ported directly from ChatGPT 1.2026.328's NovaSidebar
 * (j7m1.java + b4q + ne6 + qj3 + s1s + t571 + uu60):
 * clean open top canvas with scroll-reactive top/bottom elevatedContentGradient,
 * spacious borderless rows floating on full-screen frosted glass (with deep-purple
 * glow behind working sessions), and bottom-anchored SidebarActions ([New] + Search + Settings).
 */
export const SessionSwitcher = memo(function SessionSwitcher({
  controller,
  active,
  currentPath,
  onSwitch,
  onSearchOpenChange,
}: {
  controller: OmpSessionController;
  active: boolean;
  currentPath: string | null;
  onSwitch: (path: string, entryId?: string) => void;
  onSearchOpenChange?: (open: boolean) => void;
}): JSX.Element {
  const director = useDirector();
  const { pollScale, lean } = usePerformance().profile;
  const project = useSwitcherProject();
  const [visible, setVisible] = useState(() => document.visibilityState !== "hidden");
  const [attempt, setAttempt] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const topFadeRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    onSearchOpenChange?.(searchOpen);
  }, [searchOpen, onSearchOpenChange]);

  const handleListScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    // ChatGPT uu60.java: top elevatedContentGradient fades in over the first 22dp of scroll
    // (fP = clamp(scrollTop * 2 / 44, 0, 1)), staying completely transparent at scrollTop === 0.
    const el = topFadeRef.current;
    if (!el) return;
    const alpha = Math.min(1, Math.max(0, (event.currentTarget.scrollTop * 2) / 44));
    el.style.opacity = String(alpha);
  }, []);

  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedQuery(query), 260);
    return () => window.clearTimeout(t);
  }, [query]);

  const clearSearch = useCallback(() => {
    setQuery("");
    setDebouncedQuery("");
    setSearchOpen(false);
  }, []);

  // Back inside the drawer exits search or clears a project filter before closing the drawer itself.
  useBackLayer(active && (searchOpen || project !== null), {
    onBack: () => {
      if (searchOpen) clearSearch();
      else openSwitcherProject(null);
    },
  });

  const activeQuery = searchOpen ? debouncedQuery.trim() : "";
  const request = useMemo(
    () => ({ controller, currentPath, active, visible, attempt, query: activeQuery, project }),
    [controller, currentPath, active, visible, attempt, activeQuery, project],
  );
  const latestRequest = useRef(request);
  latestRequest.current = request;

  const [result, setResult] = useState<{
    request: typeof request;
    sessions: OmpSessionSummary[];
    nextCursor: string | null;
    error: string | null;
  } | null>(null);
  const [good, setGood] = useState<DrawerPages | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failedCursor, setFailedCursor] = useState<string | null>(null);
  const [moreSentinel, setMoreSentinel] = useState<HTMLElement | null>(null);

  const scopeKey = `${activeQuery}\u0000${project ?? ""}`;
  const publish = useCallback(
    (from: typeof request, sessions: OmpSessionSummary[], nextCursor: string | null) => {
      const key = `${from.query}\u0000${from.project ?? ""}`;
      setGood((previous) => refreshPages(previous, key, { sessions, nextCursor }, from.currentPath));
      setResult({ request: from, sessions, nextCursor, error: null });
    },
    [],
  );

  useEffect(() => {
    const onVisibility = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  // Pre-warm IndexedDB tails into hot memory for the top 5 visible sessions
  // as soon as the drawer opens, so switching between recent chats paints in 1 frame.
  const switcherSessions = result?.sessions;
  useEffect(() => {
    if (lean || !active || !visible || !switcherSessions?.length) return;
    let warmed = 0;
    for (const session of switcherSessions) {
      if (session.path === currentPath) continue;
      warmTail(session.path);
      if (++warmed >= 5) break;
    }
  }, [active, visible, switcherSessions, currentPath, lean]);

  // The rows on screen follow each message for as long as they are.
  useEffect(() => active && visible ? controller.browseSessions?.() : undefined, [active, visible, controller]);

  useEffect(() => {
    if (!active || !visible) return;
    const abort = new AbortController();
    const isCurrent = () =>
      !abort.signal.aborted && latestRequest.current === request && document.visibilityState !== "hidden";
    const run =
      typeof controller.querySwitcherSessionsPage === "function"
        ? controller.querySwitcherSessionsPage({
            query: request.query,
            project: request.project,
            cursor: null,
            currentPath,
            signal: abort.signal,
            isCurrent,
          })
        : controller
            .querySwitcherSessions({
              query: request.query,
              project: request.project,
              currentPath,
              signal: abort.signal,
              isCurrent,
            })
            .then((sessions) => ({ sessions, nextCursor: null }));
    void run.then(
      (page) => {
        if (isCurrent()) publish(request, page.sessions, page.nextCursor ?? null);
      },
      (error: unknown) => {
        if (isCurrent()) {
          setResult({
            request,
            sessions: [],
            nextCursor: null,
            error: humanizeDaemonError(error),
          });
        }
      },
    );
    return () => abort.abort();
  }, [request, controller, currentPath, active, visible, publish]);

  // Re-read while open so chats started on the computer appear automatically.
  // The socket refreshes the main list, not the drawer's separate twelve-row
  // page. Coalesce its revisions on the five-second tick. Only skip a read
  // if the main page is unchanged: a 304 touches the time but keeps the array.
  // Never install the main page here: its scope and pins may be different.
  useEffect(() => {
    if (!active || !visible || activeQuery) return;
    let abort: AbortController | null = null;
    const listing = () => controller.getStore?.().getState().sessions;
    let lastListing = listing();
    let ticks = 0;
    const timer = window.setInterval(() => {
      ticks += 1;
      const currentListing = listing();
      if (
        currentListing === lastListing &&
        typeof controller.isSessionsSocketOpen === "function" &&
        controller.isSessionsSocketOpen() &&
        ticks % 6 !== 0
      ) {
        return;
      }
      if (abort) return;
      const pending = new AbortController();
      abort = pending;
      const isCurrent = () =>
        !pending.signal.aborted && latestRequest.current === request && document.visibilityState !== "hidden";
      const run =
        typeof controller.querySwitcherSessionsPage === "function"
          ? controller.querySwitcherSessionsPage({
              query: "",
              project: request.project,
              cursor: null,
              currentPath,
              signal: pending.signal,
              isCurrent,
            })
          : controller.querySwitcherSessions({ query: "", project: request.project, currentPath, signal: pending.signal, isCurrent }).then((sessions) => ({ sessions, nextCursor: null }));
      void run
        .then(
          (page) => {
            if (!isCurrent()) return;
            lastListing = currentListing;
            publish(request, page.sessions, page.nextCursor ?? null);
          },
          () => undefined,
        )
        .finally(() => {
          if (abort === pending) abort = null;
        });
    }, 5_000 * pollScale);
    return () => {
      window.clearInterval(timer);
      abort?.abort();
    };
  }, [request, activeQuery, controller, currentPath, active, visible, publish, pollScale]);

  // Socket revisions invalidate dialog status. Some desktop dialogs have no
  // listing row: still reconcile periodically, or every tick on a stale link.
  const [awaiting, setAwaiting] = useState<ReadonlySet<string>>(NO_AWAITING);
  useEffect(() => {
    if (!active || !visible || typeof DaemonApi.prototype.awaiting !== "function") return;
    const token = readPairingToken();
    if (!token) return;
    const api = new DaemonApi(token);
    let disposed = false;
    let pending = false;
    let ticks = 0;
    const listing = () => controller.getStore?.().getState().sessions;
    let last = listing();
    const refresh = async () => {
      if (pending || disposed || document.hidden || token !== readPairingToken()) return;
      const revision = listing();
      pending = true;
      try {
        const paths = await api.awaiting();
        if (disposed || token !== readPairingToken()) return;
        last = revision;
        ticks = 0;
        setAwaiting((prev) => {
          const next = new Set(paths);
          return next.size === prev.size && [...next].every((p) => prev.has(p)) ? prev : next;
        });
      } catch {
        ticks = 6; // retry even if the listing hasn't changed
      } finally {
        pending = false;
      }
    };
    void refresh();
    const timer = window.setInterval(() => {
      if (++ticks >= 6 || last !== listing() || !controller.isSessionsSocketOpen?.()) void refresh();
    }, 5_000 * pollScale);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [active, visible, controller, pollScale]);

  // Message search across transcripts when searching inside the drawer.
  const [transcriptRequest] = useState(() => new TranscriptSearch<MessageSearch>());
  const [transcript, setTranscript] = useState<({ q: string; project: string | null } & MessageSearch) | null>(null);
  const [searchingTranscripts, setSearchingTranscripts] = useState(false);
  const [messageSearchFailed, setMessageSearchFailed] = useState(false);
  const [messageSearchError, setMessageSearchError] = useState<unknown>(null);
  const [messageNonce, setMessageNonce] = useState(0);

  useLayoutEffect(() => () => transcriptRequest.reset(), [transcriptRequest]);
  useEffect(() => {
    if (!active || !searchOpen || activeQuery.length < 2 || typeof DaemonApi.prototype.searchMessages !== "function") {
      transcriptRequest.reset();
      setSearchingTranscripts(false);
      setMessageSearchFailed(false);
      setTranscript(null);
      return;
    }
    setSearchingTranscripts(true);
    setMessageSearchFailed(false);
    void transcriptRequest
      .run(activeQuery, async () => {
        const token = readPairingToken();
        if (!token) throw new Error("Not paired");
        return new DaemonApi(token).searchMessages(activeQuery, 40, project);
      })
      .then((res) => {
        if (!res) return;
        if (res.ok) setTranscript({ q: res.query, project, ...res.value });
        else {
          setMessageSearchError(res.error);
          setMessageSearchFailed(true);
        }
        setSearchingTranscripts(false);
      });
  }, [active, searchOpen, activeQuery, project, messageNonce, transcriptRequest]);

  const loadMore = useCallback(() => {
    if (!good || good.scopeKey !== scopeKey || !good.nextCursor || loadingMore || typeof controller.querySwitcherSessionsPage !== "function") return;
    const cursor = good.nextCursor;
    const req = latestRequest.current;
    const abort = new AbortController();
    const isCurrent = () =>
      !abort.signal.aborted && latestRequest.current === req && document.visibilityState !== "hidden";
    setLoadingMore(true);
    void controller
      .querySwitcherSessionsPage({
        query: req.query,
        project: req.project,
        cursor,
        currentPath,
        signal: abort.signal,
        isCurrent,
      })
      .then(
        (page) => {
          if (!isCurrent()) return;
          setFailedCursor(null);
          setGood((prev) => appendPage(prev, scopeKey, cursor, { sessions: page.sessions, nextCursor: page.nextCursor ?? null }));
        },
        () => {
          if (isCurrent()) setFailedCursor(cursor);
        },
      )
      .finally(() => setLoadingMore(false));
  }, [good, scopeKey, loadingMore, controller, currentPath]);

  // After the closing slide, so the rows on their way out do not jump.
  useEffect(() => {
    if (active) return;
    const timer = window.setTimeout(() => setGood(firstPageOnly), 1_000);
    return () => window.clearTimeout(timer);
  }, [active]);

  const scopedGood = good?.scopeKey === scopeKey ? good : null;
  const nextCursor = scopedGood?.nextCursor ?? null;

  useEffect(() => {
    if (
      !active ||
      !moreSentinel ||
      !nextCursor ||
      loadingMore ||
      failedCursor === nextCursor ||
      typeof IntersectionObserver === "undefined"
    ) {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) loadMore();
      },
      { rootMargin: "400px 0px" },
    );
    observer.observe(moreSentinel);
    return () => observer.disconnect();
  }, [active, moreSentinel, nextCursor, loadingMore, failedCursor, loadMore]);

  const store = typeof controller.getStore === "function" ? controller.getStore() : null;
  const cachedUnscopedSessions = useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    () => {
      if (!store) return NO_SESSIONS;
      const state = store.getState();
      return state.sessionsScope === "" || state.sessionsScope === DEFAULT_UNSCOPED_SCOPE
        ? state.sessions
        : NO_SESSIONS;
    },
    () => NO_SESSIONS,
  );
  const unscopedFallback =
    scopedGood === null && activeQuery === "" && project === null && cachedUnscopedSessions.length > 0
      ? cachedUnscopedSessions
      : null;

  const currentResult = result?.request === request ? result : null;
  const loaded = scopedGood !== null || unscopedFallback !== null;
  const error = currentResult?.error ?? null;
  const deleted = useDeletedPaths();
  const listed = scopedGood?.sessions ?? unscopedFallback ?? NO_SESSIONS;
  const outbox = useSyncExternalStore(subscribeOutbox, readOutbox);
  const sessions = useMemo(() => {
    const all = project === null ? withWaitingChats(listed, outbox) : listed;
    return deleted.size ? all.filter((session) => !deleted.has(session.path)) : all;
  }, [listed, outbox, project, deleted]);
  const pinnedVersion = useSyncExternalStore(subscribeLocalState, getLocalStateVersion, getLocalStateVersion);
  const pinnedSet = useMemo(() => getPinnedSet(), [pinnedVersion]);

  // The chats of the other computers this phone is paired with stand among these. They are read
  // also while the list holds this one's alone: the app keeps the page of a computer that answers.
  const paired = useOtherComputers(active, visible);
  const others = useListedAlone() ? NO_COMPUTERS : paired;
  const elsewhere = useOtherChats(others);
  useKeptSeen(cachedUnscopedSessions);

  const trimmedQuery = searchOpen ? query.trim() : "";
  const searching = trimmedQuery !== "";
  const hasMoreLoaded = listed.length > RECENT_LIMIT;

  const shown = useMemo(() => {
    // A path is a chat of this computer: another one can have a chat at the same path.
    const isKept = (session: OmpSessionSummary) => {
      const computer = elsewhere.get(session);
      return computer ? computer.pinned.has(session.path) : session.path === currentPath || pinnedSet.has(session.path);
    };
    const statusOf = (session: OmpSessionSummary) => statusOn(session, elsewhere.get(session), awaiting);
    const beside = project === null ? chatsBeside(sessions, !searching && nextCursor !== null, elsewhere) : [];
    const base = [...sessions, ...beside]
      .sort((a, b) => activeTime(b) - activeTime(a))
      .filter(
        (session) =>
          (!searching || matchesQuery(session, trimmedQuery)) &&
          (!isUnsentChat(session) || isKept(session) || statusOf(session) !== "idle"),
      );
    if (searching || project !== null || hasMoreLoaded || beside.length > 0) return base;
    return base.filter(
      (session, index) =>
        index < RECENT_LIMIT ||
        isKept(session) ||
        statusOf(session) === "needs-you" ||
        statusOf(session) === "working",
    );
  }, [sessions, elsewhere, searching, trimmedQuery, currentPath, pinnedSet, awaiting, project, hasMoreLoaded, nextCursor]);

  const dupTitles = useMemo(() => duplicateTitles(sessions), [sessions]);

  const sections = useMemo(() => {
    if (searching) {
      return shown.length > 0 ? [{ label: "Chats", sessions: shown }] : [];
    }
    const needs: OmpSessionSummary[] = [];
    const working: OmpSessionSummary[] = [];
    const pinned: OmpSessionSummary[] = [];
    const recent: OmpSessionSummary[] = [];
    for (const session of shown) {
      const computer = elsewhere.get(session);
      const status = statusOn(session, computer, awaiting);
      if (status === "needs-you") needs.push(session);
      else if (status === "working") working.push(session);
      else if ((computer?.pinned ?? pinnedSet).has(session.path)) pinned.push(session);
      else recent.push(session);
    }
    return [
      { label: "Needs you", sessions: needs },
      { label: "Working", sessions: working },
      { label: "Pinned", sessions: pinned },
      { label: project ? projectName(project) : "Recent", sessions: recent },
    ].filter((section) => section.sessions.length > 0);
  }, [searching, shown, elsewhere, awaiting, pinnedSet, project]);

  const messageRows = useMemo((): MessageHitRow[] => {
    if (!searching || !transcript || transcript.q !== activeQuery || transcript.project !== project) return [];
    const byPath = new Map(sessions.map((s) => [s.path, s] as const));
    const grouped = new Map<string, { hit: SearchHit; count: number }>();
    for (const hit of transcript.hits) {
      if (deleted.has(hit.path)) continue;
      const entry = grouped.get(hit.path);
      if (entry) entry.count += 1;
      else grouped.set(hit.path, { hit, count: 1 });
    }
    return [...grouped.values()].map(({ hit, count }) => {
      const known = byPath.get(hit.path);
      return {
        path: hit.path,
        title: hit.title || (known ? sessionTitle(known) : "Untitled session"),
        line: count > 1 ? `${count} matches · ${hit.line}` : hit.line,
        entryId: hit.entryId,
      };
    });
  }, [searching, transcript, activeQuery, project, sessions, deleted]);

  const messagesPending =
    searchingTranscripts ||
    (activeQuery.length >= 2 &&
      (transcript?.q !== activeQuery || transcript?.project !== project) &&
      !messageSearchFailed);
  const searchState = sessionSearchPresentation({
    query: searchOpen ? query : "",
    debouncedQuery: activeQuery,
    titleCount: shown.length,
    messageCount: messageRows.length,
    listingPending: !loaded && !error,
    moreAvailable: Boolean(nextCursor) || loadingMore,
    messagesPending,
    failed: Boolean(error) || messageSearchFailed,
  });

  const projects = useMemo(
    () => (!searching && project === null ? recentProjects(sessions, 2) : []),
    [searching, project, sessions],
  );
  const [pinnedOpen, setPinnedOpen] = useState(false);
  const [root, setRoot] = useState<HTMLElement | null>(null);
  const [actionTarget, setActionTarget] = useState<RowActionsTarget | null>(null);
  const [answerSession, setAnswerSession] = useState<OmpSessionSummary | null>(null);
  const openActions = useCallback(
    (session: OmpSessionSummary, row: HTMLElement) => setActionTarget({ session, row }),
    [],
  );
  const closeActions = useCallback(() => setActionTarget(null), []);
  // Keep row open-handler stable across renders so memo(DrawerSessionRow) skips
  // unchanged rows during search typing and live 5s roster polls.
  const openContextRef = useRef({ sessions, awaiting, onSwitch });
  openContextRef.current = { sessions, awaiting, onSwitch };
  // "url path" of the other computer's chat that the app is on its way to.
  const [opening, setOpening] = useState<string | null>(null);
  const openingNote = useRef(0);
  const changeMachine = useMachineSwitch();
  // Where chats of several computers are listed, those of the one the phone has known longest go
  // without a name. It is the same one on every page.
  const { home, here } = useMemo(() => ({ home: homeComputer(), here: computerName(window.location.hostname, isPhoneMode()) }), [others]);
  const nameOf = (computer: OtherComputer | undefined): string | undefined => {
    if (elsewhere.size === 0 || project !== null) return undefined;
    const host = computer ? hostOf(computer.url) : window.location.hostname;
    return host === home ? undefined : computer?.name ?? here;
  };
  const handleOpenRow = useCallback((session: OmpSessionSummary, computer?: OtherComputer) => {
    const { sessions: list, awaiting: wait, onSwitch: open } = openContextRef.current;
    if (computer) {
      const bridge = getOmpLocal();
      if (!bridge) return;
      track("open.elsewhere");
      openingNote.current = window.setTimeout(() => setOpening(rowKey(session, computer)), OPENING_NOTE_MS);
      const over = () => {
        window.clearTimeout(openingNote.current);
        setOpening(null);
      };
      changeMachine(() => openChatOnComputer(bridge, computer.url, session.path), (refusal) => {
        over();
        showToast(refusal, "error");
      }, () => {
        // This page stays behind the other one, and is a chat again when somebody comes back.
        over();
        closePanels();
      });
      return;
    }
    const hit = list.find((s) => s.path === session.path);
    if (hit && statusOn(hit, undefined, wait) === "needs-you" && hit.pendingAsk) {
      setAnswerSession(hit);
      return;
    }
    open(session.path);
  }, [changeMachine]);
  useEffect(() => {
    if (!active) {
      setActionTarget(null);
      setAnswerSession(null);
    }
  }, [active]);

  const refresh = useCallback(() => {
    setAttempt((value) => value + 1);
    void controller.loadSessions().catch(() => undefined);
  }, [controller]);
  const link = useLinkState();
  useOnLinkRecovered(refresh);
  const retry = useCallback(() => {
    void probeLink(true);
    refresh();
  }, [refresh]);

  const [waitedLong, setWaitedLong] = useState(false);
  useEffect(() => {
    setWaitedLong(false);
    if (!active || loaded) return;
    const timer = window.setTimeout(() => setWaitedLong(true), 8_000);
    return () => window.clearTimeout(timer);
  }, [active, loaded, attempt]);

  return (
    <div ref={setRoot} className="relative flex min-h-0 flex-1 flex-col">
      {/* ChatGPT NovaSidebar elevatedContentGradient (uu60.java):
          top 56dp + status bar fades 90% -> 75% -> 0% ONLY once you scroll away from top. */}
      <div
        ref={topFadeRef}
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 z-10 h-[calc(3.5rem+env(safe-area-inset-top))] opacity-0"
        style={{
          background:
            "linear-gradient(to bottom, color-mix(in oklch, var(--background) 90%, transparent) 0%, color-mix(in oklch, var(--background) 75%, transparent) 40%, transparent 100%)",
        }}
      />

      {/* Only render a floating top header when actively searching or scoped to a project;
          default NovaSidebar browsing starts cleanly with open frosted glass at the top. */}
      {searchOpen || project !== null ? (
        <header className="pointer-events-none absolute inset-x-0 top-0 z-raised flex shrink-0 items-center gap-2.5 px-5 pb-2 pt-[calc(env(safe-area-inset-top)+0.75rem)]">
          {searchOpen ? (
            <>
              <Button
                aria-label="Close search"
                aria-expanded={true}
                data-testid="switcher-search-toggle"
                variant="ghost"
                size="icon"
                className="pointer-events-auto size-11 shrink-0 rounded-full nova-action-circle text-foreground transition-transform duration-[var(--dur-fast)] active:scale-[0.94] motion-reduce:transition-none"
                onClick={clearSearch}
              >
                <ArrowLeftIcon className="size-5" aria-hidden />
              </Button>
              <div className="pointer-events-auto min-w-0 flex-1" data-testid="session-search-toolbar">
                <SearchField
                  autoFocus
                  ariaLabel="Search chats and messages"
                  testId="session-search"
                  clearTestId="clear-search"
                  value={query}
                  onChange={setQuery}
                  onClear={() => setDebouncedQuery("")}
                  placeholder={project ? `Search in ${projectName(project)}` : "Search"}
                />
              </div>
            </>
          ) : (
            <>
              <Button
                aria-label="All chats"
                data-testid="switcher-clear-project"
                variant="ghost"
                size="icon"
                className="pointer-events-auto size-11 shrink-0 rounded-full nova-action-circle text-foreground transition-transform duration-[var(--dur-fast)] active:scale-[0.94] motion-reduce:transition-none"
                onClick={() => openSwitcherProject(null)}
              >
                <ArrowLeftIcon className="size-5" aria-hidden />
              </Button>
              <h2 className="min-w-0 flex-1 truncate px-1 text-title font-semibold text-foreground">
                {projectName(project!)}
              </h2>
            </>
          )}
        </header>
      ) : null}

      <div
        onScroll={handleListScroll}
        className={cn(
          "min-h-0 flex-1 overflow-y-auto overscroll-contain pb-[calc(6.5rem+env(safe-area-inset-bottom))]",
          searchOpen || project !== null
            ? "pt-[calc(env(safe-area-inset-top)+4.5rem)]"
            : "pt-[calc(env(safe-area-inset-top)+2.75rem)]",
        )}
      >
        <NoticeRoom below={`calc(env(safe-area-inset-top) + ${searchOpen || project !== null ? 4.5 : 2.75}rem)`} />
        {!searchOpen && project === null ? (
          <nav aria-label="Shortcuts" className="flex flex-col">
            <DrawerComputerRow className={computerRow} note={missingNote(others)} />
            {director && (
              <button
                type="button"
                data-testid="switcher-director"
                aria-current={director.active ? "page" : undefined}
                className={cn(
                  "pressable mx-3.5 my-0.5 flex min-h-[56px] w-[calc(100%-1.75rem)] items-center gap-3.5 rounded-[16px] px-3.5 py-2 text-left outline-none transition-colors duration-[var(--dur-fast)] active:bg-foreground/[0.07] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                  director.active && "bg-foreground/[0.08] ring-1 ring-inset ring-border-subtle",
                )}
                onClick={() => director.open()}
              >
                <DotOrb size="md" accent={director.accent} working={director.working} />
                <span className="flex min-w-0 flex-1 flex-col leading-tight">
                  <span className="truncate text-[1.125rem] font-semibold tracking-[-0.015em] text-foreground">
                    Director
                  </span>
                  <span className="mt-0.5 flex items-center gap-1.5 truncate text-[0.78rem] text-muted-foreground">
                    <span
                      aria-hidden
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        director.working && "animate-pulse",
                      )}
                      style={{
                        backgroundColor:
                          director.fleet.awaiting > 0 && !director.working
                            ? "var(--warning)"
                            : getDotAccent(director.accent).accent,
                      }}
                    />
                    <span className="truncate">
                      {fleetSubtitle(director.fleet, director.working)}
                    </span>
                  </span>
                </span>
              </button>
            )}
            {projects.length > 0 ? (
              <section aria-label="Projects" className="flex flex-col">
                {projects.map((item) => (
                  <button
                    key={item.cwd}
                    type="button"
                    data-testid="switcher-project"
                    data-cwd={item.cwd}
                    className={featureNavRow}
                    onClick={() => openSwitcherProject(item.cwd)}
                  >
                    <FolderIcon aria-hidden className="size-[22px] shrink-0 text-foreground" strokeWidth={1.85} />
                    <span className="min-w-0 truncate">{item.label}</span>
                  </button>
                ))}
                <button
                  type="button"
                  data-testid="switcher-projects"
                  aria-label="All projects"
                  className={featureNavRow}
                  onClick={openProjects}
                >
                  <LayoutGridIcon aria-hidden className="size-[22px] shrink-0 text-foreground" strokeWidth={1.85} />
                  <span className="min-w-0 truncate">Projects</span>
                </button>
              </section>
            ) : null}
          </nav>
        ) : null}

        {!searchOpen && project === null ? (
          <PluginSlot slot="drawer" active={active} className="mb-1 px-7" />
        ) : null}

        <LinkBanner onRetry={refresh} className="mx-6 my-2" />
        {error && shown.length > 0 && link.kind === "live" ? (
          <Notice tone="warning" className="mx-6 my-2" action={{ label: "Retry", onClick: retry }}>
            Couldn’t refresh chats.
          </Notice>
        ) : null}

        {!loaded && shown.length === 0 && !error ? (
          link.kind !== "live" || waitedLong ? (
            <EmptyState
              icon={<CloudOffIcon />}
              title={link.kind !== "live" ? "Chats unavailable" : "Taking longer than usual"}
              description={
                link.kind !== "live" ? "They load once your computer answers." : "Your computer is slow to respond."
              }
              action={{ label: "Retry", onClick: retry }}
              testId="switcher-slow"
            />
          ) : (
            <div aria-busy="true" aria-label="Loading sessions" className="flex flex-col gap-1 px-3">
              {Array.from({ length: 5 }, (_, i) => (
                <div key={i} className="h-12 rounded-lg bg-surface-2/60" />
              ))}
            </div>
          )
        ) : error && shown.length === 0 ? (
          <EmptyState
            icon={<CloudOffIcon />}
            title={searching ? "Couldn’t search chats" : "Couldn’t load chats"}
            description={error}
            action={{ label: "Retry", onClick: retry }}
            testId={searching ? "search-error" : "switcher-error"}
          />
        ) : searchState.empty ? (
          <EmptyState
            icon={<SearchIcon />}
            title="No sessions match"
            description={<>Nothing found for &ldquo;{trimmedQuery}&rdquo;.</>}
            action={{
              label: "Clear search",
              onClick: () => {
                setQuery("");
                setDebouncedQuery("");
              },
            }}
            testId="empty-no-search"
          />
        ) : shown.length === 0 && !searching ? (
          <EmptyState
            icon={<MessageSquarePlusIcon />}
            title={project ? `No chats in ${projectName(project)} yet` : "No chats yet"}
            description="Start one here, or on your computer."
            testId="switcher-empty"
          />
        ) : (
          <div data-testid="switcher-sessions" role="group" aria-label="Sessions">
            {searchState.titlesPending ? (
              <p className="flex min-h-11 items-center gap-2 px-4 text-meta text-muted-foreground" data-testid="search-loading" role="status">
                <Spinner size={14} label={null} />
                Searching…
              </p>
            ) : null}
            {sections.map((section) => {
              const heading = "m-0 mt-7 mb-1 flex min-h-8 items-center px-7 text-[0.9375rem] font-semibold tracking-[-0.01em] text-foreground";
              const displayLabel =
                section.label === "Needs you" || section.label === "Working"
                  ? `${section.label} · ${section.sessions.length}`
                  : section.label === "Recent"
                    ? "Chats"
                    : section.label;
              const collapsible = section.label === "Pinned" && section.sessions.length > 10;
              const open = !collapsible || pinnedOpen;
              return (
                <section key={section.label} aria-label={section.label} data-section={section.label}>
                  {collapsible ? (
                    <button
                      type="button"
                      data-testid="switcher-pinned-toggle"
                      aria-expanded={pinnedOpen}
                      className={cn(
                        heading,
                        "w-full justify-between gap-2 pr-7 text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                      )}
                      onClick={() => setPinnedOpen((value) => !value)}
                    >
                      Pinned ({section.sessions.length})
                      <ChevronDownIcon
                        aria-hidden
                        className={cn(
                          "size-4 shrink-0 transition-transform duration-[var(--dur-fast)] motion-reduce:transition-none",
                          pinnedOpen && "rotate-180",
                        )}
                      />
                    </button>
                  ) : (
                    <h3 className={heading}>{displayLabel}</h3>
                  )}
                  {open
                    ? section.sessions.map((session) => {
                        const computer = elsewhere.get(session);
                        const key = rowKey(session, computer);
                        return (
                          <DrawerSessionRow
                            key={key}
                            session={session}
                            awaiting={awaiting}
                            selected={!computer && session.path === currentPath}
                            pinned={section.label !== "Pinned" && (computer?.pinned ?? pinnedSet).has(session.path)}
                            ambiguousTitle={!computer && dupTitles.has(sessionTitle(session))}
                            highlight={searching ? trimmedQuery : undefined}
                            raised={!computer && actionTarget?.session.path === session.path}
                            elsewhere={computer}
                            computer={nameOf(computer)}
                            opening={computer !== undefined && opening === key}
                            onOpen={handleOpenRow}
                            onActions={openActions}
                          />
                        );
                      })
                    : null}
                </section>
              );
            })}

            {searchState.showMessages ? (
              <section aria-label="Messages" data-testid="message-results">
                <h3 className="m-0 mt-3 flex min-h-10 items-center px-4 text-meta font-medium text-muted-foreground">
                  Messages
                </h3>
                {messageSearchFailed ? (
                  <div className="px-4 py-2">
                    <Notice
                      tone="danger"
                      action={
                        errorRecoveryAction(messageSearchError) ?? {
                          label: "Retry",
                          onClick: () => setMessageNonce((n) => n + 1),
                        }
                      }
                      testId="message-search-error"
                    >
                      Couldn’t search messages.
                    </Notice>
                  </div>
                ) : messagesPending && messageRows.length === 0 ? (
                  <p
                    className="flex min-h-12 items-center gap-2 px-4 text-meta text-muted-foreground"
                    data-testid="message-search-loading"
                    role="status"
                  >
                    <Spinner size={14} label={null} />
                    Searching messages…
                  </p>
                ) : messageRows.length === 0 ? (
                  <p className="flex min-h-12 items-center px-4 text-meta text-muted-foreground" data-testid="message-search-empty">
                    No messages match
                  </p>
                ) : (
                  messageRows.map((hit) => (
                    <button
                      key={hit.path}
                      type="button"
                      data-testid="message-hit"
                      data-session-path={hit.path}
                      onClick={() => onSwitch(hit.path, hit.entryId)}
                      className="pressable mx-2 my-0.5 flex min-h-14 w-[calc(100%-1rem)] items-start gap-3 rounded-lg px-2 py-2.5 text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring active:bg-surface-2"
                    >
                      <MessageSquareTextIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-ui text-foreground">
                          {markMatches(hit.title, trimmedQuery)}
                        </span>
                        <span className="line-clamp-2 text-meta text-muted-foreground">
                          {markMatches(hit.line, trimmedQuery)}
                        </span>
                      </span>
                    </button>
                  ))
                )}
                {transcript?.truncated && !messageSearchFailed && !messagesPending ? (
                  <p className="px-4 pt-1 text-meta text-muted-foreground" data-testid="message-search-truncated">
                    Recent messages only
                  </p>
                ) : null}
              </section>
            ) : null}

            {nextCursor ? (
              <div className="flex justify-center pt-3" ref={setMoreSentinel}>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="session-load-more"
                  aria-busy={loadingMore}
                  disabled={loadingMore}
                  onClick={loadMore}
                >
                  {loadingMore ? "Loading…" : "Load older chats"}
                </Button>
              </div>
            ) : null}
          </div>
        )}

      </div>

      {/* ChatGPT 1.2026.328 NovaSidebar SidebarActions (j7m1.c + ne6 + b4q + qj3 + s1s):
          Soft bottom elevatedContentGradient (uu60.java) dims scrolled rows cleanly
          behind the compact accent "New" pill and unified frosted-glass capsule. */}
      {!searchOpen ? (
        <>
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-[calc(6rem+env(safe-area-inset-bottom))]"
            style={{
              background:
                "linear-gradient(to bottom, transparent 0%, color-mix(in oklch, var(--surface-1) 60%, transparent) 52%, color-mix(in oklch, var(--surface-1) 92%, transparent) 100%)",
            }}
          />
          <footer
            data-testid="sidebar-actions"
            className="pointer-events-none absolute inset-x-0 bottom-0 z-raised flex items-center justify-between px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] pt-3"
          >
            <button
              type="button"
              aria-label="New chat"
              data-testid={project ? "project-new-chat" : "switcher-new-chat"}
              onClick={() => openNewSession(project ?? undefined)}
              className="pressable pointer-events-auto inline-flex h-12 shrink-0 items-center justify-center gap-2.5 rounded-full bg-[var(--nova-new-bg)] px-6 text-[0.96875rem] font-semibold text-[var(--nova-new-fg)] shadow-[0_8px_24px_-8px_oklch(0_0_0/0.5)] outline-none transition-transform duration-[var(--dur-fast)] active:scale-[0.96] focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            >
              <SquarePenIcon className="size-5 shrink-0" strokeWidth={2.1} aria-hidden />
              <span>New</span>
            </button>
            <div className="nova-action-capsule pointer-events-auto flex h-12 shrink-0 items-center gap-1 rounded-full p-1">
              <Button
                aria-label="Search chats"
                aria-expanded={false}
                data-testid="switcher-search-toggle"
                variant="ghost"
                size="icon"
                className="size-11 shrink-0 rounded-full text-foreground hover:bg-foreground/[0.08] active:scale-[0.92] transition-transform duration-[var(--dur-fast)] motion-reduce:transition-none"
                onClick={event => {
                  // The trigger unmounts on open. If it still owns focus, the
                  // dialog restores focus to the popup one frame later, stealing
                  // the keyboard and the first keystrokes from the search field.
                  if (document.activeElement === event.currentTarget) {
                    event.currentTarget.closest<HTMLElement>("[role=dialog]")?.focus({ preventScroll: true });
                  }
                  setSearchOpen(true);
                }}
              >
                <SearchIcon className="size-[21px]" strokeWidth={2} aria-hidden />
              </Button>
              <Button
                aria-label="Settings"
                data-testid="switcher-settings"
                variant="ghost"
                size="icon"
                className="size-11 shrink-0 rounded-full text-foreground hover:bg-foreground/[0.08] active:scale-[0.92] transition-transform duration-[var(--dur-fast)] motion-reduce:transition-none"
                onClick={openSettings}
              >
                <SettingsIcon className="size-[21px]" strokeWidth={1.9} aria-hidden />
              </Button>
            </div>
          </footer>
        </>
      ) : null}

      <DrawerRowActions
        target={actionTarget}
        root={root}
        sessions={sessions}
        controller={controller}
        onClose={closeActions}
        onChanged={refresh}
        onOpen={onSwitch}
      />

      <LazyMount open={answerSession !== null} onClose={() => setAnswerSession(null)}>
        <LazyAnswerSheet
          session={resolveAnswerSession(answerSession, sessions)}
          open={Boolean(answerSession)}
          onOpenChange={(open) => {
            if (!open) setAnswerSession(null);
          }}
          onSent={refresh}
          onOpenSession={() => {
            const path = answerSession?.path;
            setAnswerSession(null);
            if (path) onSwitch(path);
          }}
        />
      </LazyMount>
    </div>
  );
});
