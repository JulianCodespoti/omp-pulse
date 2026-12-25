import {
  EllipsisVerticalIcon,
  InboxIcon,
  LayoutGridIcon,
  MenuIcon,
  MonitorIcon,
  MonitorOffIcon,
  PencilIcon,
  Share2Icon,
  SlidersHorizontalIcon,
  SquarePenIcon,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { JSX, ReactNode } from "react";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuChoice,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

import { readPairingToken } from "../../platform/browser-storage";
import type { OmpSessionSummary } from "../../domain/protocol";
import { DaemonApi } from "../../runtime/rpc-client";
import type { OmpSessionController } from "../../runtime/omp-session-controller";
import { contextWindowFor, rememberContextWindows, type ConnectionState, type OmpStoreApi } from "../../runtime/omp-store";
import { ContextChip } from "../composer/ComposerChips";
import { useBackLayer } from "../back-layer";
import { openSwitcher, openWorkspace } from "../nav/panels";
import { useInbox } from "../inbox/use-inbox";
import { unreadForChat } from "../../domain/notification-inbox";
import { NeedsYouDot } from "../sessions/NeedsYouDot";
import { shareConversation } from "../share-conversation";
import { sessionTitle } from "../session-format";
import { useStoreValue } from "../store-hooks";
import { PluginMenuItems } from "../plugins/PluginMenuItems";
import { toPluginSession } from "../plugins/session-info";
import { usePluginKey } from "../plugins/use-plugin-host";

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

// Its own subscriber, rather than recomputing the whole header for inbox polls.
function WhileActivityWaits({ controller, path, children }: { controller: OmpSessionController; path: string | null; children: ReactNode }) {
  const { visible } = useInbox(controller);
  const failed = useStoreValue(controller.getStore(), state => state.extensionFeedback.notices.some(n => n.severity === "error"));
  return failed || unreadForChat(visible, path).length ? children : null;
}

export interface SessionHeaderProps {
  sessionPath: string | null;
  store: OmpStoreApi;
  /** This chat's listing row; null while unknown. */
  summary?: OmpSessionSummary | null;
  connection: ConnectionState;
  /** Lets the ≡ button show when another chat needs you. */
  controller?: OmpSessionController;
  onRename: () => void;
  onOpenSessionSettings: () => void;
  /** Ask the computer to open this session or show its existing tab. */
  onOpenOnComputer?: () => void;
  /** The open request has not settled in this visit. */
  openOnComputerDisabled?: boolean;
  /** Present only while this session is verified in a pane on your computer. */
  onCloseOnComputer?: () => void;
  closeOnComputerDisabled?: boolean;
  onOpenActivity?: () => void;
  linkStatus?: ReactNode;
  /** Context window fill, 0-100; null while unknown. */
  contextPercent?: number | null;
  onOpenUsage?: () => void;
  onNewChat: () => void;
  /** The folder this chat runs in, beneath the title. */
  project?: string | null;
  /** Optional goal and plan rows under the header. */
  children?: ReactNode;
}

/** Four things: the chats, whose chat this is, how full its context is, and what can be done with it. */
export function SessionHeader({
  sessionPath,
  store,
  summary: summaryProp = null,
  connection,
  controller,
  onRename,
  onOpenSessionSettings,
  onOpenOnComputer,
  openOnComputerDisabled,
  onCloseOnComputer,
  closeOnComputerDisabled,
  onOpenActivity,
  linkStatus,
  contextPercent = null,
  onOpenUsage,
  onNewChat,
  project,
  children,
}: SessionHeaderProps): JSX.Element {
  // Read from the store, not a prop snapshot: a rename seen in the transcript
  // patches the listing row and the title follows at once.
  const listedSummary = useStoreValue(store, (s) => s.sessions.find((row) => row.path === sessionPath) ?? null);
  // The listing row wins over the prop: it is the one patched live.
  const summary = listedSummary ?? summaryProp;
  // Before the listing arrives (a deep-linked or notification boot) the title
  // comes from the session's own state, else the line stays empty: a generic
  // word in the title slot reads as the conversation's name.
  const ownName = useStoreValue(store, (s) => s.sessionPath === sessionPath ? s.sessionName : null);
  const title = summary ? sessionTitle(summary) : ownName ?? "";

  const [actionsOpen, setActionsOpen] = useState(false);
  // Retained only while the menu is open, and only for a conversation we have a row for.
  const pluginContext = useMemo(() => (summary ? { session: toPluginSession(summary) } : null), [summary]);
  const pluginMenu = usePluginKey("session.menu", actionsOpen && summary ? summary.path : null, pluginContext);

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

  const needsYouHint = useId();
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
      {/* ChatGPT's scroll-reactive top fade (uu60.java): invisible at scrollTop 0,
          then opaque under the header row and clearing over the 32px below it so
          scrolled transcript text dissolves smoothly beneath the title. */}
      <div
        ref={topFadeRef}
        aria-hidden
        className="absolute inset-x-0 top-0 -z-10 h-[calc(env(safe-area-inset-top)+5.5rem)] bg-background transition-opacity duration-[var(--dur-fast)] motion-reduce:transition-none"
        style={{ maskImage: "linear-gradient(to top, #0000 0%, #0000001a 8%, #00000066 16%, #000000d9 28%, #000 36%, #000 100%)" }}
      />
      {/* The title stands in the middle of the screen while it fits there, and has all the room between the buttons when it does not. */}
      <header className="relative grid h-14 grid-cols-[1fr_minmax(0,auto)_1fr] items-center gap-1 pl-[max(0.5rem,env(safe-area-inset-left))] pr-[max(0.5rem,env(safe-area-inset-right))]">
        <Button
          aria-label="Open chats"
          aria-describedby={needsYouHint}
          data-testid="session-back"
          className={headerButton}
          onClick={openSwitcher}
          size="icon"
          type="button"
          variant="ghost"
        >
          <MenuIcon className="size-[22px]" strokeWidth={1.75} aria-hidden />
          {controller ? <NeedsYouDot controller={controller} currentPath={sessionPath} hintId={needsYouHint} /> : null}
        </Button>
        {linkStatus ? <div className="pointer-events-auto min-w-0">{linkStatus}</div> : null}
        <h1 data-testid="chat-heading" className={linkStatus ? "sr-only" : "min-w-0 px-1 text-center"}>
          <span key={title || "empty"} className={cn("block truncate text-ui font-semibold text-foreground", title && "step-crossfade")}>
            {title || (
              <>
                {/* A blank line keeps the title's height; "Chat" read as the conversation's name. */}
                <span aria-hidden>&nbsp;</span>
                <span className="sr-only">Chat</span>
              </>
            )}
          </span>
          {project ? <span data-testid="chat-heading-project" className="mt-0.5 block truncate text-meta font-normal text-muted-foreground">{project}</span> : null}
        </h1>
        <div className="pointer-events-auto flex items-center justify-self-end">
          {!linkStatus ? <ContextChip percent={contextPercent} onOpen={onOpenUsage} /> : null}
          <DropdownMenu open={actionsOpen} onOpenChange={setActionsOpen}>
            <DropdownMenuTrigger
              render={
                <Button
                  data-testid="session-actions"
                  aria-label="Chat actions"
                  className={headerButton}
                  size="icon"
                  type="button"
                  variant="ghost"
                >
                  <EllipsisVerticalIcon className="size-5" strokeWidth={1.75} aria-hidden />
                  {controller && onOpenActivity ? (
                    <WhileActivityWaits controller={controller} path={sessionPath}>
                      <span className="absolute right-2 top-2 size-2 rounded-full bg-dot-warning ring-2 ring-surface-2" aria-hidden />
                    </WhileActivityWaits>
                  ) : null}
                </Button>
              }
            />
            {/* testid kept from the old sheet: suites scope their row lookups to it. */}
            <DropdownMenuContent
              align="end"
              sideOffset={8}
              data-testid="session-actions-sheet"
            >
              {/* What the dot on the button is about. At rest Activity is in Chat settings. */}
              {controller && onOpenActivity ? (
                <WhileActivityWaits controller={controller} path={sessionPath}>
                  <DropdownMenuChoice data-testid="session-activity" onClick={onOpenActivity} icon={<InboxIcon />} title="Activity" />
                </WhileActivityWaits>
              ) : null}
              <DropdownMenuChoice data-testid="session-new-chat" onClick={onNewChat} icon={<SquarePenIcon />} title="New chat" />
              <DropdownMenuChoice data-testid="open-workspace" onClick={() => openWorkspace()} icon={<LayoutGridIcon />} title="Workspace" />
              {/* One vocabulary with the session list's action sheet and the drawer's row menu: same words. */}
              <DropdownMenuChoice data-testid="session-rename" disabled={!sessionPath} onClick={onRename} icon={<PencilIcon />} title="Rename" />
              <DropdownMenuChoice data-testid="session-share" disabled={!sessionPath} onClick={() => void shareConversation(store.getState().messages, title || "Chat")} icon={<Share2Icon />} title="Share" />
              {onOpenOnComputer ? <DropdownMenuChoice data-testid="session-open-on-computer" disabled={openOnComputerDisabled} onClick={onOpenOnComputer} icon={<MonitorIcon />} title={onCloseOnComputer ? "Show on computer" : "Open on computer"} /> : null}
              {onCloseOnComputer ? <DropdownMenuChoice data-testid="session-close-on-computer" disabled={closeOnComputerDisabled} onClick={onCloseOnComputer} icon={<MonitorOffIcon />} title="Close on computer" /> : null}
              <DropdownMenuChoice data-testid="session-settings" disabled={!sessionPath} onClick={onOpenSessionSettings} icon={<SlidersHorizontalIcon />} title="Chat settings" />
              <PluginMenuItems variant="dropdown" views={pluginMenu.views} onAction={pluginMenu.onAction} onClose={() => setActionsOpen(false)} />
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </header>
      <div className="pointer-events-auto flex items-center bg-background px-2 empty:hidden">{children}</div>
    </div>
  );
}
