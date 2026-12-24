import { memo, useId, useMemo } from "react";
import type { JSX, ReactNode } from "react";
import { MonitorIcon, PinIcon } from "lucide-react";

import { useAppearance } from "@/platform/appearance";
import { getOmpLocal } from "@/platform/local-mode";
import { cn } from "@/lib/utils";

import type { OmpSessionSummary } from "../../domain/protocol";
import { clockTime } from "../clock-time";
import { ROW_ACTIONS_HINT, useLongPress, useRowActionsTrigger } from "../hooks/use-long-press";
import { preloadChat } from "../chat-chunk";
import { warmTail } from "../../runtime/offline-cache";
import { useNow } from "../parts/duration";
import { activeTime, identityHint, markSeen, relativeTime, runningTime, sessionTitle } from "../session-format";
import { sessionLine } from "../session-line";
import { STATUS_LABEL } from "../session-status";
import { Chip } from "../ui/Chip";
import { StatusDot, StatusRing } from "../ui/Status";
import { PluginNodeView } from "../plugins/NodeView";
import { toPluginSession } from "../plugins/session-info";
import { usePluginKey } from "../plugins/use-plugin-host";
import { statusOn, type OtherComputer } from "./other-chats";

/**
 * Subtle left-to-right status gradient wash for active rows in the drawer,
 * grounded in ChatGPT 1.2026.328's deep tint palette (purple for working,
 * amber for needs-you, Codex blue for active desktop sessions). Idle and
 * unread rows stay flat so colour on screen always means live activity.
 */
function stateWash(state: string): string {
  if (state === "working") {
    return "bg-[linear-gradient(90deg,var(--working-wash)_0%,transparent_88%)]";
  }
  if (state === "needs-you") {
    return "bg-[linear-gradient(90deg,var(--needs-wash)_0%,transparent_88%)]";
  }
  return "";
}

/** Marks every case-insensitive occurrence of `query` in `text`. */
export function markMatches(text: string, query: string | undefined): ReactNode {
  const needle = query?.trim().toLowerCase();
  if (!needle) return text;
  const lower = text.toLowerCase();
  const out: ReactNode[] = [];
  let from = 0;
  for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, from)) {
    if (at > from) out.push(text.slice(from, at));
    out.push(
      <mark key={at} className="bg-transparent font-semibold text-foreground">
        {text.slice(at, at + needle.length)}
      </mark>,
    );
    from = at + needle.length;
  }
  if (out.length === 0) return text;
  if (from < text.length) out.push(text.slice(from));
  return out;
}

/** For how long the agent of a working chat has been at it. "Last active" was "now" for all of them. */
function RunningTime({ since }: { since: number }): JSX.Element {
  return <>{runningTime(since, useNow(true, 15_000))}</>;
}

/**
 * One conversation in the session drawer: a plain 48px title row on an inset
 * rounded pill, the open one filled. Live state is a trailing indicator, and a
 * chat with news says it in one line under its title (`session-line.ts`).
 * Holding the row asks the drawer for its actions menu, anchored on this row.
 * A chat of another computer opens on that computer's page, and has no actions
 * here: they are that page's to offer.
 */
export const DrawerSessionRow = memo(function DrawerSessionRow({
  session,
  awaiting,
  selected,
  pinned,
  ambiguousTitle,
  highlight,
  raised,
  elsewhere,
  computer,
  opening = false,
  onOpen,
  onActions,
}: {
  session: OmpSessionSummary;
  awaiting?: ReadonlySet<string>;
  selected: boolean;
  pinned: boolean;
  /** Another loaded session has the same title: show a short identity hint. */
  ambiguousTitle: boolean;
  /** Active search query to mark inside the title. */
  highlight?: string;
  /** This row's actions menu is open: it lifts above the scrim instead of dimming with it. */
  raised: boolean;
  /** The other computer this chat is on. */
  elsewhere?: OtherComputer;
  /** Which computer the chat is on, where that needs saying. */
  computer?: string;
  /** The app is on its way to that computer. */
  opening?: boolean;
  onOpen: (session: OmpSessionSummary, elsewhere?: OtherComputer) => void;
  onActions: (session: OmpSessionSummary, row: HTMLElement) => void;
}): JSX.Element {
  const { sessionTime, sessionLine: showsLine } = useAppearance();
  const longPress = useLongPress();
  const rowMenu = useRowActionsTrigger(longPress, (row) => onActions(session, row));
  const hintId = useId();
  const state = statusOn(session, elsewhere, awaiting);
  const title = sessionTitle(session);
  const unlinkedDesktop = session.sessionState?.owner.kind === "foreign";
  const awaitingApproval = state === "needs-you" && Boolean(session.sessionState?.pendingApproval);
  const line = opening ? { text: `Opening on ${elsewhere?.name}…`, tone: "muted" as const, count: undefined } : sessionLine(session, state, !showsLine);
  const at = activeTime(session);
  const showsMeta = state !== "working" && state !== "needs-you";
  const pluginContext = useMemo(() => ({ session: toPluginSession(session) }), [session]);
  const pluginChips = usePluginKey("session.row", showsMeta && !elsewhere ? session.path : null, pluginContext);
  const hasPluginChips = showsMeta && pluginChips.views.length > 0;
  const rowButton = (
    <button
      type="button"
      data-testid="session-row"
      data-session-path={session.path}
      data-state={state}
      data-computer={elsewhere?.name}
      aria-current={selected ? "true" : undefined}
      aria-label={[title, computer ? `on ${computer}` : null, unlinkedDesktop ? "Desktop session not linked" : state === "idle" ? null : STATUS_LABEL[state], line?.text, line?.count].filter(Boolean).join(", ")}
      aria-haspopup={elsewhere ? undefined : "menu"}
      aria-describedby={elsewhere ? undefined : hintId}
      onContextMenu={elsewhere ? undefined : rowMenu.onContextMenu}
      onKeyDown={elsewhere ? undefined : rowMenu.onKeyDown}
      onPointerDown={(event) => {
        if (elsewhere) {
          getOmpLocal()?.expectChatOn?.(elsewhere.url, session.path);
          return;
        }
        preloadChat();
        warmTail(session.path);
        const row = hasPluginChips ? (event.currentTarget.parentElement ?? event.currentTarget) : event.currentTarget;
        longPress.onPointerDown(event, () => onActions(session, row));
      }}
      onPointerMove={longPress.onPointerMove}
      onPointerUp={longPress.onPointerUp}
      onPointerCancel={longPress.onPointerCancel}
      onPointerLeave={longPress.onPointerLeave}
      onClick={() => {
        if (longPress.shouldSuppressClick()) {
          longPress.consumeFired();
          return;
        }
        // Its own page marks it, once it shows it.
        if (!elsewhere) markSeen(session.path, session.revision);
        onOpen(session, elsewhere);
      }}
      className={
        hasPluginChips
          ? "min-w-0 flex-1 py-2 text-left outline-none after:absolute after:inset-0 after:rounded-[14px] after:content-[''] focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-ring"
          : cn(
              // ChatGPT NovaSidebar (t571.java): 46-48px single-line rows, 28px effective text inset
              // (mx-3.5 + px-3.5), borderless floating directly on smoked frosted glass.
              "pressable mx-3.5 flex min-h-[46px] w-[calc(100%-1.75rem)] items-center gap-3 rounded-[14px] px-3.5 py-2 text-left outline-none transition-colors duration-[var(--dur-fast)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
              selected ? "bg-foreground/[0.08]" : "active:bg-foreground/[0.07]",
              stateWash(state),
              raised && "relative z-20 bg-surface-2/90",
            )
      }
    >
      {elsewhere ? null : <span id={hintId} className="sr-only">{ROW_ACTIONS_HINT}</span>}
      <span className="flex min-w-0 flex-1 flex-col">
        <span
          data-testid="session-title"
          className={cn(
            "min-w-0 truncate text-[1rem] leading-[1.35] text-foreground/95",
            selected && "font-medium text-foreground",
          )}
        >
          {markMatches(title, highlight)}
        </span>
        {line ? (
          <span
            data-testid="session-line"
            className={cn(
              "flex min-w-0 text-meta",
              line.tone === "warning" ? "text-warning" : line.tone === "danger" ? "text-danger" : "text-muted-foreground",
            )}
          >
            <span className="min-w-0 truncate">{line.text}</span>
            {line.count ? <span className="shrink-0 whitespace-pre tabular-nums"> · {line.count}</span> : null}
          </span>
        ) : null}
      </span>
      {!hasPluginChips ? (
        <>
          {computer ? (
            <span data-testid="session-computer" className="max-w-[30%] shrink-0 truncate text-meta text-muted-foreground">{computer}</span>
          ) : null}
          {ambiguousTitle ? (
            <span data-testid="session-identity" title={session.path} className="shrink-0 text-meta text-muted-foreground">{identityHint(session)}</span>
          ) : null}
          {sessionTime !== "hidden" && at > 0 ? (
            <span data-testid="session-time" className="shrink-0 text-meta tabular-nums text-muted-foreground">
              {state === "working" && session.now ? <RunningTime since={session.now.turnStartedAt} /> : sessionTime === "clock" ? clockTime(at) : relativeTime(at)}
            </span>
          ) : null}
          {pinned ? <PinIcon aria-hidden data-testid="pin-glyph" className="size-3.5 shrink-0 text-muted-foreground" /> : null}
          {state === "working" ? (
            <span aria-hidden data-testid="running-ring" data-slot="session-status" data-state="working" className="inline-flex shrink-0 items-center justify-center">
              <StatusRing />
            </span>
          ) : awaitingApproval ? (
            <Chip tone="warning" testId="session-approval-chip">Approval</Chip>
          ) : unlinkedDesktop ? (
            <Chip tone="warning" testId="session-unlinked-chip">Unlinked</Chip>
          ) : state === "needs-you" ? (
            <span aria-hidden data-slot="session-status" data-state="needs-you" className="inline-flex shrink-0 items-center justify-center">
              <StatusDot tone="warning" size={8} />
            </span>
          ) : state === "unread" ? (
            <span aria-hidden data-slot="session-status" data-state="unread" className="inline-flex shrink-0 items-center justify-center">
              <StatusDot tone="unread" size={8} />
            </span>
          ) : state === "idle" ? null : (
            <MonitorIcon aria-hidden data-testid="session-on-computer" data-slot="session-status" data-state="on-computer" className="size-4 shrink-0 text-muted-foreground" />
          )}
        </>
      ) : null}
    </button>
  );
  if (!hasPluginChips) return rowButton;
  return (
    <div
      className={cn(
        "pressable relative mx-3.5 flex min-h-[46px] w-[calc(100%-1.75rem)] items-center gap-3 rounded-[14px] px-3.5 text-left transition-colors duration-[var(--dur-fast)]",
        selected ? "bg-foreground/[0.08]" : "active:bg-foreground/[0.07]",
        stateWash(state),
        raised && "z-20 bg-surface-2/90",
      )}
    >
      {rowButton}
      <span
        data-testid="plugin-row-badges"
        data-session={session.path}
        className="pointer-events-none relative z-10 flex max-w-[8rem] shrink-0 items-center gap-1 overflow-x-clip [&_[data-testid=plugin-chip]]:h-5 [&_[data-testid=plugin-chip]]:px-2 [&_button]:pointer-events-auto"
      >
        {pluginChips.views.map((entry) => (
          <span key={entry.pluginId} data-plugin={entry.pluginId} className="flex min-w-0 shrink items-center gap-1 overflow-x-clip">
            <PluginNodeView node={entry.view} onAction={(action, item) => pluginChips.onAction(entry.pluginId, action, item)} />
          </span>
        ))}
      </span>
      {ambiguousTitle ? (
        <span data-testid="session-identity" title={session.path} className="shrink-0 text-meta text-muted-foreground">{identityHint(session)}</span>
      ) : null}
      {sessionTime !== "hidden" && at > 0 ? (
        <span data-testid="session-time" className="shrink-0 text-meta tabular-nums text-muted-foreground">
          {sessionTime === "clock" ? clockTime(at) : relativeTime(at)}
        </span>
      ) : null}
      {pinned ? <PinIcon aria-hidden data-testid="pin-glyph" className="size-3.5 shrink-0 text-muted-foreground" /> : null}
      {state === "unread" ? (
        <span aria-hidden data-slot="session-status" data-state="unread" className="inline-flex shrink-0 items-center justify-center">
          <StatusDot tone="unread" size={8} />
        </span>
      ) : state === "idle" ? null : (
        <MonitorIcon aria-hidden data-testid="session-on-computer" data-slot="session-status" data-state="on-computer" className="size-4 shrink-0 text-muted-foreground" />
      )}
    </div>
  );
});
