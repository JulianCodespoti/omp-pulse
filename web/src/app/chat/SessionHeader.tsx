import {
  ActivityIcon,
  CopyIcon,
  EllipsisVerticalIcon,
  GaugeIcon,
  GlobeIcon,
  LayoutGridIcon,
  MenuIcon,
  MonitorIcon,
  MonitorOffIcon,
  PencilIcon,
  PictureInPicture2Icon,
  RefreshCwIcon,
  Share2Icon,
  SlidersHorizontalIcon,
  SparklesIcon,
  SquarePenIcon,
} from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { JSX, ReactNode } from "react";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuChoice,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

import { readPairingToken } from "../../platform/browser-storage";
import { ClipboardAttempt } from "../../platform/clipboard";
import type { OmpSessionSummary } from "../../domain/protocol";
import { DaemonApi } from "../../runtime/rpc-client";
import type { OmpSessionController } from "../../runtime/omp-session-controller";
import { startVisibleInterval } from "../../runtime/visible-interval";
import { contextWindowFor, parsePassiveSessionModel, rememberContextWindows, selectSessionTurn, type ConnectionState, type OmpStoreApi } from "../../runtime/omp-store";
import { ContextChip, ModelChip } from "../composer/ComposerChips";
import { useBackLayer } from "../back-layer";
import { openSwitcher } from "../nav/panels";
import { useInbox } from "../inbox/use-inbox";
import { unreadForChat } from "../../domain/notification-inbox";
import { NeedsYouDot } from "../sessions/NeedsYouDot";
import { shareConversation } from "../share-conversation";
import { showToast } from "../Notices";
import { sessionTitle } from "../session-format";
import { useStoreValue } from "../store-hooks";
import { PluginMenuItems } from "../plugins/PluginMenuItems";
import { toPluginSession } from "../plugins/session-info";
import { usePluginKey } from "../plugins/use-plugin-host";
import type { SessionTracking } from "./session-tracking";
import { stopWatching, useWatchedChat, watchChat, WATCH_TOAST } from "./watched-chat";
import { ContextMeter, formatTokens } from "../ui/ContextMeter";

/** Models whose window was already requested this run: one catalogue call each. */
const askedWindows = new Set<string>();
let askedWindowsToken: string | null = null;

function syncAskedWindowsScope(): void {
  const token = readPairingToken() ?? "";
  if (askedWindowsToken !== null && askedWindowsToken !== token) {
    askedWindows.clear();
  }
  askedWindowsToken = token;
}

// Subscribe here rather than recomputing the whole header for inbox polls.
function ActivityDot({ controller, path }: { controller: OmpSessionController; path: string | null }) {
  const { visible } = useInbox(controller);
  const failed = useStoreValue(controller.getStore(), state => state.extensionFeedback.notices.some(n => n.severity === "error"));
  if (!failed && !unreadForChat(visible, path).length) return null;
  return <span className="absolute right-2 top-2 size-2 rounded-full bg-dot-warning ring-2 ring-surface-2" aria-hidden />;
}

export interface SessionHeaderProps {
  sessionPath: string | null;
  store: OmpStoreApi;
  /** This chat's resolved summary (listed row, else its own fetched row); null while unknown. */
  summary?: OmpSessionSummary | null;
  connection: ConnectionState;
  /** Lets the ≡ button show when another chat needs you. */
  controller?: OmpSessionController;
  onRename: () => void;
  onOpenModelPicker: () => void;
  onOpenSessionSettings: () => void;
  /** Ask the computer to open this session or show its existing tab. */
  onOpenOnComputer?: () => void;
  /** The open request has not settled in this visit. */
  openOnComputerDisabled?: boolean;
  /** Present only while this session is verified in a pane on your computer. */
  onCloseOnComputer?: () => void;
  closeOnComputerDisabled?: boolean;
  onReload: () => void;
  onOpenActivity?: () => void;
  linkStatus?: ReactNode;
  /** Open the zero-cost Context Breakdown & Clear sheet. */
  onOpenContext?: () => void;
  /** Open the authenticated localhost dev-server preview sheet. */
  onOpenPreview?: () => void;
  /** Model label for the sheet's Model row ("Opus 5.5 · high"); empty while unknown. */
  modelLabel?: string;
  /** Context window fill, 0-100; null while unknown. */
  contextPercent?: number | null;
  contextTokens?: number;
  contextWindow?: number;
  /** Whole-session spend, formatted ("$4.76"); null while unknown. */
  cost?: string | null;
  onOpenUsage?: () => void;
  /** Badges on the workspace button; absent hides the button. */
  tracking?: SessionTracking;
  onOpenWorkspace?: () => void;
  onNewChat: () => void;
  /** The folder this chat runs in, also shown in the menu beneath the title. */
  project?: string | null;
  /** Optional goal and plan rows under the header. */
  children?: ReactNode;
}

/** The title and folder give way to the model once known, but remain in the
 * session menu. Keep space for the context gauge even on narrow screens. */
export function SessionHeader({
  sessionPath,
  store,
  summary: summaryProp = null,
  connection,
  controller,
  onRename,
  onOpenModelPicker,
  onOpenSessionSettings,
  onOpenOnComputer,
  openOnComputerDisabled,
  onCloseOnComputer,
  closeOnComputerDisabled,
  onReload,
  onOpenActivity,
  linkStatus,
  onOpenContext,
  onOpenPreview,
  modelLabel = "",
  contextPercent = null,
  contextTokens,
  contextWindow,
  cost = null,
  onOpenUsage,
  tracking,
  onOpenWorkspace,
  onNewChat,
  project,
  children,
}: SessionHeaderProps): JSX.Element {
  // Read from the store, not a prop snapshot: a rename seen in the transcript
  // patches the listing row and the title follows at once.
  const listedSummary = useStoreValue(store, (s) => s.sessions.find((row) => row.path === sessionPath) ?? null);
  const working = useStoreValue(store, (s) => selectSessionTurn(s, sessionPath ?? "") === "running");
  // A chat missing from the listing (an old or filtered session) still has
  // its own fetched row from the chat screen; the listing row wins when both
  // exist because it is the one patched live.
  const summary = listedSummary ?? summaryProp;
  // Before the listing arrives (a deep-linked or notification boot) the title
  // comes from the session's own state, else the line stays empty: a generic
  // word in the title slot reads as the conversation's name.
  const [peekedName, setPeekedName] = useState<{ path: string; name: string } | null>(null);
  const title = summary ? sessionTitle(summary) : peekedName?.path === sessionPath ? peekedName.name : "";

  const [actionsOpen, setActionsOpen] = useState(false);
  // Retained only while the menu is open, and only for a conversation we have a row for.
  const pluginContext = useMemo(() => (summary ? { session: toPluginSession(summary) } : null), [summary]);
  const pluginMenu = usePluginKey("session.menu", actionsOpen && summary ? summary.path : null, pluginContext);
  const [pathCopy] = useState(() => new ClipboardAttempt());
  useLayoutEffect(() => () => pathCopy.cancel(), [pathCopy, sessionPath]);

  useEffect(() => {
    if (!sessionPath) return;
    const owner = controller;
    let cancelled = false;
    const path = sessionPath;
    async function fetchState(): Promise<void> {
      try {
        // Passive peek never boots a child just because the phone viewed a chat.
        const before = store.getState().sessionModel;
        const state = owner ? await owner.peekSessionState(path)
          : await new DaemonApi(readPairingToken()).getState(path, { peek: true });
        if (cancelled || store.getState().sessionPath !== path) return;
        const name = typeof state.sessionName === "string" ? state.sessionName.trim() : "";
        if (name) setPeekedName({ path, name });
        const current = store.getState();
        if (current.sessionModel === before) current.setSessionModel(
          parsePassiveSessionModel(state, before, current.sessionModelProvenance),
          state.source === "file" ? "file" : "live",
        );
      } catch {
        // Offline or owned by your computer: preserve the last known model.
      }
    }
    // The live socket seeds the model. Only deep links without a listing
    // need the extra name lookup. Reconnect churn must not restart polling.
    if (!owner || !summary) void fetchState();
    const stopPolling = startVisibleInterval(() => void fetchState(), 30_000);
    const onVisible = () => { if (document.visibilityState === "visible") void fetchState(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      stopPolling();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [sessionPath, controller, store, !!summary]);

  // An idle session's state names its model but not the window, and the window
  // is what turns a turn's prompt size into a percentage. Ask the catalogue
  // once per model per app run (the answer is cached across runs).
  const windowKnown = useStoreValue(store, (state) => state.sessionModel?.contextWindow !== undefined || contextWindowFor(state.sessionModel?.model) !== undefined);
  const modelName = useStoreValue(store, (state) => state.sessionModel?.model);
  useEffect(() => {
    syncAskedWindowsScope();
    if (!sessionPath || !modelName || windowKnown || connection !== "open" || askedWindows.has(modelName)) return;
    askedWindows.add(modelName);
    const path = sessionPath;
    new DaemonApi(readPairingToken())
      .getAvailableModels(path)
      .then((models) => {
        rememberContextWindows(models);
        const learned = contextWindowFor(modelName);
        const current = store.getState();
        // A late catalogue must not replace a newer window or attach the old
        // model's window to the model the reader selected while it was pending.
        if (learned !== undefined && current.sessionPath === path && current.sessionModel?.model === modelName && current.sessionModel.contextWindow === undefined) {
          current.setSessionModel({ contextWindow: learned });
        }
      })
      .catch(() => askedWindows.delete(modelName));
  }, [sessionPath, modelName, windowKnown, connection, store]);

  // Base UI closes the menu itself when an item is chosen; Back and Escape
  // close it before the chat behind it leaves.
  useBackLayer(actionsOpen, { onBack: () => setActionsOpen(false) });

  const copyPath = async (): Promise<void> => {
    if (!sessionPath || pathCopy.busy) return;
    const copied = await pathCopy.run(sessionPath);
    // null: superseded by a newer attempt or a session switch.
    if (copied === null || store.getState().sessionPath !== sessionPath) return;
    showToast(copied ? "Copied path" : "Couldn’t copy the path.", copied ? "success" : "warn");
  };

  const needsYouHint = useId();
  const fallbackModel = typeof summary?.model === "string" ? summary.model : null;
  const hasModel = !!(modelName ?? fallbackModel);
  const percent = contextPercent === null ? null : Math.round(contextPercent);
  const usageWords = [
    percent !== null ? `context ${percent}% used` : null,
    cost ? `${cost} spent` : null,
  ].filter(Boolean).join(", ");
  const badge = tracking ? workspaceBadge(tracking) : null;
  const topFadeRef = useRef<HTMLDivElement>(null);

  // ChatGPT uu60.java scroll-reactive top elevatedContentGradient: stays
  // invisible at scrollTop === 0 so the header floats over pure open canvas,
  // then fades smoothly in over the first 22px of scroll to shield the title.
  useEffect(() => {
    const fade = topFadeRef.current;
    const scroller = fade?.closest("main")?.querySelector<HTMLElement>(".chat-scroll") ?? document.querySelector<HTMLElement>(".chat-scroll");
    if (!fade || !scroller) return;
    const update = () => {
      const alpha = Math.min(1, Math.max(0, (scroller.scrollTop * 2) / 44));
      fade.style.opacity = String(alpha);
    };
    update();
    scroller.addEventListener("scroll", update, { passive: true });
    return () => scroller.removeEventListener("scroll", update);
  }, [sessionPath]);

  // The scroll fade already separates the icons from the transcript. Keep
  // each 44px target without drawing another surface around the whole group.
  const headerButton = "pointer-events-auto relative size-[44px] shrink-0 rounded-full text-foreground transition-transform duration-[var(--dur-fast)] active:scale-[0.94] after:absolute after:inset-0 after:content-[''] motion-reduce:transition-none";

  return (
    // Leave the spaces between controls available for scrolling the transcript.
    <div className="pointer-events-none absolute inset-x-0 top-0 z-sticky pt-[env(safe-area-inset-top)]">
      {working ? (
        <div
          aria-hidden
          data-testid="header-working-edge"
          className="turn-shimmer absolute inset-x-0 top-[env(safe-area-inset-top)] h-[2px]"
        />
      ) : null}
      {/* ChatGPT's scroll-reactive top fade (uu60.java): invisible at scrollTop 0,
          then opaque under the header row and clearing over the 32px below it so
          scrolled transcript text dissolves smoothly beneath the title. */}
      <div
        ref={topFadeRef}
        aria-hidden
        className="absolute inset-x-0 top-0 -z-10 h-[calc(env(safe-area-inset-top)+5.5rem)] bg-background transition-opacity duration-[var(--dur-fast)] motion-reduce:transition-none"
        style={{ maskImage: "linear-gradient(to top, #0000 0%, #0000001a 8%, #00000066 16%, #000000d9 28%, #000 36%, #000 100%)" }}
      />
      <header className="relative flex h-14 items-center justify-between gap-1 pl-[max(0.5rem,env(safe-area-inset-left))] pr-[max(0.5rem,env(safe-area-inset-right))]">
        <Button
          aria-label="Open sessions"
          aria-describedby={needsYouHint}
          data-testid="session-back"
          className={headerButton}
          onClick={openSwitcher}
          size="icon"
          type="button"
          variant="ghost"
        >
          <MenuIcon className="size-[22px]" strokeWidth={1.9} aria-hidden />
          {controller ? <NeedsYouDot controller={controller} currentPath={sessionPath} hintId={needsYouHint} /> : null}
        </Button>
        {/* Keep the document heading stable when the model arrives. The menu
            names both the chat and folder even on a narrow phone. */}
        {linkStatus ? <div className="pointer-events-auto min-w-0 flex-1">{linkStatus}</div> : null}
        <h1 data-testid="chat-heading" className={hasModel || linkStatus ? "sr-only" : "min-w-0 flex-1 px-1 text-center"}>
          <span key={title || "empty"} className={cn("block truncate text-ui font-semibold text-foreground", title && "step-crossfade")}>
            {title || (
              <>
                {/* A blank line keeps the title's height; "Chat" read as the conversation's name. */}
                <span aria-hidden>&nbsp;</span>
                <span className="sr-only">Conversation</span>
              </>
            )}
          </span>
          {project ? <span data-testid="chat-heading-project" className="mt-0.5 block truncate text-meta font-normal text-muted-foreground">{project}</span> : null}
        </h1>
        {hasModel && !linkStatus ? (
          <div className="flex min-w-0 flex-1 justify-center">
            <ModelChip store={store} sessionPath={sessionPath} fallbackModel={fallbackModel} onOpenModelPicker={onOpenModelPicker} />
          </div>
        ) : null}
        <div className="pointer-events-auto flex shrink-0 items-center">
          {!linkStatus ? <ContextChip percent={percent} onOpen={onOpenUsage} /> : null}
          {onOpenWorkspace ? (
            <Button
              aria-label={`Workspace: agents, tasks, changes, files and terminal${badge ? `, ${badge.words}` : ""}`}
              data-testid="open-workspace"
              className={headerButton}
              onClick={onOpenWorkspace}
              size="icon"
              type="button"
              variant="ghost"
            >
              <LayoutGridIcon className="size-5" strokeWidth={1.9} aria-hidden />
              {badge ? (
                <span
                  aria-hidden
                  data-testid="workspace-badge"
                  data-tone={badge.tone}
                  className={cn(
                    "absolute right-1 top-1 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[0.6875rem] font-semibold leading-none tabular-nums ring-1 ring-background/85",
                    BADGE_TONE[badge.tone],
                  )}
                >
                  {badge.text}
                </span>
              ) : null}
            </Button>
          ) : null}
          <Button aria-label="New chat" data-testid="session-new-chat" className={cn(headerButton, "max-[380px]:hidden")} onClick={onNewChat} size="icon" type="button" variant="ghost">
            <SquarePenIcon className="size-5" strokeWidth={1.9} aria-hidden />
          </Button>
          <DropdownMenu open={actionsOpen} onOpenChange={setActionsOpen}>
            <DropdownMenuTrigger
              render={
                <Button
                  data-testid="session-actions"
                  title={title || undefined}
                  aria-label={`Session actions${usageWords ? `, ${usageWords}` : ""}`}
                  className={headerButton}
                  size="icon"
                  type="button"
                  variant="ghost"
                >
                  <EllipsisVerticalIcon className="size-5" strokeWidth={1.9} aria-hidden />
                  {controller && onOpenActivity ? <ActivityDot controller={controller} path={sessionPath} /> : null}
                </Button>
              }
            />
            {/* testid kept from the old sheet: suites scope their row lookups to it. */}
            <DropdownMenuContent
              align="end"
              sideOffset={8}
              data-testid="session-actions-sheet"
            >
              {title || project ? (
                <div className="max-w-64 px-3 py-2 text-ui font-medium">
                  <div className="line-clamp-2 break-words">{title}</div>
                  {project ? <div className="truncate text-meta font-normal text-muted-foreground">{project}</div> : null}
                </div>
              ) : null}
              <div className="min-[380px]:hidden">
                <DropdownMenuChoice data-testid="session-menu-new-chat" onClick={onNewChat} icon={<SquarePenIcon />} title="New chat" />
              </div>
              {/* One vocabulary with the session list's action sheet and the drawer's row menu: same words, same relative order. */}
              <DropdownMenuChoice data-testid="session-model" disabled={!sessionPath} onClick={onOpenModelPicker} icon={<SparklesIcon />} title="Model & thinking" subtitle={modelLabel || "Choose a model"} />
              {/* Usage shows the numbers (context, spend, limits); Session settings holds the controls. */}
              {onOpenUsage ? (
                <DropdownMenuChoice
                  data-testid="session-usage"
                  onClick={onOpenUsage}
                  icon={<GaugeIcon />}
                  title="Usage"
                  subtitle={percent !== null || cost ? (
                    <span className="flex min-w-0 items-center gap-2">
                      {percent !== null ? <ContextMeter percent={percent} size="row" showLabel={false} /> : null}
                      <span className="truncate tabular-nums">
                        {[
                          percent !== null
                            ? contextTokens !== undefined && contextWindow !== undefined
                              ? `${formatTokens(contextTokens)} of ${formatTokens(contextWindow)} context`
                              : `${percent}% context`
                            : null,
                          cost,
                        ].filter(Boolean).join(" · ")}
                      </span>
                    </span>
                  ) : undefined}
                />
              ) : null}
              {onOpenActivity ? <DropdownMenuChoice data-testid="session-activity" onClick={onOpenActivity} icon={<ActivityIcon />} title="Activity" subtitle={summary?.linkOutdated ? "Restart omp to finish a Pulse update" : "Notifications and extension updates"} /> : null}
              <DropdownMenuChoice data-testid="session-settings" disabled={!sessionPath} onClick={onOpenSessionSettings} icon={<SlidersHorizontalIcon />} title="Session settings" />
              <DropdownMenuSeparator className="my-1.5" />
              <DropdownMenuChoice data-testid="session-rename" disabled={!sessionPath} onClick={onRename} icon={<PencilIcon />} title="Rename" />
              {sessionPath ? <WatchMenuItem path={sessionPath} /> : null}
              {onOpenOnComputer ? <DropdownMenuChoice data-testid="session-open-on-computer" disabled={openOnComputerDisabled} onClick={onOpenOnComputer} icon={<MonitorIcon />} title={onCloseOnComputer ? "Show on computer" : "Open on computer"} /> : null}
              {onCloseOnComputer ? <DropdownMenuChoice data-testid="session-close-on-computer" disabled={closeOnComputerDisabled} onClick={onCloseOnComputer} icon={<MonitorOffIcon />} title="Close on computer" /> : null}
              <DropdownMenuChoice data-testid="session-copy-path" disabled={!sessionPath} onClick={copyPath} icon={<CopyIcon />} title="Copy path" />
              <DropdownMenuChoice data-testid="session-share" disabled={!sessionPath} onClick={() => void shareConversation(store.getState().messages, title || "Conversation")} icon={<Share2Icon />} title="Share conversation" />
              {onOpenContext ? (
                <DropdownMenuChoice data-testid="session-context" onClick={onOpenContext} icon={<GaugeIcon />} title="Context breakdown…" />
              ) : null}
              {onOpenPreview ? (
                <DropdownMenuChoice data-testid="session-preview" onClick={onOpenPreview} icon={<GlobeIcon />} title="Preview localhost…" />
              ) : null}
              <DropdownMenuChoice data-testid="session-reload" onClick={onReload} icon={<RefreshCwIcon />} title="Reload" />
              <PluginMenuItems variant="dropdown" views={pluginMenu.views} onAction={pluginMenu.onAction} onClose={() => setActionsOpen(false)} />
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </header>
      <div className="pointer-events-auto flex items-center bg-background px-2 empty:hidden">{children}</div>
    </div>
  );
}

/** Its own subscriber, so the header does not redraw for a card it never shows. */
function WatchMenuItem({ path }: { path: string }) {
  const watching = useWatchedChat()?.path === path;
  return (
    <DropdownMenuChoice
      data-testid="session-watch"
      icon={<PictureInPicture2Icon />}
      title={watching ? "Stop watching" : "Watch"}
      subtitle={watching ? undefined : "Stays live in the corner of your other chats"}
      onClick={() => {
        if (watching) { stopWatching(); return; }
        watchChat(path);
        // Nothing shows here: the card belongs to the other chats.
        showToast("Watching. Open another chat and this one stays in the corner.", "info", undefined, { group: WATCH_TOAST });
      }}
    />
  );
}

type Badge = { text: string; tone: "neutral" | "running" | "warning"; words: string };

const BADGE_TONE = {
  neutral: "bg-surface-3 text-foreground",
  running: "bg-running text-background",
  warning: "bg-warning text-warning-foreground",
} as const;

/** The one number on the workspace button: what needs you, else what is working, else what is left. */
function workspaceBadge(tracking: SessionTracking): Badge | null {
  const { working, needsYou } = tracking.agents;
  if (needsYou > 0) return { text: String(needsYou), tone: "warning", words: `${needsYou} ${needsYou === 1 ? "agent needs" : "agents need"} you` };
  if (working > 0) return { text: String(working), tone: "running", words: `${working} ${working === 1 ? "agent" : "agents"} working` };
  if (tracking.tasksLeft > 0) return { text: String(tracking.tasksLeft), tone: "neutral", words: `${tracking.tasksDone} of ${tracking.tasksTotal} tasks done` };
  return null;
}
