import { XIcon } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties, type JSX, type PointerEvent as ReactPointerEvent } from "react";

import { MAIN_TAB_BAR_HEIGHT } from "@/app/nav/MainTabBar";
import { dismissToasts } from "@/app/Notices";
import { useNow } from "@/app/parts/duration";
import { replyPreview } from "@/app/reply-ready";
import { activityDuration, activityText, relativeTime, sessionTitle } from "@/app/session-format";
import { sessionStatus } from "@/app/session-status";
import { useStoreValue } from "@/app/store-hooks";
import { StatusDot, StatusRing } from "@/app/ui/Status";
import type { OmpSessionSummary } from "@/domain/protocol";
import { cn } from "@/lib/utils";
import { readPairingToken } from "@/platform/browser-storage";
import { haptic } from "@/platform/haptic";
import type { OmpSessionController } from "@/runtime/omp-session-controller";
import { DaemonApi } from "@/runtime/rpc-client";
import { startVisibleInterval } from "@/runtime/visible-interval";
import { HiddenUnderPanels } from "./HiddenUnderPanels";
import { moveWatched, stopWatching, useWatchedChat, WATCH_TOAST, type Corner, type WatchedChat } from "./watched-chat";

/** A finger that travels less than this tapped the card; it did not drag it. */
const TAP_SLOP_PX = 8;
const UNLISTED_POLL_MS = 15_000;

// Clear of the header above, and below of the composer, whatever height it has grown to, and the tabs under it.
const PLACE: Record<Corner, string> = {
  "top-left": "left-3 top-[calc(env(safe-area-inset-top)+4rem)]",
  "top-right": "right-3 top-[calc(env(safe-area-inset-top)+4rem)]",
  "bottom-left": "left-3 bottom-[calc(var(--composer-height,7rem)+var(--kb,0px)+var(--watch-floor)+0.75rem)]",
  "bottom-right": "right-3 bottom-[calc(var(--composer-height,7rem)+var(--kb,0px)+var(--watch-floor)+0.75rem)]",
};

/**
 * One other chat, live in a corner of the chat being read: what its agent is
 * doing, for how long, its last words, and "Done" or "Needs you" when that is
 * the news. It adds no connection of its own: everything on it arrives on the
 * sessions socket every open chat already holds.
 */
export function WatchCard({ controller, currentPath, onOpen, aboveTabs }: {
  controller: OmpSessionController;
  currentPath: string | null;
  onOpen: (path: string) => void;
  /** The tab bar is showing, so the composer stands on it. */
  aboveTabs: boolean;
}): JSX.Element | null {
  const watched = useWatchedChat();
  if (!watched || watched.path === currentPath) return null;
  return <HiddenUnderPanels><Card key={watched.path} watched={watched} controller={controller} onOpen={onOpen} aboveTabs={aboveTabs} /></HiddenUnderPanels>;
}

/** The watched chat's row: the live listing's, or its own when it has dropped off the list's first page. */
function useWatchedRow(controller: OmpSessionController, path: string): OmpSessionSummary | null {
  const listed = useStoreValue(controller.getStore(), (state) => state.sessions.find((row) => row.path === path) ?? null);
  const loaded = useStoreValue(controller.getStore(), (state) => state.sessions.length > 0);
  const [own, setOwn] = useState<OmpSessionSummary | null>(null);
  useEffect(() => {
    // Kept for the moment a listing refresh leaves it out.
    if (listed) { setOwn(listed); return; }
    if (!loaded) return;
    let gone = false;
    const read = () => {
      new DaemonApi(readPairingToken()).sessionRow(path).then((row) => {
        if (gone) return;
        if (row) setOwn(row);
        // Deleted, or this phone now talks to another computer.
        else stopWatching();
      }, () => undefined);
    };
    read();
    const stop = startVisibleInterval(read, UNLISTED_POLL_MS, { tickOnShow: true });
    return () => { gone = true; stop(); };
  }, [listed, loaded, path]);
  return listed ?? own;
}

function news(row: OmpSessionSummary, now: number): { tone: "warning" | "running" | "danger" | "success"; text: string } {
  const status = sessionStatus(row);
  if (status === "needs-you") {
    return { tone: "warning", text: row.pendingAsk?.question ?? (row.sessionState?.pendingApproval ? "Needs approval to continue" : "Waiting for your answer") };
  }
  if (status === "working") {
    const since = row.now?.turnStartedAt;
    return { tone: "running", text: [activityText(row), since ? activityDuration(since, now) : ""].filter(Boolean).join(" · ") };
  }
  const ago = relativeTime(row.activeAt, now);
  const when = ago && ago !== "now" ? ` ${ago} ago` : "";
  if (row.interrupted || row.lastTurnOutcome === "failed" || row.lastTurnOutcome === "interrupted") return { tone: "danger", text: `Stopped early${when}` };
  return { tone: "success", text: `Done${when}` };
}

function Card({ watched, controller, onOpen, aboveTabs }: { watched: WatchedChat; controller: OmpSessionController; onOpen: (path: string) => void; aboveTabs: boolean }) {
  const row = useWatchedRow(controller, watched.path);
  const now = useNow(row !== null);
  const card = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const press = useRef<AbortController | null>(null);
  useEffect(() => () => press.current?.abort(), []);
  const listed = row !== null;
  useEffect(() => { if (listed) dismissToasts(WATCH_TOAST); }, [listed]);
  if (!row) return null;
  const { tone, text } = news(row, now);
  const words = replyPreview(row.snippet?.text);
  const title = sessionTitle(row);

  const place = (x: number, y: number, settle: boolean) => {
    const element = card.current;
    if (!element) return;
    element.style.transition = settle ? "transform 220ms var(--ease-smooth)" : "none";
    element.style.transform = x || y ? `translate(${x}px, ${y}px)` : "";
  };
  const down = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    drag.current = { x: event.clientX, y: event.clientY, moved: false };
    // Followed on the window: a quick mouse flick is off the card before its first move is reported.
    press.current?.abort();
    const { signal } = press.current = new AbortController();
    const { pointerId } = event;
    const end = (ended: PointerEvent) => {
      if (ended.pointerId !== pointerId) return;
      press.current?.abort();
      up();
    };
    window.addEventListener("pointermove", (moved) => { if (moved.pointerId === pointerId) move(moved); }, { signal });
    window.addEventListener("pointerup", end, { signal });
    window.addEventListener("pointercancel", end, { signal });
  };
  const move = (event: PointerEvent) => {
    const from = drag.current;
    if (!from) return;
    const [dx, dy] = [event.clientX - from.x, event.clientY - from.y];
    if (!from.moved) {
      if (Math.hypot(dx, dy) < TAP_SLOP_PX) return;
      from.moved = true;
      // Only a real drag takes the pointer: captured at once, a tap would never reach the buttons.
      card.current?.setPointerCapture(event.pointerId);
    }
    place(dx, dy, false);
  };
  const up = () => {
    const element = card.current;
    if (!drag.current?.moved || !element) { drag.current = null; return; }
    const before = element.getBoundingClientRect();
    const corner = `${before.top + before.height / 2 < window.innerHeight / 2 ? "top" : "bottom"}-${before.left + before.width / 2 < window.innerWidth / 2 ? "left" : "right"}` as Corner;
    if (corner !== watched.corner) haptic("selection");
    moveWatched(corner);
    // The new corner lands with the next render. Start from where the finger left the card and glide there.
    requestAnimationFrame(() => {
      place(0, 0, false);
      const home = element.getBoundingClientRect();
      place(before.left - home.left, before.top - home.top, false);
      void element.offsetWidth;
      place(0, 0, true);
    });
    // The click that ends a drag comes after this; it must not open the chat.
    setTimeout(() => { drag.current = null; }, 0);
  };
  return (
    <div
      ref={card}
      data-testid="watch-card"
      data-corner={watched.corner}
      data-tone={tone}
      role="group"
      aria-label={`Watching ${title}`}
      onPointerDown={down}
      onClickCapture={(event) => {
        if (!drag.current?.moved) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      className={cn(
        "fixed z-sticky w-[min(15rem,64vw)] touch-none select-none rounded-xl border bg-surface-2/95 shadow-[var(--shadow-float)] backdrop-blur-md motion-safe:animate-[fade-in_var(--dur-fast)_var(--ease-smooth)]",
        tone === "warning" ? "border-warning/50" : tone === "success" ? "border-success/40" : tone === "danger" ? "border-danger/40" : "border-hairline",
        PLACE[watched.corner],
      )}
      style={{ "--watch-floor": aboveTabs ? MAIN_TAB_BAR_HEIGHT : "0px" } as CSSProperties}
    >
      <button
        type="button"
        data-testid="watch-open"
        aria-label={`Open ${title}. ${text}`}
        onClick={() => { haptic("light"); onOpen(watched.path); }}
        className="block w-full rounded-xl py-2.5 pl-3 pr-10 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className="flex size-3 shrink-0 items-center justify-center">{tone === "running" ? <StatusRing /> : <StatusDot tone={tone} size={8} />}</span>
          <span className="min-w-0 truncate text-meta font-medium text-foreground">{title}</span>
        </span>
        <span className={cn("mt-1 line-clamp-2 text-meta tabular-nums", tone === "warning" ? "text-warning" : "text-muted-foreground")} data-testid="watch-status">{text}</span>
        {words && tone !== "warning" ? <span className="mt-1 line-clamp-3 text-meta text-foreground/85 [overflow-wrap:anywhere]" data-testid="watch-words">{words}</span> : null}
      </button>
      <button
        type="button"
        aria-label="Stop watching"
        data-testid="watch-stop"
        onClick={() => { haptic("selection"); stopWatching(); }}
        className="absolute right-0 top-0 flex size-11 items-center justify-center rounded-full text-muted-foreground outline-none active:bg-surface-3 focus-visible:ring-2 focus-visible:ring-ring"
      >
        <XIcon aria-hidden className="size-4" />
      </button>
    </div>
  );
}
