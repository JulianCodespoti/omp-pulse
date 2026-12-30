import { BookOpenIcon, BookmarkIcon, BotIcon, FolderIcon, GitCompareArrowsIcon, HistoryIcon, ListChecksIcon, PencilLineIcon, PuzzleIcon, RepeatIcon, SquareTerminalIcon, XIcon } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, Suspense } from "react";
import type { ComponentType, CSSProperties, JSX, KeyboardEvent, ReactNode, RefObject } from "react";
import type { LucideIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { haptic } from "@/platform/haptic";

import type { OmpSessionController } from "../../runtime/omp-session-controller";
import { useSessionTracking, type SessionTracking } from "../chat/session-tracking";
import { DirectorMark } from "../director/DirectorMark";
import { useDirectorJobs } from "../director/jobs";
import { useDirectorMemory } from "../director/knowledge";
import { useWorkspacePlugins } from "../plugins/use-plugin-host";
import { canSwipeIntoWorkspace, openWorkspace, selectSessionTab, useWorkspaceTab, type WorkspaceTab } from "./panels";
import { SidePanel, type PanelSize } from "./SidePanel";
import { LinkBanner } from "../ui/LinkBanner";
import { NoticeRoom } from "../ui/NoticeRoom";
import { retryableLazy as lazy } from "../ui/retryable-lazy";
import { ScreenBoundary } from "../ui/RecoveryBoundary";
import { prefersReducedMotion } from "../../platform/appearance";

type PageProps = {
  sessionPath: string;
  /** Data is live: the page is shown, next to it, or being swiped into view. */
  active: boolean;
  /** The page on screen: back layers and anything else that answers the user. */
  focused: boolean;
};

// Each workspace page is its own lazy chunk so opening Agents never pulls
// Changes/Files/Terminal into memory until those tabs are visited or warmed.
// Order is reach: Agents and Tasks are the pages people check mid-turn, so
// they come first; the code pages follow.
type Page = { value: WorkspaceTab; label: string; Icon: LucideIcon; Content: ComponentType<PageProps> };
const WORKSPACE: readonly Page[] = [
  { value: "agents", label: "Agents", Icon: BotIcon, Content: lazy(() => import("../tools/AgentsTab").then((m) => ({ default: m.AgentsTab }))) },
  { value: "tasks", label: "Tasks", Icon: ListChecksIcon, Content: lazy(() => import("../tools/TasksTab").then((m) => ({ default: m.TasksTab }))) },
  { value: "changes", label: "Changes", Icon: GitCompareArrowsIcon, Content: lazy(() => import("../tools/ChangesTab").then((m) => ({ default: m.ChangesTab }))) },
  { value: "files", label: "Files", Icon: FolderIcon, Content: lazy(() => import("../tools/FilesTab").then((m) => ({ default: m.FilesTab }))) },
  { value: "terminal", label: "Terminal", Icon: SquareTerminalIcon, Content: lazy(() => import("../tools/TerminalTab").then((m) => ({ default: m.TerminalTab }))) },
];
// Plugins (the `workspace` slot) share one page, last, so the built-in pages
// keep their places as it comes and goes. One page rather than one per
// plugin: the dock's cells are equal, and a sixth still fits its label and the
// pill where a seventh would cut both.
const PLUGINS_PAGE: Page = {
  value: "plugins",
  label: "Plugins",
  Icon: PuzzleIcon,
  Content: lazy(() => import("../plugins/PluginsTab").then((m) => ({ default: m.PluginsTab }))),
};
const WITH_PLUGINS: readonly Page[] = [...WORKSPACE, PLUGINS_PAGE];
// Director has no project of its own: its drawer holds what it does by itself and what it has learned.
const AddRule = lazy(() => import("../director/DirectorPages").then((m) => ({ default: m.AddRule })));
const directorPage = (page: "RulesPage" | "HistoryPage" | "DraftsPage") =>
  lazy(() => import("../director/DirectorPages").then((m) => ({ default: m[page] })));
const DIRECTOR: readonly Page[] = [
  { value: "jobs", label: "Jobs", Icon: RepeatIcon, Content: lazy(() => import("../director/DirectorJobs").then((m) => ({ default: m.JobsPage }))) },
  { value: "library", label: "Memory", Icon: BookOpenIcon, Content: lazy(() => import("../director/LibraryPage").then((m) => ({ default: m.LibraryPage }))) },
  { value: "rules", label: "Rules", Icon: BookmarkIcon, Content: directorPage("RulesPage") },
  { value: "history", label: "History", Icon: HistoryIcon, Content: directorPage("HistoryPage") },
  { value: "drafts", label: "Drafts", Icon: PencilLineIcon, Content: directorPage("DraftsPage") },
];

// Full phone width so diffs, file trees, agent summaries and terminal lines
// keep every horizontal pixel (leaving a 14% chat sliver wasted ~55px and
// scaled background chat controls below the 44px touch floor). Still capped at
// 520px on wider viewports, or 672px for Director’s reading and editing pages.
const DIRECTOR_SIZE: PanelSize = { vw: 1, max: 672 };
const DRAWER_SIZE: PanelSize = { vw: 1, max: 520 };

// Past the pager's settle, so neighbour reads start after the motion.
const WARM_MS = 260;
/** After closing the workspace, drop inactive tabs past this grace period to free DOM/heap. */
const IDLE_TRIM_MS = 5000;
// The dock's indicator can ride the pager's scroll timeline (styles.css .ws-pill).
const SCROLL_TIMELINE = typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("animation-timeline: scroll()");

const indexIn = (pages: readonly Page[], tab: WorkspaceTab) => pages.findIndex((t) => t.value === tab);

/** Pages within one step of `tab`: the pages a swipe reveals next. */
function neighbours(pages: readonly Page[], tab: WorkspaceTab): WorkspaceTab[] {
  const at = indexIn(pages, tab);
  return pages.filter((_, i) => Math.abs(i - at) <= 1).map((w) => w.value);
}

/**
 * A chat and its workspace: the chat is always on screen, and the workspace
 * (Agents · Tasks · Changes · Files · Terminal, and Plugins while a plugin
 * draws there) is a drawer over it from the right, the mirror of the session
 * switcher (SidePanel). A leftward swipe on the chat or the header's
 * workspace button opens it; a scrim tap, Escape,
 * Back or a rightward swipe on Agents closes it. (The chat used to slide off
 * screen as the first page of one pager, which read as losing the
 * conversation.)
 *
 * Inside the drawer: the page's title and a close button on top, the pages
 * as one native scroll-snap pager, and a bottom tab dock (icon over label,
 * one equal cell per page, so it never scrolls). The dock's indicator follows the
 * pager's scroll position every frame, and the title follows the page
 * nearest the finger. (The tabs used to be a scrolling pill row at the top
 * that only scrolled a far tab such as Terminal into view once the swipe had
 * settled, so the bar lagged and then flicked.) The dock hides while a field
 * in the drawer has focus, so the keyboard does not stack on top of it. A
 * rightward swipe on Agents cannot scroll the pager, so it falls through to
 * closing the drawer. `panels.workspace` stays the state: null is closed, a
 * tab is open on that page.
 *
 * A tab mounts when opened. Its neighbours mount once the swipe settles.
 * Closing stops their reads and, after a grace period, frees all but the
 * last visible tab so its scroll position and local state survive reopening.
 */
export function SessionPager({
  sessionPath,
  controller,
  isDirector = false,
  children,
}: {
  sessionPath: string | null;
  controller: OmpSessionController;
  /** The drawer holds Director's pages, not a project's. */
  isDirector?: boolean;
  /** The chat. */
  children: ReactNode;
}): JSX.Element {
  const tracking = useSessionTracking(controller, sessionPath);
  // Keep transcript renders out of the closed workspace.
  const screenRef = useRef<HTMLElement | null>(null);
  const setBody = useCallback((el: HTMLDivElement | null) => {
    screenRef.current = el?.closest<HTMLElement>("[data-screen]") ?? null;
  }, []);
  return (
    <>
      <div ref={setBody} className="flex min-h-0 flex-1 flex-col">{children}</div>
      <Workspace sessionPath={sessionPath} isDirector={isDirector} screenRef={screenRef} tracking={tracking} />
    </>
  );
}

const Workspace = memo(function Workspace({ sessionPath, isDirector, screenRef, tracking }: {
  sessionPath: string | null;
  isDirector: boolean;
  screenRef: RefObject<HTMLElement | null>;
  tracking: SessionTracking;
}) {
  const tab = useWorkspaceTab();
  const workspacePlugins = useWorkspacePlugins();
  // One of the fixed lists, so a catalogue refresh that changes nothing keeps
  // the identity the effects below depend on.
  const pages = isDirector ? DIRECTOR : workspacePlugins?.length ? WITH_PLUGINS : WORKSPACE;
  const first = pages[0].value;
  const suggested = useDirectorMemory(isDirector).data?.rules.filter((rule) => rule.state === "suggested").length ?? 0;
  const jobs = useDirectorJobs(isDirector).data?.jobs.filter((job) => job.state === "active").length ?? 0;
  const pagesRef = useRef(pages);
  pagesRef.current = pages;
  const open = tab !== null;
  const [shown, setShown] = useState<WorkspaceTab>(tab ?? first);
  const [mounted, setMounted] = useState<ReadonlySet<WorkspaceTab>>(() => new Set());
  const [live, setLive] = useState<ReadonlySet<WorkspaceTab>>(() => new Set());
  const pagerNode = useRef<HTMLDivElement | null>(null);
  // The portal mounts after the first render, so effects wait for the element.
  const [pagerEl, setPagerEl] = useState<HTMLDivElement | null>(null);
  const pagerRef = useCallback((el: HTMLDivElement | null) => {
    pagerNode.current = el;
    setPagerEl(el);
  }, []);
  const tabsRef = useRef<HTMLDivElement | null>(null);
  const pillRef = useRef<HTMLSpanElement | null>(null);
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const mountedRef = useRef(mounted);
  mountedRef.current = mounted;
  // The page nearest the finger, for the title; follows the swipe, not its end.
  const [near, setNear] = useState(indexIn(pages, shown));
  // The drawer was already open on the previous selection: a page change
  // glides; the first selection of an opening drawer cuts straight there.
  const wasOpen = useRef(false);

  const mount = useCallback((pages: readonly WorkspaceTab[]) => {
    setMounted((prev) => (pages.every((p) => prev.has(p)) ? prev : new Set([...prev, ...pages])));
  }, []);
  const goLive = useCallback((page: WorkspaceTab) => {
    setLive((prev) => (prev.has(page) ? prev : new Set(prev).add(page)));
  }, []);

  // Another conversation starts closed with nothing mounted.
  useLayoutEffect(() => {
    setMounted(prev => prev.size ? new Set() : prev);
    setLive(prev => prev.size ? new Set() : prev);
    setShown(first);
  }, [sessionPath, first]);

  // Neighbours of a workspace page read once the pager has settled there, so
  // their requests never compete with the landing; closing the drawer drops
  // every page's live data (Agents and Tasks re-read when it reopens).
  useEffect(() => {
    if (!open) {
      setLive(prev => prev.size ? new Set() : prev);
      return;
    }
    const near = neighbours(pages, shown);
    setLive((prev) => new Set([...prev].filter((v) => near.includes(v))));
    const timer = window.setTimeout(() => setLive(new Set(near)), WARM_MS);
    return () => window.clearTimeout(timer);
  }, [shown, open, pages]);

  // App warms the Agents and Tasks chunks without rendering them. Mounting
  // live tabs on a closed drawer ran a whole-history scan and built the
  // roster underneath the first gesture, even for chats that never opened it.
  // While open, pre-mount only the current tab and its swipe neighbours so
  // swipes never stutter without holding all 5 tabs in mobile memory. Once
  // closed for IDLE_TRIM_MS, release inactive tabs while keeping `shown` hot.
  useEffect(() => {
    if (open) {
      const timer = window.setTimeout(() => mount(neighbours(pages, shown)), WARM_MS);
      return () => window.clearTimeout(timer);
    }
    const timer = window.setTimeout(() => {
      setMounted((prev) => (prev.size === 0 || (prev.size === 1 && prev.has(shown)) ? prev : new Set(prev.has(shown) ? [shown] : [])));
    }, IDLE_TRIM_MS);
    return () => window.clearTimeout(timer);
  }, [open, shown, mount, pages]);

  // The dock's indicator follows the pager: at 1.4 pages it sits 40% of the
  // way from the second cell to the third. Cells are equal, so this is one
  // translate with no layout reads. `glide` springs it there (a cut jump);
  // otherwise the scroll itself is the animation.
  const placed = useRef(-1);
  const placePill = useCallback((position: number, glide = false) => {
    const clamped = Math.min(Math.max(position, 0), pagesRef.current.length - 1);
    placed.current = clamped;
    const pill = pillRef.current;
    // With scroll-driven animations the pager's timeline moves the pill (styles.css).
    if (pill && !SCROLL_TIMELINE) {
      pill.style.transition = glide ? "translate var(--dur-panel) var(--ease-spring)" : "none";
      pill.style.translate = `${clamped * 100}% 0`;
    }
    const at = Math.round(clamped);
    setNear(at);
    tabsRef.current?.querySelectorAll<HTMLElement>("[role=tab]").forEach((button, i) => button.toggleAttribute("data-near", i === at));
  }, []);

  const jumpTo = useCallback(
    (target: WorkspaceTab) => {
      const pager = pagerNode.current;
      const at = indexIn(pagesRef.current, target);
      if (!pager || at < 0) return;
      pager.scrollLeft = at * pager.clientWidth;
      placePill(at, true);
    },
    [placePill],
  );

  // A tab chosen elsewhere (a tab tap, a slash command, the header button)
  // moves the pager. While open, a page that is already built glides there,
  // however far; an unbuilt one (the first moments after opening) cuts there,
  // since sliding past pages not drawn yet would flash blanks, and the
  // arriving page slides a short way in from its side so it still reads as
  // movement rather than a swap.
  useLayoutEffect(() => {
    const was = wasOpen.current;
    wasOpen.current = open;
    if (tab === null) return;
    const list = pagesRef.current;
    const at = indexIn(list, tab);
    // Not a page right now: Plugins after its last plugin went (the effect
    // below moves the drawer on).
    if (at < 0) return;
    const pager = pagerNode.current;
    const from = shownRef.current;
    setShown(tab);
    mount(neighbours(list, tab));
    goLive(tab);
    if (!pager) return;
    if (Math.round(pager.scrollLeft / Math.max(1, pager.clientWidth)) === at) {
      placePill(at);
      return;
    }
    // The page left may be gone (Plugins); then there is nothing to glide from.
    const fromAt = indexIn(list, from);
    const step = fromAt < 0 ? 0 : at - fromAt;
    const drawn = fromAt >= 0 && list.slice(Math.min(at, fromAt), Math.max(at, fromAt) + 1).every((w) => mountedRef.current.has(w.value));
    if (was && pager.clientWidth > 0 && fromAt >= 0 && (Math.abs(step) === 1 || drawn)) {
      pager.scrollTo({ left: at * pager.clientWidth, behavior: "smooth" });
      return;
    }
    jumpTo(tab);
    const page = pager.children[at];
    // `animate` is absent from jsdom, where the component tests run.
    const motion = typeof page?.animate === "function" && !prefersReducedMotion();
    if (was && page instanceof HTMLElement && step !== 0 && motion) {
      page.animate(
        [
          { opacity: 0, transform: `translateX(${Math.sign(step) * 32}px)` },
          { opacity: 1, transform: "none" },
        ],
        { duration: 220, easing: "cubic-bezier(0.2, 0, 0, 1)" },
      );
    }
  }, [tab, open, jumpTo, placePill, mount, goLive]);

  // The Plugins page goes with its last plugin (switched off here or on
  // another device); a drawer open on it steps back to its neighbour rather
  // than closing under the finger.
  useEffect(() => {
    if (tab !== null && indexIn(pages, tab) < 0) selectSessionTab(pages[pages.length - 1].value);
  }, [tab, pages]);

  // A swipe ends on a page: select it once the scroll settles. A resize
  // (rotation, the drawer unhiding) re-pins the pager to the shown page.
  useEffect(() => {
    const pager = pagerEl;
    if (!pager) return;
    let idle: number | undefined;
    // WebViews before Chrome 114 have no scrollend; settle on a quiet scroll.
    const nativeScrollEnd: boolean = "onscrollend" in pager;
    const settle = () => {
      if (pager.clientWidth === 0) return;
      const at = Math.round(pager.scrollLeft / pager.clientWidth);
      const next = pagesRef.current[at]?.value;
      if (!next) return;
      mount(neighbours(pagesRef.current, next));
      if (next !== shownRef.current) {
        setShown(next);
        selectSessionTab(next);
      }
    };
    const onScroll = () => {
      if (pager.clientWidth === 0) return;
      const position = pager.scrollLeft / pager.clientWidth;
      // A programmatic jump already placed (and is springing) the indicator.
      if (Math.abs(position - placed.current) > 0.001) placePill(position);
      // Draw and start reading whatever page the finger is uncovering.
      const list = pagesRef.current;
      const reveal = list[position > indexIn(list, shownRef.current) ? Math.ceil(position) : Math.floor(position)]?.value;
      if (reveal) {
        mount([reveal]);
        goLive(reveal);
      }
      if (!nativeScrollEnd) {
        window.clearTimeout(idle);
        idle = window.setTimeout(settle, 120);
      }
    };
    const resize = new ResizeObserver(() => {
      if (pager.clientWidth > 0) jumpTo(shownRef.current);
    });
    resize.observe(pager);
    // The tabs only have a width once the drawer first shows.
    if (tabsRef.current) resize.observe(tabsRef.current);
    pager.addEventListener("scroll", onScroll, { passive: true });
    pager.addEventListener("scrollend", settle);
    return () => {
      window.clearTimeout(idle);
      resize.disconnect();
      pager.removeEventListener("scroll", onScroll);
      pager.removeEventListener("scrollend", settle);
    };
  }, [pagerEl, jumpTo, placePill, mount, goLive]);

  // A pushed screen over the chat owns every touch; so does the switcher.
  // Director's pages are there before its first message.
  const hasPages = isDirector || sessionPath !== null;
  const swipeOpen = hasPages && canSwipeIntoWorkspace;
  // With one plugin the Plugins page is that plugin's own: the title names it.
  const nearPage = pages[near];
  const title = nearPage?.value === "plugins" && workspacePlugins?.length === 1 ? workspacePlugins[0].name : nearPage?.label;

  return (
    <SidePanel
      side="right"
      size={isDirector ? DIRECTOR_SIZE : DRAWER_SIZE}
      keepMounted
      label={isDirector ? "Director" : "Workspace"}
      testId="workspace-drawer"
      open={open}
      onOpenChange={(next) => (next ? openWorkspace(first) : selectSessionTab("chat"))}
      swipeOpen={swipeOpen}
      push={screenRef}
    >
      <div className={cn("ws-scope group/ws flex min-h-0 flex-1 flex-col", isDirector && "director-desk")}>
      <div className={cn("flex shrink-0 items-center gap-2", isDirector ? "px-[var(--desk-gutter)] py-4" : "h-14 pl-4 pr-2")}>
        <div className="min-w-0 flex-1">
          {isDirector ? (
            <div className="mb-1 flex items-center gap-1.5 text-meta font-medium text-primary-text">
              <DirectorMark className="w-5" /> Director
            </div>
          ) : null}
          <h2 data-testid="workspace-title" className={cn("truncate font-semibold", isDirector ? "text-large-title tracking-tight" : "text-title")}>
            {title}
          </h2>
        </div>
        {isDirector && open && nearPage?.value === "rules" ? <Suspense fallback={null}><AddRule /></Suspense> : null}
        <Button
          aria-label={isDirector ? "Close" : "Close workspace"}
          data-testid="workspace-close"
          className={cn("text-muted-foreground", isDirector && "bg-foreground/5 ring-1 ring-inset ring-hairline")}
          onClick={() => selectSessionTab("chat")}
          size="icon"
          type="button"
          variant="ghost"
        >
          <XIcon className="size-[22px]" strokeWidth={1.9} aria-hidden />
        </Button>
      </div>
      <NoticeRoom below={isDirector ? "calc(env(safe-area-inset-top) + 5.25rem)" : "calc(env(safe-area-inset-top) + 3.5rem)"} />
      <LinkBanner className="mx-4 mb-2 shrink-0" />
      <div
        ref={pagerRef}
        data-testid="session-pager"
        data-session-pager=""
        className="ws-pager flex min-h-0 flex-1 snap-x snap-mandatory overflow-x-auto overflow-y-hidden overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {pages.map(({ value, label, Content }) => (
          <section
            key={`${sessionPath}:${value}`}
            id={`session-page-${value}`}
            role="tabpanel"
            aria-labelledby={`session-tab-${value}`}
            inert={value !== shown}
            data-testid={`workspace-tab-${value}`}
            className="flex min-h-0 w-full shrink-0 snap-start snap-always flex-col"
          >
            {hasPages && mounted.has(value) ? (
              <ScreenBoundary title={label} onBack={() => selectSessionTab("chat")} loading={null}>
                <Content sessionPath={sessionPath ?? ""} active={open && (value === shown || live.has(value))} focused={open && value === shown} />
              </ScreenBoundary>
            ) : null}
          </section>
        ))}
      </div>
      <WorkspaceTabs pages={pages} value={shown} tracking={tracking} suggested={suggested} jobs={jobs} listRef={tabsRef} pillRef={pillRef} />
      </div>
    </SidePanel>
  );
});

type Badge = { text: string; tone: "neutral" | "running" | "warning"; words: string } | null;

function badgeFor(tab: WorkspaceTab, tracking: SessionTracking, suggested: number, jobs: number): Badge {
  if (tab === "jobs" && jobs > 0) {
    return { text: String(jobs), tone: "neutral", words: `${jobs} on` };
  }
  if (tab === "rules" && suggested > 0) {
    return { text: String(suggested), tone: "warning", words: `${suggested} ${suggested === 1 ? "suggestion" : "suggestions"}` };
  }
  if (tab === "changes" && tracking.changes) {
    const n = tracking.changes.files;
    return { text: String(n), tone: "neutral", words: `${n} ${n === 1 ? "file" : "files"} changed` };
  }
  if (tab === "agents") {
    const { working, needsYou } = tracking.agents;
    if (working + needsYou === 0) return null;
    const parts = [working > 0 ? `${working} working` : "", needsYou > 0 ? `${needsYou} ${needsYou === 1 ? "needs" : "need"} you` : ""].filter(Boolean);
    return { text: String(working + needsYou), tone: needsYou > 0 ? "warning" : "running", words: parts.join(", ") };
  }
  if (tab === "tasks" && tracking.tasksLeft > 0) {
    return { text: String(tracking.tasksLeft), tone: "neutral", words: `${tracking.tasksDone} of ${tracking.tasksTotal} done` };
  }
  return null;
}

const BADGE_TONE = {
  neutral: "bg-surface-3 text-foreground",
  running: "bg-running text-background",
  warning: "bg-warning text-warning-foreground",
} as const;

/**
 * The workspace's bottom tab dock: one equal cell per page (five, six with
 * Plugins), an icon over a short label, so every tab is always in view and in
 * thumb reach. Counts are a small badge on the icon in the state's colour. The
 * selected indicator is one pill behind the icons that the pager slides
 * between cells; `--ws-count` sizes the cells, the pill and its scroll-driven
 * travel (styles.css .ws-pill).
 */
function WorkspaceTabs({
  pages,
  value,
  tracking,
  suggested,
  jobs,
  listRef,
  pillRef,
}: {
  pages: readonly Page[];
  value: WorkspaceTab;
  tracking: SessionTracking;
  /** Rules Director suggests and nobody has answered. */
  suggested: number;
  /** Jobs of Director's that are not paused. */
  jobs: number;
  listRef: RefObject<HTMLDivElement | null>;
  pillRef: RefObject<HTMLSpanElement | null>;
}): JSX.Element {
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const at = indexIn(pages, value);
    const target =
      event.key === "ArrowRight" ? (at + 1) % pages.length
      : event.key === "ArrowLeft" ? (at - 1 + pages.length) % pages.length
      : event.key === "Home" ? 0
      : event.key === "End" ? pages.length - 1
      : -1;
    if (target < 0) return;
    event.preventDefault();
    const next = pages[target].value;
    selectSessionTab(next);
    const list = event.currentTarget;
    requestAnimationFrame(() => list.querySelector<HTMLButtonElement>(`[data-value="${next}"]`)?.focus());
  };
  // Six cells at 390px are about 53px, a hair under "Changes" and "Terminal" at
  // meta size, which cut them to "Chang…" and "Termi…". The dock's side inset
  // halves and the labels tighten only then, so five cells look as before.
  const crowded = pages.length > 5;
  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={pages === DIRECTOR ? "Director sections" : "Workspace sections"}
      data-testid="workspace-tabs"
      onKeyDown={onKeyDown}
      style={{ "--ws-count": pages.length, "--ws-inset": crowded ? "0.25rem" : "0.5rem" } as CSSProperties}
      // Hidden while a field in the drawer has focus: the keyboard is up.
      className={cn(
        "relative grid shrink-0 grid-cols-[repeat(var(--ws-count),minmax(0,1fr))] px-[var(--ws-inset)] group-has-[:is(input,textarea):focus]/ws:hidden",
        pages === DIRECTOR ? "director-dock" : "border-t border-hairline bg-background/85 pb-1.5 pt-1.5 backdrop-blur-md",
      )}
    >
      <span
        aria-hidden
        data-testid="workspace-tab-bar"
        ref={pillRef}
        className="ws-pill pointer-events-none absolute left-[var(--ws-inset)] top-1.5 flex h-8 w-[calc((100%-2*var(--ws-inset))/var(--ws-count))] justify-center"
      >
        {/* A cell can be under 56px (six on a narrow phone): the pill shrinks rather than overlap its neighbours. */}
        <span className="h-full w-14 max-w-full rounded-full bg-surface-2/90 ring-1 ring-inset ring-border-subtle shadow-[inset_0_1px_0_oklch(1_0_0/0.08)]" />
      </span>
      {pages.map((t) => {
        const selected = t.value === value;
        const badge = badgeFor(t.value, tracking, suggested, jobs);
        return (
          <button
            key={t.value}
            type="button"
            role="tab"
            id={`session-tab-${t.value}`}
            aria-controls={`session-page-${t.value}`}
            aria-selected={selected}
            aria-label={`${t.label}${badge ? `, ${badge.words}` : ""}`}
            data-value={t.value}
            tabIndex={selected ? 0 : -1}
            onClick={() => {
              if (!selected) haptic("selection");
              selectSessionTab(t.value);
            }}
            className={cn(
              "press-bounce relative flex min-w-0 flex-col items-center gap-0.5 rounded-xl pb-1 text-meta font-medium outline-none transition-colors duration-[var(--dur-fast)] [-webkit-tap-highlight-color:transparent] focus-visible:outline-2 focus-visible:outline-ring",
              // The pager marks the cell nearest the finger (data-near) as it
              // moves; aria-selected follows once a page lands.
              "text-muted-foreground data-[near]:text-foreground",
            )}
          >
            <span className="relative grid h-8 w-14 max-w-full place-items-center">
              <t.Icon aria-hidden className="size-[21px]" strokeWidth={1.9} />
              {badge ? (
                <span
                  aria-hidden
                  data-testid={`tab-badge-${t.value}`}
                  data-tone={badge.tone}
                  className={cn(
                    "absolute -top-0.5 left-[calc(50%+0.375rem)] flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[0.6875rem] font-semibold leading-none tabular-nums ring-2 ring-background",
                    BADGE_TONE[badge.tone],
                  )}
                >
                  {badge.text}
                </span>
              ) : null}
            </span>
            <span className={cn("max-w-full truncate", crowded && "tracking-tight")}>{t.label}</span>
          </button>
        );
      })}
    </div>
  );
}
