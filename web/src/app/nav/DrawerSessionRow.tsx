import { memo, useId, useMemo } from "react";
import type { JSX, ReactNode } from "react";
import type { DirectorDraft } from "../director/knowledge";
import { replyPreview } from "../reply-ready";
import { ChatDetail, changeLabel } from "./ChatDetail";
import { chatIcons, drawerIcon, type IconName } from "./chat-icons";
import { difference, fingerprint, type Checkpoint } from "./control-room";
import { ChevronDownIcon, MonitorIcon, PinIcon } from "lucide-react";

import { useAppearance } from "@/platform/appearance";
import type { SendNote } from "../../platform/chat-directory";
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
import { STATUS_LABEL, type SessionState } from "../session-status";
import { Chip } from "../ui/Chip";
import { StatusDot } from "../ui/Status";
import { PluginNodeView } from "../plugins/NodeView";
import { toPluginSession } from "../plugins/session-info";
import { usePluginKey } from "../plugins/use-plugin-host";
import { chatKey, type OtherComputer } from "./other-chats";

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
 * One conversation in the session drawer: a plain 48px title row, the open one
 * filled. Live state is a trailing indicator, and a
 * chat with news says it in one line under its title (`session-line.ts`).
 * Holding the row asks the drawer for its actions menu, anchored on this row.
 * A chat of another computer opens on that computer's page, and has no actions
 * here: they are that page's to offer.
 */
export const DrawerSessionRow = memo(function DrawerSessionRow({
  session,
  workedHere,
  send,
  state,
  selected,
  pinned,
  ambiguousTitle,
  highlight,
  raised,
  elsewhere,
  computer,
  pending = false,
  opening = false,
  draft,
  icon,
  before,
  expanded,
  inspect,
  onOpen,
  onActions,
}: {
  session: OmpSessionSummary;
  workedHere: boolean;
  send?: SendNote;
  state: SessionState;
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
  pending?: boolean;
  draft?: DirectorDraft;
  icon?: IconName;
  before?: Checkpoint;
  expanded?: boolean;
  inspect?: (key: string, before?: Checkpoint) => void;
  onOpen: (session: OmpSessionSummary, elsewhere?: OtherComputer) => void;
  onActions: (session: OmpSessionSummary, row: HTMLElement) => void;
}): JSX.Element {
  const { sessionTime, sessionLine: showsLine } = useAppearance();
  const longPress = useLongPress();
  const rowMenu = useRowActionsTrigger(longPress, (row) => onActions(session, row));
  const hintId = useId();
  const panelId = useId();
  const title = sessionTitle(session);
  const unlinkedDesktop = session.sessionState?.owner.kind === "foreign";
  const awaitingApproval = state === "needs-you" && Boolean(session.sessionState?.pendingApproval);
  const id = fingerprint(elsewhere ? new URL(elsewhere.url).origin : window.location.origin, session.path);
  const glyph = icon ?? drawerIcon({ id, row: session });
  const [Icon] = chatIcons[glyph];
  const change = difference(session, state, before);
  const assistant = session.snippet?.role === "assistant" && (session.snippet.text || session.snippet.gist);
  const canInspect = inspect && (draft || showsLine && (assistant || state === "working" || state === "needs-you" || change === "stopped" || change === "ended" || change === "stale"));
  const showing = !!(canInspect && expanded);
  const label = showsLine && !opening && before && change !== "first" && change !== "stale" && change !== "stopped" ? changeLabel(change, state) : null;
  // The Working heading already says what a generic "Thinking…" line would.
  // Leave the full step and previous reply in the disclosure, not on every row.
  const routine = state === "working" && !session.now?.todo && !session.now?.step && !send && !opening && change !== "stale";
  const hasResult = state === "unread" && change === "reply";
  const keepGist = workedHere && session.snippet?.gist;
  const brief = !send && showsLine && canInspect && assistant && hasResult && !keepGist && !expanded && !opening ? replyPreview(assistant) : "";
  const line = opening ? { text: `Opening on ${elsewhere?.name}…`, tone: "muted" as const, count: undefined }
    : send ? sessionLine(session, state, !showsLine, send)
    : change === "stale" ? { text: "Checking for updates", tone: "muted", count: undefined }
    : change === "stopped" ? { text: "Stopped early", tone: "danger", count: undefined }
    : sessionLine(session, state, !showsLine);
  const at = activeTime(session);
  const showsMeta = state !== "working" && state !== "needs-you";
  const pluginContext = useMemo(() => ({ session: toPluginSession(session) }), [session]);
  const pluginChips = usePluginKey("session.row", showsMeta && !elsewhere ? session.path : null, pluginContext);
  const hasPluginChips = showsMeta && pluginChips.views.length > 0;
  // Search mixes running and idle results instead of grouping by state.
  const showRunning = state === "working" && !!highlight;
  const hasMeta = ambiguousTitle || (sessionTime !== "hidden" && at > 0) || pinned || computer ||
    showRunning || (state !== "working" && (state !== "idle" || unlinkedDesktop));
  const rowStyle = cn(
    "pressable flex min-h-12 min-w-0 flex-1 items-center gap-3 rounded-xl pl-3.5 text-left",
    canInspect ? "pr-1" : "pr-3.5",
    !selected && "active:bg-foreground/[0.07]",
    raised && "relative z-20 bg-surface-2/90",
  );
  const rowButton = (
    <button
      type="button"
      data-testid="session-row"
      data-session-path={session.path}
      data-chat-icon={glyph}
      data-state={state}
      data-change={canInspect ? change : undefined}
      data-computer={elsewhere?.name}
      aria-busy={pending}
      aria-current={selected ? "true" : undefined}
      aria-label={[title, computer ? `on ${computer}` : null, unlinkedDesktop ? "Desktop chat not linked" : state === "idle" ? null : STATUS_LABEL[state], label, brief || line?.text, line?.count].filter(Boolean).join(", ")}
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
        warmTail(session.path, undefined, session.activeAt);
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
          ? "flex min-w-0 flex-1 items-center gap-3 py-2 text-left outline-none after:absolute after:inset-0 after:rounded-xl after:content-[''] focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-ring"
          : cn(rowStyle, "py-2 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring")
      }
    >
      {elsewhere ? null : <span id={hintId} className="sr-only">{ROW_ACTIONS_HINT}</span>}
      <Icon aria-hidden size={16} strokeWidth={1.7} className={cn("shrink-0", showing ? "text-primary-text" : "text-tertiary")} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span
          data-testid="session-title"
          className={cn(
            "min-w-0 text-row text-foreground",
            showing ? "font-medium [overflow-wrap:anywhere]" : "truncate",
            state === "unread" && "font-medium",
          )}
        >
          {markMatches(title, highlight)}
        </span>
        {(showing && !opening) || routine ? null : brief ? <span data-testid="session-line" className="truncate text-note text-muted-foreground">{label ? `${label} · ` : ""}{brief}</span> : line ? (
          <span
            data-testid="session-line"
            className={cn(
              "flex min-w-0 text-note",
              line.tone === "warning" ? "text-warning" : line.tone === "danger" ? "text-danger" : "text-tertiary",
            )}
          >
            <span className="min-w-0 truncate">{line.text}</span>
            {line.count ? <span className="shrink-0 whitespace-pre tabular-nums"> · {line.count}</span> : null}
          </span>
        ) : label && change !== "same" ? <span className="text-note text-tertiary">{label}</span> : null}
      </span>
      {!hasPluginChips && hasMeta ? (
        <span className="flex max-w-[42%] shrink-0 flex-col items-end gap-0.5 text-meta text-tertiary">
          <span className="flex max-w-full flex-wrap items-center justify-end gap-x-1.5">
            {ambiguousTitle ? (
              <span data-testid="session-identity" title={session.path} className="shrink-0 text-meta text-tertiary">{identityHint(session)}</span>
            ) : null}
            {sessionTime !== "hidden" && at > 0 ? (
              <span data-testid="session-time" className="shrink-0 text-meta tabular-nums text-tertiary">
                {state === "working" && session.now ? <RunningTime since={session.now.turnStartedAt} /> : sessionTime === "clock" ? clockTime(at) : relativeTime(at)}
              </span>
            ) : null}
            {pinned ? <PinIcon aria-hidden data-testid="pin-glyph" className="size-3.5 shrink-0 text-tertiary" /> : null}
            {state === "working" ? (
              showRunning ? <StatusDot tone="running" size={8} /> : null
            ) : awaitingApproval ? (
              <Chip tone="warning" testId="session-approval-chip">Approval</Chip>
            ) : unlinkedDesktop && state !== "needs-you" ? (
              <Chip tone="warning" testId="session-unlinked">Not linked</Chip>
            ) : state === "needs-you" ? (
              <span aria-hidden data-slot="session-status" data-state="needs-you" className="inline-flex shrink-0 items-center justify-center">
                <StatusDot tone="warning" size={8} />
              </span>
            ) : state === "unread" ? (
              <span aria-hidden data-slot="session-status" data-state="unread" className="inline-flex shrink-0 items-center justify-center">
                <StatusDot tone="unread" size={8} />
              </span>
            ) : state === "idle" ? null : (
              <MonitorIcon aria-hidden data-testid="session-on-computer" data-slot="session-status" data-state="on-computer" className="size-4 shrink-0 text-tertiary" strokeWidth={1.75} />
            )}
          </span>
          {computer ? <span data-testid="session-computer" title={computer} className="max-w-full truncate">{computer}</span> : null}
        </span>
      ) : null}
    </button>
  );
  const row = !hasPluginChips ? rowButton : (
    <div className={cn(rowStyle, "relative")}>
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
        <span data-testid="session-identity" title={session.path} className="shrink-0 text-meta text-tertiary">{identityHint(session)}</span>
      ) : null}
      {sessionTime !== "hidden" && at > 0 ? (
        <span data-testid="session-time" className="shrink-0 text-meta tabular-nums text-tertiary">
          {sessionTime === "clock" ? clockTime(at) : relativeTime(at)}
        </span>
      ) : null}
      {pinned ? <PinIcon aria-hidden data-testid="pin-glyph" className="size-3.5 shrink-0 text-tertiary" /> : null}
      {state === "unread" ? (
        <span aria-hidden data-slot="session-status" data-state="unread" className="inline-flex shrink-0 items-center justify-center">
          <StatusDot tone="unread" size={8} />
        </span>
      ) : state === "idle" ? null : (
        <MonitorIcon aria-hidden data-testid="session-on-computer" data-slot="session-status" data-state="on-computer" className="size-4 shrink-0 text-tertiary" strokeWidth={1.75} />
      )}
    </div>
  );
  return (
    <div data-slot="chat-entry" className={cn(
      "mx-3.5 mb-1 rounded-xl transition-colors duration-[var(--dur-fast)]",
      showing ? "bg-foreground/[0.055]" : selected && "bg-foreground/[0.08]",
      !showing && state === "needs-you" && "bg-[linear-gradient(90deg,color-mix(in_srgb,var(--needs-wash)_55%,transparent),transparent_76%)]",
      pending && "ring-1 ring-inset ring-primary-text bg-primary/10",
    )}>
      <div className="flex items-stretch">
        {row}
        {canInspect ? (
          <button type="button" aria-expanded={showing} aria-controls={showing ? panelId : undefined} aria-label={`${expanded ? "Collapse" : draft ? "Review draft for" : "Inspect"} ${title}${computer ? ` on ${computer}` : ""}`}
            data-testid="inspect-chat" data-session-path={session.path} onClick={() => inspect(chatKey(session, elsewhere), before)}
            className={cn("flex min-h-11 w-11 shrink-0 flex-col items-center justify-center rounded-xl outline-none hover:bg-foreground/5 active:bg-foreground/10 focus-visible:ring-2 focus-visible:ring-ring", draft || showing ? "text-primary-text" : "text-tertiary")}>
            {draft && !showing ? <span className="text-xs font-medium">Draft</span> : null}
            <ChevronDownIcon aria-hidden className={cn("size-4 motion-safe:transition-transform motion-safe:duration-150", showing && "rotate-180")} />
          </button>
        ) : null}
      </div>
      {showing ? <ChatDetail panelId={panelId} session={session} id={id} before={before} state={state} draft={draft} remote={!!elsewhere} /> : null}
    </div>
  );
});
