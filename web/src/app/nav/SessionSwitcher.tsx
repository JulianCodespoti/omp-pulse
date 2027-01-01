import { Component, createRef, memo, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { JSX, ReactNode, UIEvent } from "react";
import {
  ArrowLeftIcon,
  ChevronDownIcon,
  CloudOffIcon,
  DownloadIcon,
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
import { probeLink } from "../../runtime/link-state";
import type { OmpSessionController } from "../../runtime/omp-session-controller";
import { DaemonApi, type MessageSearch, type SearchHit } from "../../runtime/rpc-client";
import { useBackLayer } from "../back-layer";
import { useLinkIndicator, useLinkState, useOnLinkRecovered } from "../link-hooks";
import {
  activeTime,
  duplicateTitles,
  getLocalStateVersion,
  getPinnedSet,
  isUnsentChat,
  matchesQuery,
  sessionTitle,
  subscribeLocalState,
} from "../session-format";
import type { SessionState } from "../session-status";
import { resolveAnswerSession } from "../sessions/answer-session";
import { appendPage, firstPageOnly, refreshPages, withKnownOlder, type DrawerPages } from "../sessions/drawer-pages";
import { useDeletedPaths } from "../sessions/pending-delete";
import { sessionSearchPresentation } from "../sessions/search-presentation";
import { TranscriptSearch } from "../sessions/transcript-search";
import { withWaitingChats } from "../sessions/waiting-chats";
import { EmptyState } from "../ui/EmptyState";
import { errorRecoveryAction } from "../ui/error-recovery";
import { LazyMount } from "../ui/LazyMount";
import { LinkBanner } from "../ui/LinkBanner";
import { RowSkeleton } from "../ui/Row";
import { NoticeRoom } from "../ui/NoticeRoom";
import { Notice } from "../ui/Notice";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { retryableLazy as lazy } from "../ui/retryable-lazy";
import { SearchField } from "../ui/SearchField";
import { StatusDot } from "../ui/Status";
import { DrawerComputerRow } from "./DrawerComputerRow";
import { useDirector } from "../director/DirectorScope";
import { DirectorMark } from "../director/DirectorMark";
import { directorSubtitle } from "../director/director-state";
import { DrawerRowActions, type RowActionsTarget } from "./DrawerRowActions";
import { useDirectorDrafts } from "../director/knowledge";
import { useDirectorComputers } from "../director/computers";
import { chatId, telemetryOn, track } from "../../platform/telemetry";
import { selected, useArrival } from "./transition";
import { useCheckIns } from "./check-ins";
import { draftOn, fingerprint, type Checkpoint } from "./control-room";
import { DrawerSessionRow, markMatches } from "./DrawerSessionRow";
import { useListedAlone } from "./list-scope";
import { useActivityElsewhere } from "./needs-you";
import { useOpenElsewhere } from "./open-elsewhere";
import { chatKey, chatsBeside, compareWorking, missingNote, statusOn, useComputerNames, useKeptSeen, useOtherChats, useOtherComputers, type OtherComputer } from "./other-chats";
import { sendNotes } from "../../platform/chat-directory";
import { warmTail } from "../../runtime/offline-cache";
import { getSnapshot as readOutbox, subscribe as subscribeOutbox } from "../../runtime/offline-queue";
import { openNewSession, openProjects, openSettings, openSwitcherProject, useSwitcherProject } from "./panels";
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
// Matches normalizeSessionListingScope({}) in session-listing.ts; empty
// string is the IndexedDB cache hydration scope (omp-store.ts setSessions).
const DEFAULT_UNSCOPED_SCOPE = '["",[],true,null]';
const NOOP_SUBSCRIBE = () => () => {};

interface MessageHitRow {
  path: string;
  title: string;
  line: string;
  entryId?: string;
}

// The drawer is where people start, so its ways in are the largest rows of the
// app, as in ChatGPT's sidebar: 20px beside a 22px icon. The chats below are 16px.
const rowShape =
  "pressable mx-3.5 flex w-[calc(100%-1.75rem)] items-center rounded-lg px-3.5 py-2 text-left text-foreground outline-none transition-colors duration-[var(--dur-fast)] active:bg-foreground/[0.07] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring";
const navRow = cn(rowShape, "min-h-[52px] gap-4 text-[1.25rem] font-medium tracking-[-0.015em]");
const navIcon = "size-[18px] shrink-0 text-foreground";
const heading = "m-0 mt-3 mb-1 flex min-h-8 items-center px-7 text-[0.9375rem] font-semibold tracking-[-0.01em] text-foreground";

interface ChatListScrollProps {
  rows: readonly OmpSessionSummary[];
  project: string | null;
  trackRows: boolean;
  onScroll: (event: UIEvent<HTMLDivElement>) => void;
  className: string;
  children: ReactNode;
}

interface ListPlace {
  row: HTMLElement;
  before: Element | null;
  after: Element | null;
  top: number;
}

// An older chat going to the top can reinsert every row above it. The
// browser either loses its anchor or follows the promoted row all the way
// to the top, so this list owns its position instead of asking for both.
// Take a snapshot just before React moves them, not on every scroll frame.
class ChatListScroll extends Component<ChatListScrollProps, unknown, ListPlace | number | null> {
  private readonly list = createRef<HTMLDivElement>();
  private chatsTop = 0;

  getSnapshotBeforeUpdate(previous: ChatListScrollProps): ListPlace | number | null {
    const { project, trackRows, rows } = this.props;
    const list = this.list.current;
    if (!list) return null;
    // The project and Chats share this element. Read its offset before
    // the project's loading rows can shorten the list and clamp it to zero.
    if (project !== previous.project) return list.scrollTop;
    if (!trackRows || !previous.trackRows || rows === previous.rows || list.scrollTop <= 0) return null;
    const box = list.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    const row = hit?.closest<HTMLElement>("[data-session-path]");
    if (!row || !list.contains(row)) return null;
    return { row, before: row.previousElementSibling, after: row.nextElementSibling, top: row.getBoundingClientRect().top };
  }

  componentDidUpdate(previous: ChatListScrollProps, _state: unknown, place?: ListPlace | number | null) {
    const list = this.list.current;
    if (!list || place == null) return;
    if (typeof place === "number") {
      if (previous.project === null) this.chatsTop = place;
      list.scrollTop = this.props.project === null ? this.chatsTop : 0;
      return;
    }
    const { row, before, after, top } = place;
    // If the row in the middle was the one promoted, don't follow it.
    if (!row.isConnected || (before !== row.previousElementSibling && after !== row.nextElementSibling)) return;
    const moved = row.getBoundingClientRect().top - top;
    if (moved) list.scrollTop += moved;
  }

  render() {
    const { onScroll, className, children } = this.props;
    return <div ref={this.list} onScroll={onScroll} className={className}>{children}</div>;
  }
}

/**
 * The app's left drawer, after ChatGPT's sidebar: the computer, Director and
 * the projects, then the chats, on frosted glass. New, Search and Settings stay
 * at the bottom edge, where a thumb is.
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
  const { needYou, running } = useActivityElsewhere(controller, null);
  const { pollScale, lean } = usePerformance().profile;
  const project = useSwitcherProject();
  const [visible, setVisible] = useState(() => document.visibilityState !== "hidden");
  useArrival("list", active);
  const { seen, icons } = useCheckIns();
  const [previewed, setPreviewed] = useState<{ key: string; before?: Checkpoint } | null>(null);
  const watching = !!director && active && visible;
  const machines = useDirectorComputers(watching).data;
  const drafts = useDirectorDrafts(watching && !machines?.home).data?.drafts;
  const inspect = useCallback((key: string, before?: Checkpoint) => {
    setPreviewed(previous => previous?.key === key ? null : { key, before });
  }, []);
  const [pinnedOpen, setPinnedOpen] = useState(false);
  const roster = useRef<HTMLDivElement>(null);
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
  // The first swipe reveals the mounted list before `active` changes.
  // Preparing all 50 chats per computer blocked the chat opening behind
  // it. Keep a first page ready. Once opened, make the rest of the cache
  // available at lower priority in case the drawer's own page is slow.
  const [preview, setPreview] = useState(!active);
  useEffect(() => {
    if (active && preview) startTransition(() => setPreview(false));
  }, [active, preview]);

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
      warmTail(session.path, undefined, session.activeAt);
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
  const [liveAwaiting, setAwaiting] = useState<ReadonlySet<string>>(NO_AWAITING);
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

  // Stop the old scan on the first edit, not when the next debounce expires.
  // Including the project also retires a same-text search in a different folder.
  const readyQuery = active && query.trim() === activeQuery ? activeQuery : "";
  useLayoutEffect(() => () => transcriptRequest.reset(), [transcriptRequest, readyQuery, project, messageNonce]);
  useEffect(() => {
    if (readyQuery.length < 2 || typeof DaemonApi.prototype.searchMessages !== "function") {
      setSearchingTranscripts(false);
      setMessageSearchFailed(false);
      setTranscript(null);
      return;
    }
    setSearchingTranscripts(true);
    setMessageSearchFailed(false);
    void transcriptRequest
      .run(readyQuery, async (signal) => {
        const token = readPairingToken();
        if (!token) throw new Error("Not paired");
        return new DaemonApi(token).searchMessages(readyQuery, 40, project, signal);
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
  }, [readyQuery, project, messageNonce, transcriptRequest]);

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

  const [root, setRoot] = useState<HTMLElement | null>(null);
  // After the closing slide, so the rows on their way out do not jump.
  useEffect(() => {
    if (active) return;
    const timer = window.setTimeout(() => {
      setGood(firstPageOnly);
      root?.style.removeProperty("--warning-room");
    }, 1_000);
    return () => window.clearTimeout(timer);
  }, [active, root]);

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
  const link = useLinkState();
  const copies = useSyncExternalStore(store ? store.subscribe : NOOP_SUBSCRIBE, () => store?.getState().offlineChats ?? null);
  const [savedOnly, setSavedOnly] = useState(false);
  const offlineList = savedOnly && project === null && !searchOpen;
  const currentResult = result?.request === request ? result : null;
  const error = currentResult?.error ?? null;
  // The drawer asks for twelve. The main page holds all the copies, and
  // remains searchable when a computer cannot answer the drawer at all.
  const unscopedFallback = useMemo(() => {
    if (!cachedUnscopedSessions.length) return null;
    if (link.kind !== "live" || offlineList) {
      return project ? cachedUnscopedSessions.filter(row => row.cwd === project) : cachedUnscopedSessions;
    }
    return !activeQuery && project === null ? cachedUnscopedSessions : null;
  }, [link.kind, offlineList, cachedUnscopedSessions, project, activeQuery]);
  const loaded = scopedGood !== null || unscopedFallback !== null;
  const listed = (offlineList || link.kind !== "live" ? unscopedFallback : null)
    ?? scopedGood?.sessions ?? unscopedFallback ?? NO_SESSIONS;
  const deleted = useDeletedPaths();
  const outbox = useSyncExternalStore(subscribeOutbox, readOutbox);
  const notes = useMemo(() => sendNotes(outbox), [outbox]);
  const needs = useMemo(() => {
    const review = [...notes].filter(([, state]) => state === "review");
    return review.length ? new Set([...liveAwaiting, ...review.map(([path]) => path)]) : liveAwaiting;
  }, [liveAwaiting, notes]);
  const liveSessions = useMemo(() => {
    // The answer that overtook the send can be older than the first twelve.
    const older = notes.size && !activeQuery && !project ? cachedUnscopedSessions.filter(session =>
      notes.has(session.path) && !listed.some(row => row.path === session.path)) : [];
    const all = project === null ? withWaitingChats(older.length ? [...listed, ...older] : listed, outbox) : listed;
    return deleted.size ? all.filter((session) => !deleted.has(session.path)) : all;
  }, [listed, outbox, project, deleted, notes, cachedUnscopedSessions, activeQuery]);
  const pinnedVersion = useSyncExternalStore(subscribeLocalState, getLocalStateVersion, getLocalStateVersion);
  const livePins = useMemo(() => getPinnedSet(), [pinnedVersion]);

  // The chats of the other computers this phone is paired with stand among these. They are read
  // also while the list holds this one's alone: the app keeps the page of a computer that answers.
  const paired = useOtherComputers(active, visible);
  useKeptSeen(cachedUnscopedSessions);

  // On the first swipe the drawer has the main list, then just twelve
  // chats. A second project outside that page disappeared, moving every
  // row up a place until somebody scrolled far enough to load it again.
  const liveProjects = useMemo(() => {
    if (project !== null || searchOpen) return [];
    const known = nextCursor && cachedUnscopedSessions.length
      ? withKnownOlder(listed, cachedUnscopedSessions, currentPath)
      : listed;
    return recentProjects(deleted.size ? known.filter((session) => !deleted.has(session.path)) : known, 2);
  }, [project, searchOpen, nextCursor, cachedUnscopedSessions, listed, currentPath, deleted]);

  // Chromium clicks the row under the finger at lift. A reply on another
  // computer moved its chat up a row during a tap and opened it instead.
  // Hold only the list being drawn, not the refresh or the action's data.
  const live = {
    sessions: liveSessions, projects: liveProjects, awaiting: needs, notices: notes, pinnedSet: livePins,
    others: useListedAlone() ? NO_COMPUTERS : paired,
    hasMoreLoaded: listed.length > RECENT_LIMIT, hasOlder: nextCursor !== null,
    firstSwipe: preview && !result,
  };
  const [press, setPress] = useState<{ id: number; request: typeof request; rows: typeof live } | null>(null);
  useLayoutEffect(() => {
    if (!press) return;
    // The page can be hidden or the drawer closed without a pointerup.
    if (press.request !== request) { setPress(null); return; }
    let frame = 0;
    const lift = (event: PointerEvent) => {
      if (event.pointerId !== press.id) return;
      // A scroll cancels the tap: let older pages appear as usual. On a
      // lift, let the browser dispatch the click before changing the rows.
      if (event.type === "pointercancel") setPress(null);
      else frame = requestAnimationFrame(() => setPress(null));
    };
    window.addEventListener("pointerup", lift, true);
    window.addEventListener("pointercancel", lift, true);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("pointerup", lift, true);
      window.removeEventListener("pointercancel", lift, true);
    };
  }, [press, request]);
  const { sessions, projects, awaiting, notices, pinnedSet, others, hasMoreLoaded, hasOlder, firstSwipe } = press?.request === request ? press.rows : live;
  const elsewhere = useOtherChats(others);
  const savedCount = (copies?.size ?? 0) + others.reduce((total, other) => total + other.saved.size, 0);
  const onlyCopies = offlineList && savedCount > 0;

  const trimmedQuery = searchOpen ? query.trim() : "";
  const searching = trimmedQuery !== "";

  // Grouping, filtering, tracking work and drawing the row all need the same
  // answer. Read each local marker once, invalidating on pin/seen mutations.
  // Use row identity: different computers can have identical paths.
  const statusOf = useMemo(() => {
    const statuses = new WeakMap<OmpSessionSummary, SessionState>();
    return (session: OmpSessionSummary) => {
      const cached = statuses.get(session);
      if (cached) return cached;
      const status = statusOn(session, elsewhere.get(session), awaiting);
      statuses.set(session, status);
      return status;
    };
  }, [elsewhere, awaiting, pinnedVersion]);

  const shown = useMemo(() => {
    // A path is a chat of this computer: another one can have a chat at the same path.
    const isKept = (session: OmpSessionSummary) => {
      const computer = elsewhere.get(session);
      return computer ? computer.pinned.has(session.path) : session.path === currentPath || notices.has(session.path) || pinnedSet.has(session.path);
    };
    const beside = project === null ? chatsBeside(sessions, !onlyCopies && !searching && hasOlder, elsewhere, statusOf) : [];
    const base = [...sessions, ...beside]
      .sort((a, b) => activeTime(b) - activeTime(a))
      .filter(
        (session) =>
          (!onlyCopies || (elsewhere.get(session)?.saved ?? copies)?.has(session.path)) &&
          (!searching || matchesQuery(session, trimmedQuery)) &&
          (!isUnsentChat(session) || isKept(session) || statusOf(session) !== "idle"),
      );
    if (onlyCopies || searching || project !== null || (!firstSwipe && (hasMoreLoaded || beside.length > 0))) return base;
    return base.filter(
      (session, index) =>
        index < RECENT_LIMIT ||
        isKept(session) ||
        statusOf(session) === "needs-you" ||
        statusOf(session) === "working",
    );
  }, [sessions, elsewhere, searching, trimmedQuery, currentPath, pinnedSet, statusOf, project, hasMoreLoaded, hasOlder, firstSwipe, onlyCopies, copies, notices]);

  // Keep the first gist stable while the drawer is open. Moving from Working
  // to Recent remounts the row, so remember it here.
  const [workedHere, setWorkedHere] = useState(() => new Set<string>());
  useEffect(() => {
    const next = new Set<string>();
    if (active && visible) {
      for (const session of shown) {
        const computer = elsewhere.get(session);
        const key = chatKey(session, computer);
        if (workedHere.has(key) || statusOf(session) === "working") next.add(key);
      }
    }
    if (next.size !== workedHere.size || [...next].some(key => !workedHere.has(key))) setWorkedHere(next);
  }, [active, visible, shown, elsewhere, statusOf, workedHere]);

  // Passive checks have no click. Count only rows that actually reach the
  // viewport, once per change category per visit, not every roster refresh.
  const exposed = useRef(new Set<string>());
  useEffect(() => {
    if (!active) exposed.current.clear();
    if (!active || !visible || !telemetryOn() || !roster.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => {
      for (const { target, intersectionRatio } of entries) {
        if (intersectionRatio < 0.75 || document.hidden || !(target instanceof HTMLElement)) continue;
        const { sessionPath, computer, change, state } = target.dataset;
        if (!sessionPath || !change) continue;
        observer.unobserve(target);
        const key = JSON.stringify([sessionPath, computer, change]);
        if (exposed.current.has(key) || exposed.current.size >= 200) continue;
        exposed.current.add(key);
        track("nav.summary", { target: chatId(sessionPath), remote: !!computer, state, change });
      }
    }, { threshold: 0.75 });
    for (const node of roster.current.querySelectorAll("[data-change][data-session-path]")) observer.observe(node);
    return () => observer.disconnect();
  }, [active, visible, shown, drafts, previewed, pinnedOpen]);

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
      const status = statusOf(session);
      if (status === "needs-you") needs.push(session);
      else if (status === "working") working.push(session);
      else if ((computer?.pinned ?? pinnedSet).has(session.path)) pinned.push(session);
      else recent.push(session);
    }
    working.sort((a, b) => compareWorking(a, b, elsewhere));
    return [
      { label: "Needs you", sessions: needs },
      { label: "Working", sessions: working },
      { label: "Pinned", sessions: pinned },
      { label: project ? projectName(project) : "Recent", sessions: recent },
    ].filter((section) => section.sessions.length > 0);
  }, [searching, shown, elsewhere, statusOf, pinnedSet, project]);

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
        title: hit.title || (known ? sessionTitle(known) : "Untitled chat"),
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

  const [actionTarget, setActionTarget] = useState<RowActionsTarget | null>(null);
  const [answerSession, setAnswerSession] = useState<OmpSessionSummary | null>(null);
  const openActions = useCallback(
    (session: OmpSessionSummary, row: HTMLElement) => setActionTarget({ session, row }),
    [],
  );
  const closeActions = useCallback(() => setActionTarget(null), []);
  // Keep row open-handler stable across renders so memo(DrawerSessionRow) skips
  // unchanged rows during search typing and live 5s roster polls.
  const openContext = { sessions: liveSessions, awaiting: liveAwaiting, onSwitch };
  const openContextRef = useRef(openContext);
  openContextRef.current = openContext;
  const { opening, pending, openElsewhere } = useOpenElsewhere();
  const nameOf = useComputerNames(elsewhere);
  const handleOpenRow = useCallback((session: OmpSessionSummary, computer?: OtherComputer) => {
    const { sessions: list, awaiting: wait, onSwitch: open } = openContextRef.current;
    if (computer) {
      selected(session.path, "drawer", true, { state: statusOn(session, computer, wait) });
      openElsewhere(session, computer, "drawer");
      return;
    }
    const hit = list.find((s) => s.path === session.path);
    if (hit && statusOn(hit, undefined, wait) === "needs-you" && hit.pendingAsk) {
      setAnswerSession(hit);
      return;
    }
    selected(session.path, "drawer", false, { state: statusOn(session, undefined, wait) });
    open(session.path);
  }, [openElsewhere]);
  useEffect(() => {
    if (!active) {
      setActionTarget(null);
      setPreviewed(null);
      setAnswerSession(null);
    }
  }, [active]);

  const refresh = useCallback(() => {
    setAttempt((value) => value + 1);
    void controller.loadSessions().catch(() => undefined);
  }, [controller]);
  // In flight mode asking somebody to wake a computer makes a saved
  // chat look unusable. Keep the usual diagnosis if the radio is on.
  const readingOffline = useLinkIndicator().kind === "offline" && savedCount > 0;
  const savedWork = readingOffline && ([...notes.values()].includes("saved") || others.some(other => [...other.sends.values()].includes("saved")));
  const showWarning = link.kind !== "live" || (!!error && shown.length > 0);
  const warning = useRef<HTMLDivElement>(null);
  // The warning must not change the height of the scroller. At the bottom
  // the browser would clamp its offset on recovery, dropping the last chat
  // behind Settings. Allow scrolling clear of the tallest warning this visit.
  useLayoutEffect(() => {
    const box = warning.current;
    if (!active || !root || !box || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      const height = entry?.borderBoxSize[0]?.blockSize ?? box.offsetHeight;
      if (height > (parseFloat(root.style.getPropertyValue("--warning-room")) || 0)) {
        root.style.setProperty("--warning-room", `${height}px`);
      }
    });
    observer.observe(box, { box: "border-box" });
    return () => observer.disconnect();
  }, [active, root, showWarning]);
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
      {/* Rows dissolve under the status bar, only once the list has scrolled. */}
      <div
        ref={topFadeRef}
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 z-10 h-[calc(3.5rem+env(safe-area-inset-top))] opacity-0"
        style={{
          background:
            "linear-gradient(to bottom, color-mix(in oklch, var(--background) 90%, transparent) 0%, color-mix(in oklch, var(--background) 75%, transparent) 40%, transparent 100%)",
        }}
      />

      {/* Give the header its own space. Rows scrolled behind the floating
          project name were both legible through it and taking its taps. */}
      {searchOpen || project !== null ? (
        <header className="z-raised flex shrink-0 items-center gap-2.5 px-5 pb-2 pt-[calc(env(safe-area-inset-top)+0.75rem)]">
          {searchOpen ? (
            <>
              <Button
                aria-label="Close search"
                aria-expanded={true}
                data-testid="switcher-search-toggle"
                variant="ghost"
                size="icon"
                className="size-11 shrink-0 rounded-full nova-action-circle text-foreground transition-transform duration-[var(--dur-fast)] active:scale-[0.94] motion-reduce:transition-none"
                onClick={clearSearch}
              >
                <ArrowLeftIcon className="size-5" aria-hidden />
              </Button>
              <div className="min-w-0 flex-1" data-testid="session-search-toolbar">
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
                className="size-11 shrink-0 rounded-full nova-action-circle text-foreground transition-transform duration-[var(--dur-fast)] active:scale-[0.94] motion-reduce:transition-none"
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

      <ChatListScroll
        rows={shown}
        project={project}
        trackRows={active && !searchOpen}
        onScroll={handleListScroll}
        className={cn(
          "min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none]",
          "pb-[calc(6.5rem+env(safe-area-inset-bottom)+var(--warning-room,0px))]",
          "scroll-pb-[calc(6.5rem+env(safe-area-inset-bottom)+var(--warning-room,0px))]",
          searchOpen || project !== null
            ? "pt-2"
            : "pt-[calc(env(safe-area-inset-top)+2.75rem)]",
        )}
      >
        <NoticeRoom below={`calc(env(safe-area-inset-top) + ${searchOpen || project !== null ? 4.5 : 2.75}rem)`} />
        {!searchOpen && project === null ? (
          <nav aria-label="Shortcuts" className="flex flex-col">
            <DrawerComputerRow className={navRow} note={missingNote(others)} />
            {copies !== null || savedCount > 0 ? (
              <button
                type="button"
                data-testid="offline-chats"
                data-count={savedCount}
                aria-pressed={onlyCopies}
                disabled={!savedCount}
                className={cn(navRow, onlyCopies && "bg-foreground/[0.08]")}
                onClick={() => setSavedOnly(!onlyCopies)}
              >
                <DownloadIcon aria-hidden className={navIcon} strokeWidth={1.85} />
                <span className="min-w-0 flex-1 truncate">Available offline</span>
                <span className="text-note tabular-nums text-muted-foreground">{savedCount}</span>
              </button>
            ) : null}
            {director && (
              <button
                type="button"
                data-testid="switcher-director"
                aria-current={director.active ? "page" : undefined}
                className={cn(navRow, director.active && "bg-foreground/[0.08]")}
                onClick={() => director.open()}
              >
                <DirectorMark className="-mr-1.5 w-7 text-primary-text" working={director.working} />
                <span className="flex min-w-0 flex-1 items-baseline gap-2.5">
                  <span className="shrink-0">Director</span>
                  <span className="truncate text-note font-normal tracking-normal text-muted-foreground">{directorSubtitle(needYou, running, director.working)}</span>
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
                    className={navRow}
                    onClick={() => openSwitcherProject(item.cwd)}
                  >
                    <FolderIcon aria-hidden className={navIcon} strokeWidth={1.85} />
                    <span className="min-w-0 truncate">{item.label}</span>
                  </button>
                ))}
                <button
                  type="button"
                  data-testid="switcher-projects"
                  aria-label="All projects"
                  className={navRow}
                  onClick={openProjects}
                >
                  <LayoutGridIcon aria-hidden className={navIcon} strokeWidth={1.85} />
                  <span className="min-w-0 truncate">All projects</span>
                </button>
              </section>
            ) : null}
          </nav>
        ) : null}

        {!searchOpen && project === null ? (
          <PluginSlot slot="drawer" active={active} className="mb-1 px-7" />
        ) : null}

        {/* With the link down the banner holds the retry. */}
        {link.kind !== "live" && shown.length === 0 && !searching && (!loaded || error) ? null : !loaded && shown.length === 0 && !error ? (
          waitedLong ? (
            <EmptyState
              icon={<CloudOffIcon />}
              title="Taking longer than usual"
              action={{ label: "Retry", onClick: retry }}
              testId="switcher-slow"
            />
          ) : (
            <div aria-busy="true" aria-label="Loading chats" className="px-3 pt-6">
              {Array.from({ length: 5 }, (_, i) => <RowSkeleton key={i} />)}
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
            title="No results"
            testId="empty-no-search"
          />
        ) : shown.length === 0 && !searching ? (
          <EmptyState
            icon={<MessageSquarePlusIcon />}
            title="No chats yet"
            testId="switcher-empty"
          />
        ) : (
          <div
            ref={roster}
            data-testid="switcher-sessions"
            role="group"
            aria-label="Chats"
            onPointerDownCapture={(event) => {
              if (event.pointerType !== "touch" || !event.isPrimary || !(event.target instanceof Element)) return;
              if (event.target.closest('[data-slot=chat-entry]')) setPress({ id: event.pointerId, request, rows: live });
            }}
          >
            {searchState.titlesPending ? (
              <p className="flex min-h-11 items-center px-7" data-testid="search-loading" role="status">
                <Spinner size={14} label="Searching" />
              </p>
            ) : null}
            {sections.map((section) => {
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
                        "w-full justify-between gap-2 text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                      )}
                      onClick={() => setPinnedOpen((value) => !value)}
                    >
                      Pinned · {section.sessions.length}
                      <ChevronDownIcon
                        aria-hidden
                        className={cn(
                          "size-4 shrink-0 text-tertiary transition-transform duration-[var(--dur-fast)] motion-reduce:transition-none",
                          pinnedOpen && "rotate-180",
                        )}
                      />
                    </button>
                  ) : (
                    // A project's own page has its name at the top.
                    <h3 className={cn(heading, project !== null && section.label === projectName(project) && "sr-only")}>
                      {section.label === "Working" ? (
                        <span data-slot="session-status" data-state="working" className="mr-2 inline-flex">
                          <StatusDot tone="running" size={8} />
                        </span>
                      ) : null}
                      {displayLabel}
                    </h3>
                  )}
                  {open
                    ? section.sessions.map((session) => {
                        const computer = elsewhere.get(session);
                        const key = chatKey(session, computer);
                        const origin = computer ? new URL(computer.url).origin : null;
                        const id = fingerprint(origin ?? window.location.origin, session.path);
                        const expanded = active && previewed?.key === key;
                        const draft = director && !machines?.home ? drafts?.find(item => draftOn(item, session.path, origin, machines?.computers ?? [])) : undefined;
                        return (
                          <DrawerSessionRow
                            key={key}
                            workedHere={workedHere.has(key)}
                            session={session}
                            state={statusOf(session)}
                            send={(computer ? computer.sends : notices).get(session.path)}
                            selected={!computer && session.path === currentPath}
                            pinned={section.label !== "Pinned" && (computer?.pinned ?? pinnedSet).has(session.path)}
                            ambiguousTitle={!computer && dupTitles.has(sessionTitle(session))}
                            highlight={searching ? trimmedQuery : undefined}
                            raised={!computer && actionTarget?.session.path === session.path}
                            elsewhere={computer}
                            computer={project === null ? nameOf(computer) : undefined}
                            pending={pending === key}
                            opening={computer !== undefined && opening === key}
                            draft={draft}
                            expanded={expanded}
                            icon={icons[id]?.name}
                            before={expanded ? previewed.before : seen[id]}
                            inspect={inspect}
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
                <h3 className={heading}>Messages</h3>
                {messageSearchFailed ? (
                  <div className="px-3.5 py-2">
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
                    className="flex min-h-12 items-center px-7"
                    data-testid="message-search-loading"
                    role="status"
                  >
                    <Spinner size={14} label="Searching messages" />
                  </p>
                ) : messageRows.length === 0 ? (
                  <p className="flex min-h-12 items-center px-7 text-note text-tertiary" data-testid="message-search-empty">
                    None
                  </p>
                ) : (
                  messageRows.map((hit) => (
                    <button
                      key={hit.path}
                      type="button"
                      data-testid="message-hit"
                      data-session-path={hit.path}
                      onClick={() => onSwitch(hit.path, hit.entryId)}
                      className={cn(rowShape, "min-h-14 items-start gap-3.5")}
                    >
                      <MessageSquareTextIcon aria-hidden className="mt-0.5 size-5 shrink-0 text-muted-foreground" strokeWidth={1.75} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-row text-foreground">
                          {markMatches(hit.title, trimmedQuery)}
                        </span>
                        <span className="line-clamp-2 text-note text-tertiary">
                          {markMatches(hit.line, trimmedQuery)}
                        </span>
                      </span>
                    </button>
                  ))
                )}
                {transcript?.truncated && !messageSearchFailed && !messagesPending ? (
                  <p className="px-7 pt-1 text-note text-tertiary" data-testid="message-search-truncated">
                    Recent messages only
                  </p>
                ) : null}
              </section>
            ) : null}

            {nextCursor && !onlyCopies && link.kind === "live" ? (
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
      </ChatListScroll>

      {/* A notice above Chats pushed a different row under the finger on
          reconnect. Keep it clear of both the list and the bottom actions,
          with room for Retry to say Retrying without wrapping the advice. */}
      {showWarning ? (
        <div ref={warning} className={cn(
          "absolute inset-x-3.5 z-raised max-h-[35%] overflow-y-auto overscroll-contain rounded-xl",
          searchOpen ? "bottom-[max(0.5rem,env(safe-area-inset-bottom))]" : "bottom-[calc(6rem+env(safe-area-inset-bottom))]",
        )}>
          {readingOffline ? (
            <Notice tone="info" title="You’re offline" testId="link-banner">
              {savedWork
                ? "If a chat changes, its message won’t send. Check Needs you when you reconnect."
                : onlyCopies ? "These are the copies saved on this phone." : "Choose Available offline to see your saved chats."}
            </Notice>
          ) : link.kind !== "live" ? (
            <LinkBanner onRetry={refresh} className="[&_button]:min-w-[7.5em]" />
          ) : (
            <Notice tone="warning" action={{ label: "Retry", onClick: retry }}>
              Couldn’t refresh chats.
            </Notice>
          )}
        </div>
      ) : null}

      {/* The way to a new chat, search and settings, over rows that fade out below. */}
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
              className="press-bounce pointer-events-auto inline-flex h-12 shrink-0 items-center justify-center gap-2.5 rounded-full bg-primary px-6 text-row font-semibold text-primary-foreground shadow-[0_8px_24px_-8px_oklch(0_0_0/0.5)] outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <SquarePenIcon className="size-5 shrink-0" strokeWidth={2} aria-hidden />
              <span>New</span>
            </button>
            <div className="nova-action-capsule pointer-events-auto flex h-12 shrink-0 items-center gap-1 rounded-full p-1">
              <Button
                aria-label="Search chats"
                aria-expanded={false}
                data-testid="switcher-search-toggle"
                variant="ghost"
                size="icon"
                className="size-10 shrink-0 rounded-full text-foreground active:scale-[0.92] transition-transform duration-[var(--dur-fast)] motion-reduce:transition-none"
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
                <SearchIcon className="size-[21px]" strokeWidth={1.9} aria-hidden />
              </Button>
              <Button
                aria-label="Settings"
                data-testid="switcher-settings"
                variant="ghost"
                size="icon"
                className="size-10 shrink-0 rounded-full text-foreground active:scale-[0.92] transition-transform duration-[var(--dur-fast)] motion-reduce:transition-none"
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
        sessions={liveSessions}
        controller={controller}
        onClose={closeActions}
        onChanged={refresh}
        onOpen={onSwitch}
      />

      <LazyMount open={answerSession !== null} onClose={() => setAnswerSession(null)}>
        <LazyAnswerSheet
          session={resolveAnswerSession(answerSession, liveSessions)}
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
