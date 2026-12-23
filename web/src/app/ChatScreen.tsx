import {
  Fragment,
  createContext,
  useContext,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ChatInboxStrip, ChatReadObserver } from "./inbox/ChatInboxStrip";
import { FloatingNeedsYouCard } from "./inbox/FloatingNeedsYouCard";
import { GitBranchIcon, MoreHorizontalIcon, XIcon } from "lucide-react";
import { Notice } from "./ui/Notice";
import {
  flashTarget,
  readTargets,
  scrollToTarget,
} from "./chat/message-navigation";

import { useTranscriptViewport, type TranscriptViewport } from "@/components/ai-elements/transcript-viewport";
import { useAppearance } from "@/platform/appearance";
import { AGENT_THREAD } from "./parts/prose";
import {
  Conversation,
  ConversationContent,
  type ConversationContentProps,
} from "@/components/ai-elements/conversation";
import { Button, buttonVariants } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import type { UiMessage } from "../domain/messages";
import { provisionalTextFromPartial, slotOf } from "../domain/messages";
import { optionalCompactStyles, parseCompactionDraft, pluginPromptRefusal, routeComposerText, type CompactDraft, type CompactionChoice } from "../domain/composer-route";
import { deliveryForSend, sendBlockedReason, type PromptDelivery } from "../domain/send-mode";
import type { OmpSessionSummary } from "../domain/protocol";
import { pluginHost } from "../runtime/plugin-host";
import { setOpenChatSender } from "./plugins/open-chat";
import { toPluginSession } from "./plugins/session-info";
import { recordPromptHistory } from "./composer/prompt-history-store";
import { PartialLine } from "./chat/PartialLine";
import { ConnectionPill } from "./chat/ConnectionPill";
import { startCall } from "./call/start-call";
import { HiddenUnderPanels } from "./chat/HiddenUnderPanels";
import { useLinkIndicator } from "./link-hooks";
import { OmpSessionController } from "../runtime/omp-session-controller";
import { SessionHeader } from "./chat/SessionHeader";
import { CloseOnLaptopDialog } from "./CloseOnLaptopDialog";
import { ExtensionDialogSheet } from "./chat/ExtensionDialogSheet";
import { ExtensionFeedback, ExtensionMenuItem, OutdatedExtension, type ExtensionReader } from "./chat/ExtensionFeedback";
import {
  dismissAllExtensionNotices,
  dismissExtensionNotice,
  dismissExtensionStatus,
  dismissExtensionWidget,
  expireExtensionNotices,
} from "../runtime/extension-feedback";
import { ModelPicker } from "./sessions/ModelPicker";
import { placeLeft, ReadingPosition } from "./chat/ReadingPosition";
import { useStepFolds } from "./chat/step-folds";
import { TargetedReply } from "./chat/TargetedReply";
import { useDirector, useDirectorDestination } from "./director/DirectorScope";
import { DirectorHeader } from "./director/DirectorHeader";
import { DirectorHero } from "./director/DirectorHero";
import { DirectorProfileSheet } from "./director/DirectorProfileSheet";
import { DirectorFleetSheet } from "./director/DirectorFleetSheet";
import { dotAccentStyle, isDirectorSessionPath, type DirectorFleetChat } from "./director/director-state";
import { QuoteSelection } from "./chat/QuoteSelection";
import { ThumbNav } from "./chat/ThumbNav";
import { ChatMessageRow, foldTurnWork, FoldedSteps, SenderLine, summarizeTurns, TIMELINE_NAMES, turnHeads, useLiveWhileSheetOpen, type TurnSummary, type WorkItem } from "./chat/TranscriptRows";
import { EmptyChatHero } from "./chat/EmptyChatHero";
import { TrackStrip } from "./chat/TrackStrip";
import { ActiveAgentsPill, type ComposerSubagentTarget } from "./chat/ActiveAgentsPill";
import { CompactPill, useCompactOffer, useCompaction } from "./chat/CompactPill";
import { useLiveTurn } from "./chat/TurnStatus";
import { Composer, type ComposerDraftActions } from "./composer/Composer";
import { useBlurComposerOnScroll } from "./composer/blur-on-scroll";
import { getServerSnapshot as getEmptyOutboxSnapshot, subscribe as subscribeOutbox } from "../runtime/offline-queue";
import { usesNativeOutbox } from "../runtime/native-outbox";
import { projectPendingIntents } from "../runtime/browser-pending-presentation";
import { bindUserRowStatus } from "../runtime/user-row-status";
import { deliveryFailed } from "../runtime/receipt-outcome";
import { buildTimeline, isRunMessage, type TimelineItem } from "../domain/timeline";
import { deriveStats, sessionUsageReport } from "../domain/session-stats";
import { formatCost } from "../domain/usage-meter";
import { LoadEarlier } from "./LoadEarlier";
import { LoadLater } from "./LoadLater";
import { LazyMount } from "./ui/LazyMount";
import { retryableLazy as lazy } from "./ui/retryable-lazy";
import { useMessageActions } from "./parts/MessageActions";
import { TranscriptMarkers } from "./parts/TranscriptMarkers";
import { modelFallbackMarker } from "../domain/model-fallback";
import { TurnError } from "./parts/MessageParts";
import { RefusalNote, RetryNotice, TranscriptActionsContext, type TranscriptActions } from "./parts/TurnNotices";
import { TurnWorkFold, WorkFold } from "./parts/WorkFold";
import { MadeFiles } from "./chat/MadeFiles";
import { EditSummary } from "./parts/EditSummary";
import { SessionResources } from "./parts/SessionResources";
import { TurnFooter } from "./parts/TurnFooter";
import { TurnModel } from "./parts/TurnModel";
import { scaledGap, transcriptGap, TURN_FOOTER_GAP } from "./parts/spacing";
import { pendingQuickQuestion, type PendingAsk } from "./parts/run-summary";
import { useRunningAgents } from "./chat/session-tracking";
import { selectBackgroundWork, selectCanRetryInPlace, selectContextPercent, selectContextTokens, selectIsStale, selectSessionAuthority, selectSessionCapability, selectSessionCost, selectSessionTurn } from "../runtime/omp-store";
import type { OmpStore, OmpStoreApi } from "../runtime/omp-store";
import { writtenAt } from "../runtime/transcript-record";
import { planToggleTarget, type PlanModeState } from "../runtime/plan-state";
import { BottomSheet, ConfirmSheet, SheetFooter } from "./ui/Sheet";
import { StatusDot } from "./ui/Status";
import { useStoreValue } from "./store-hooks";
import { InNoticeSlot, showErrorToast, showToast } from "./Notices";
import { UNCERTAIN_SEND_TOAST } from "./send-copy";
import {
  classifyCommand,
  buildComposerCommands,
  requiresArgument,
  resolveDrill,
  PLAN_COMMAND,
  normalizeRawCommands,
  type OmpCommand,
  type RpcAvailableSlashCommand,
} from "./commands/command-registry";
import { openPalette, usePaletteOpen, useProvideSlashCommands, type CommandSelection } from "./commands/palette";
import { projectName } from "../domain/recent-projects";
import type { CommandResult } from "./commands/CommandResultSheet";
import { parseUsageReport } from "./commands/usage-report";
import { closePanels, openNewSession, openSwitcher, openWorkspace } from "./nav/panels";
import { SessionPager } from "./nav/SessionPager";
import { modelChipLabel } from "./sessions/thinking-levels";
import { requestTerminalRun, useProvideWorkspaceHost, type WorkspaceHost } from "./tools/workspace-host";
import {
  getCtxPercent,
  isOnLaptop,
  laptopOpenedText,
  LAPTOP_OPEN_QUEUED,
  markInterruptionHandled,
  projectLabel,
  sessionInterruption,
  sessionTitle,
  sessionStatus,
  shortModel,
} from "./session-format";
import { rowUsage } from "./sessions/RowUsage";
import type { ComponentProps, ReactNode, Ref } from "react";
import { SendAnchor } from "./chat/SendAnchor";
import { NotificationNudge } from "./chat/NotificationNudge";
import { InterruptedBanner } from "./chat/InterruptedBanner";
import { turnTokenRate } from "../domain/token-rate";
import { DaemonApi, isOwnershipError, type RunControls } from "../runtime/rpc-client";
import { haptic } from "../platform/haptic"
import { copyText } from "../platform/clipboard";
import { isPhoneMode } from "../platform/local-mode";
import { fileSaveMode, saveBlob } from "../platform/native-shell";
const LazyAnswerSheet = lazy(async () => {
  const module = await import("./sessions/AnswerSheet");
  return { default: module.AnswerSheet };
});
const LazySessionSettingsSheet = lazy(async () => {
  const module = await import("./tools/SessionSettingsSheet");
  return { default: module.SessionSettingsSheet };
});
const LazyCompactSheet = lazy(async () => ({ default: (await import("./chat/CompactSheet")).CompactSheet }));
const LazyFileViewer = lazy(async () => {
  const module = await import("./tools/FileViewer");
  return { default: module.FileViewer };
});

// Dynamic on purpose: sheets are code-split so the first load stays inside the
// perf budget (scripts/deploy/verify-perf.mjs); a static import would pull this in eagerly.
const LazyCommandInputSheet = lazy(async () => {
  const module = await import("./commands/CommandInputSheet");
  return { default: module.CommandInputSheet };
});
const LazyCommandResultSheet = lazy(async () => {
  const module = await import("./commands/CommandResultSheet");
  return { default: module.CommandResultSheet };
});
const LazyBtwSheet = lazy(async () => {
  const module = await import("./chat/BtwSheet");
  return { default: module.BtwSheet };
});
const LazyLoopSheet = lazy(async () => ({ default: (await import("./chat/LoopSheet")).LoopSheet }));
const LazyGoalSheet = lazy(async () => {
  const module = await import("./chat/GoalSheet");
  return { default: module.GoalSheet };
});
const LazyPagePreviewSheet = lazy(async () => {
  const module = await import("./chat/PagePreviewSheet");
  return { default: module.PagePreviewSheet };
});
const LazyContextBreakdownSheet = lazy(async () => {
  const module = await import("./chat/ContextBreakdownSheet");
  return { default: module.ContextBreakdownSheet };
});
import { readPairingToken } from "../platform/browser-storage";
import {
  peekResource,
  resourceKeys,
  seedResource,
} from "../runtime/resource-cache";
import { getDraftNamespace, readDraft, restoredDraftText, seedDraft } from "./composer/use-draft";
import { restoreWithdrawnDraft } from "./composer/withdrawn-draft";
import { GoalChip } from "./chat/GoalChip";
import { LoopChip } from "./chat/LoopChip";
import { PlanChip } from "./chat/PlanChip";
import { daemonErrorCause, humanizeDaemonError } from "./ui/OwnedBySession";
import { errorRecoveryAction } from "./ui/error-recovery";
import { failedTurnToRetry } from "../domain/failed-turn";
import { classifyTurnError } from "../domain/turn-errors";
import { editPlacementProblem, planRedo } from "../domain/turn-redo";
import { redoTurn } from "../runtime/turn-redo";
import { loadMessageImages } from "../runtime/message-images";
import { canCancelRetry } from "../domain/run-status";
// For chat-chunk.ts: warming the chat chunk also warms its rich markdown layer.
export { preloadMarkdown } from "@/components/markdown";
import { preloadCodePlugin } from "@/components/markdown";
import { getPerformance, usePerformance } from "@/platform/performance";

// The daemon names a dead agent process "agent process <why>" (exited, open
// failure, terminated…). That is the one signal the child is gone, whatever
// the turn state still says.
const CHILD_DIED = "agent process ";
const HANDOFF_CHILD_EXIT = "agent process terminated (session adopted by a terminal)";

type LaptopOpenAttempt = { poll: AbortController; current: () => boolean };



// Slice helper that keeps a stable reference via shallow equality.
// `useStoreValue` subscribes per-selector, so 12 selectors run per streaming
// token even when only `streamingMessage` changed. Combining related slices into
// one subscription and returning the previous object when all fields are
// `Object.is` equal reduces selector invocations from ~12 to 3 per token.
function useStoreSlice<T>(
  store: OmpStoreApi,
  selector: (state: OmpStore) => T,
  equal: (a: T, b: T) => boolean,
): T {
  const prevRef = useRef<T | null>(null);
  const hasPrev = useRef(false);
  return useSyncExternalStore(
    store.subscribe,
    () => {
      const next = selector(store.getState());
      if (hasPrev.current && equal(prevRef.current as T, next))
        return prevRef.current as T;
      prevRef.current = next;
      hasPrev.current = true;
      return next;
    },
    () => {
      const next = selector(store.getState());
      if (hasPrev.current && equal(prevRef.current as T, next))
        return prevRef.current as T;
      prevRef.current = next;
      hasPrev.current = true;
      return next;
    },
  );
}

/**
 * The message being written while it is still a run step: thinking and calls,
 * no prose yet. Its reasoning streams inside the run's timeline instead of as
 * a second bubble.
 */
function selectLiveRunMessage({ streamingMessage: live }: OmpStore): UiMessage | null {
  return live && live.parts.length > 0 && isRunMessage(live) ? live : null;
}

interface RunHostProps {
  sessionPath: string | null;
  pendingAsk?: PendingAsk;
  onOtherQuestion: () => void;
  onAnswerSent: () => void;
}

/**
 * The live run at the transcript tail. The model's in-progress step joins it
 * here, so thoughts and tool calls stream once, in the timeline. Like
 * TranscriptMessage it subscribes to the live message, so a streamed frame
 * repaints only this run.
 */
const LiveWorkFold = memo(function LiveWorkFold({
  store,
  stretchKey,
  messages,
  liveMessageId,
  ...host
}: RunHostProps & {
  store: OmpStoreApi;
  stretchKey: string;
  messages: readonly UiMessage[];
  liveMessageId: string | null;
}) {
  const live = useStoreValue(store, selectLiveRunMessage);
  // The answer has begun: the work fold collapses cleanly to its summary row.
  const answering = useStoreValue(store, (s) => !!s.streamingMessage?.text.trim());
  const steps = useMemo(() => live ? [...messages, live] : messages, [messages, live]);
  return (
    <WorkFold
      stretchKey={stretchKey}
      messages={steps}
      live={!answering}
      toolsLive
      latestThought
      // Calls in the message being written are the ones that can be running.
      liveMessageId={live ? live.id : liveMessageId}
      {...host}
    />
  );
});

// A single React host owns a prose slot from its first token through its
// commit. Only that slot subscribes to token publications.
const noUpdates = () => () => { };
const TranscriptMessage = memo(function TranscriptMessage({
  stream, message: base, timing, ...props
}: ComponentProps<typeof ChatMessageRow> & { stream?: OmpStoreApi; timing?: OmpSessionController["promptTiming"] }) {
  const live = useSyncExternalStore(stream?.subscribe ?? noUpdates, () => stream?.getState().streamingMessage ?? null);
  const message = live ?? base;
  const response = message.role === "assistant" && message.text ? message.responseKey ?? message.id : null;
  // React commit of the matching text row, not an estimate of screen paint.
  useLayoutEffect(() => { if (response) timing?.rendered(response); }, [timing, response]);
  return <ChatMessageRow {...props} message={message} isStreaming={!!stream} />;
});

/** Tool-only steps continue to join their preceding run as they arrive. */
const StreamingRun = memo(function StreamingRun({ store, opensTurn, previousModel, ...host }: RunHostProps & {
  store: OmpStoreApi;
  opensTurn: boolean;
  previousModel?: string;
}) {
  const step = useStoreValue(store, selectLiveRunMessage);
  const messages = useMemo(() => step ? [step] : [], [step]);
  const bubbles = useAppearance().messageStyle === "bubbles";
  if (!step) return null;
  return (
    <div data-testid="chat-message" className="min-w-0">
      {opensTurn && (bubbles ? <SenderLine model={step.model ?? previousModel} />
        : step.model && previousModel !== undefined && step.model !== previousModel ? <TurnModel model={step.model} /> : null)}
      <div className={bubbles ? AGENT_THREAD : undefined}>
        <WorkFold stretchKey={`run:${slotOf(step)}`} messages={messages} live toolsLive
          latestThought liveMessageId={step.id} {...host} />
      </div>
    </div>
  );
});

function ThinkingLine({ label }: { label: string }) {
  return (
    <p className="w-fit text-ui tabular-nums text-muted-foreground">
      {label}
    </p>
  );
}

/**
 * The transcript's bottom clearance exists for the jump-to-latest button,
 * which shows only away from the bottom (it floats at bottom-3: 44px + 12px).
 * Always padding it made a short chat at 150% text a little taller than the
 * screen, so it opened scrolled with its first message under the header above
 * a blank band. At the bottom, a short chat now fits and stays pinned to the top.
 */
/**
 * Appearance → Auto-scroll "Stay put": when a reply starts streaming, release
 * the stick-to-bottom lock so the reply grows below the view. Scrolling back
 * to the bottom re-locks it, as the library does for any reader.
 */
function StreamFollow({ store }: { store: OmpStoreApi }) {
  const { release } = useTranscriptViewport();
  const stay = useAppearance().autoScroll === "stay";
  const streaming = useStoreValue(store, (s) => s.streamingMessage !== null);
  useEffect(() => {
    if (stay && streaming) release();
  }, [stay, streaming, release]);
  return null;
}

function questionKey(session: OmpSessionSummary): string | null {
  const ask = session.pendingAsk;
  return ask ? JSON.stringify([session.path, ask.id ?? ask.question, ask.index]) : null;
}

/** Tells the screen whether the reader is away from the end. */
function ReaderAway({ onChange }: { onChange: (away: boolean) => void }) {
  const { following, nearBottom } = useTranscriptViewport();
  const away = !following && !nearBottom;
  useLayoutEffect(() => {
    onChange(away);
  }, [away, onChange]);
  return null;
}

// The opening curtain changes once per visit. Lifting it used to synchronously
// render the composer, header, all the timeline wrappers and the drawers again
// before the browser could paint. Only consumers of the reveal state need to update.
const Opening = createContext({ revealed: false, fade: false, onReveal: (_options?: { fade: boolean }) => { } });

function ChatOpening({ visit, children }: { visit: string; children: ReactNode }) {
  // Do not key this provider: switching sessions must not remount the pager
  // and composer. A delayed measurement cannot reveal a different visit.
  const [ready, setReady] = useState<{ visit: string; fade: boolean } | null>(null);
  const onReveal = useCallback((options?: { fade: boolean }) => {
    setReady({ visit, fade: options?.fade === true });
  }, [visit]);
  const value = useMemo(() => ({
    revealed: ready?.visit === visit,
    fade: ready?.visit === visit && ready.fade,
    onReveal,
  }), [ready, visit, onReveal]);
  return <Opening.Provider value={value}>{children}</Opening.Provider>;
}

function OpeningPosition(props: Omit<ComponentProps<typeof ReadingPosition>, "revealed" | "onReveal">) {
  const { revealed, onReveal } = useContext(Opening);
  return <ReadingPosition {...props} revealed={revealed} onReveal={onReveal} />;
}

function EarlierPage(props: Omit<ComponentProps<typeof LoadEarlier>, "revealed">) {
  return <LoadEarlier {...props} revealed={useContext(Opening).revealed} />;
}

function OpenInbox({ atLatest, ...props }: ComponentProps<typeof ChatInboxStrip>) {
  const { revealed } = useContext(Opening);
  return <ChatReadObserver {...props} atLatest={revealed && atLatest} />;
}

function TranscriptContent({ sessionPath, className, scrollClassName, ...props }: ConversationContentProps & { sessionPath: string | null }) {
  const { revealed, fade } = useContext(Opening);
  // The keyed Conversation owns this ref. Feeding its node back up through
  // ChatScreen state forced a second render of the entire opening transcript.
  useBlurComposerOnScroll(useTranscriptViewport().scrollRef);
  // --composer-height is the floating composer's own height (Composer writes it on <html>). Constant: the Down button now
  // appears only far from the end, where nothing needs the extra room, and a padding that toggled with it shifted the layout.
  // `relative`: SendAnchor's end marker is positioned against the transcript content.
  return (
    <SessionResources sessionPath={sessionPath}>
      <ConversationContent
        {...props}
        className={cn(className, "relative pb-[calc(var(--composer-height,7rem)+1rem)]")}
        scrollClassName={cn(
          scrollClassName,
          !revealed && "opacity-0",
          fade && "transition-opacity duration-[120ms] ease-[var(--ease-smooth)] motion-reduce:transition-none",
        )}
      />
    </SessionResources>
  );
}

// Keep noisy hooks off ChatScreen's render path. The second subscriber
// (the item count) only exists while the + menu is mounted.
const ChatFeedback = memo(function ChatFeedback({ store, messages, reader, menu, quiet, activity }: {
  store: OmpStoreApi;
  messages: readonly UiMessage[];
  reader: { current: ExtensionReader | null };
  menu?: boolean;
  quiet?: boolean;
  activity?: React.ReactNode;
}) {
  const feedback = useStoreValue(store, (state) => state.extensionFeedback);
  const visible = useMemo(() => {
    // An extension can both notify and write a custom transcript entry. In
    // that case the entry owns the message and the floating notice is a copy.
    if (!feedback.notices.length) return feedback;
    const written = new Set<string>();
    for (const message of messages) if (message.customType !== undefined) written.add(message.text.trim());
    const notices = feedback.notices.filter(notice => !written.has(notice.message.trim()));
    return notices.length === feedback.notices.length ? feedback : { ...feedback, notices };
  }, [messages, feedback]);
  if (menu) return <ExtensionMenuItem feedback={visible} onOpen={() => reader.current?.open()} />;
  return (
    <ExtensionFeedback
      reader={reader}
      quiet={quiet}
      activity={activity}
      feedback={visible}
      onDismissNotice={(id) => store.getState().setExtensionFeedback((s) => dismissExtensionNotice(s, id))}
      onDismissAllNotices={() => store.getState().setExtensionFeedback(dismissAllExtensionNotices)}
      onDismissStatus={(key) => store.getState().setExtensionFeedback((s) => dismissExtensionStatus(s, key))}
      onDismissWidget={(key) => store.getState().setExtensionFeedback((s) => dismissExtensionWidget(s, key))}
      onExpireInfoNotices={() => store.getState().setExtensionFeedback((s) => expireExtensionNotices(s))}
    />
  );
});

// Keep the menu and copy callbacks behind the memo boundary. Otherwise a
// sheet opening or a composer resize rebuilds every reply's action strip.
const ReplyFooter = memo(function ReplyFooter({
  summary, settled, durationShown, onMore, onTryAgain, onTryAnotherModel, tryAgainDisabled, tokensPerSecond,
}: {
  summary: TurnSummary;
  settled: boolean;
  durationShown: boolean;
  onMore: (reply: UiMessage) => void;
} & Pick<ComponentProps<typeof TurnFooter>, "onTryAgain" | "onTryAnotherModel" | "tryAgainDisabled" | "tokensPerSecond">) {
  const reply = summary.reply;
  return (
    <TurnFooter
      running={false}
      startedAt={settled ? summary.startedAt : undefined}
      endedAt={settled ? summary.endedAt : undefined}
      stopped={settled && summary.stopped}
      error={settled && summary.error}
      onCopy={reply ? () => copyText(reply.text) : undefined}
      speakText={reply?.text}
      onTryAgain={onTryAgain}
      onTryAnotherModel={onTryAnotherModel}
      tryAgainDisabled={tryAgainDisabled}
      durationShown={durationShown}
      tokensPerSecond={tokensPerSecond}
      menu={reply ? (
        // INVARIANT: assistant prose is entirely selectable text, so a
        // long-press never finds a blank point to open the sheet on once tool
        // cards collapse into a run. This button is the reliable way in.
        <button
          type="button"
          aria-label="More actions"
          data-testid="message-more"
          className={cn(buttonVariants({ variant: "ghost", size: "icon-sm" }), "text-muted-foreground")}
          onClick={() => onMore(reply)}
        >
          <MoreHorizontalIcon aria-hidden className="size-4" />
        </button>
      ) : undefined}
    />
  );
});

type ShowSettings = (page?: "spending") => void;

// Only Down and the settings sheet care whether the latter is up. Keep
// opening/closing state here rather than rendering the whole transcript on
// both edges of a sheet transition. The Conversation key retires this handle.
function SessionControls({ show, navigation, settings }: {
  show: Ref<ShowSettings>;
  navigation: ComponentProps<typeof ThumbNav>;
  settings: Omit<ComponentProps<typeof LazySessionSettingsSheet>, "open" | "onOpenChange" | "initialPage">;
}) {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<"spending">();
  const { revealed } = useContext(Opening);
  useImperativeHandle(show, () => (initialPage) => {
    setPage(initialPage);
    setOpen(true);
  }, []);
  return (
    <>
      <ThumbNav {...navigation} hidden={!revealed || navigation.hidden || open} />
      {revealed && !navigation.hidden && !open ? <HiddenUnderPanels><QuoteSelection /></HiddenUnderPanels> : null}
      <LazyMount open={open} onClose={() => setOpen(false)}>
        <LazySessionSettingsSheet {...settings} open={open} initialPage={page} onOpenChange={setOpen} />
      </LazyMount>
    </>
  );
}

// Memoized: App re-renders on every drawer state change (opening the sessions
// drawer by swipe), and re-rendering the whole chat inside that touchmove froze
// the drag for ~190ms at 4x CPU (measured) before the panel could move.
export const ChatScreen = memo(function ChatScreen({
  controller,
  onBack,
  takeStartedCommand,
  directorMode = false,
  bottomBar,
}: {
  controller: OmpSessionController;
  onBack: () => void;
  takeStartedCommand?: (sessionPath: string) => CommandSelection | null;
  directorMode?: boolean;
  bottomBar?: ReactNode;
}) {
  const director = useDirector();
  const store = controller.getStore();
  const chatVisit = useRef(0);
  const navigationRequest = useRef(0);
  const laptopOpenRequest = useRef<LaptopOpenAttempt | null>(null);
  useLayoutEffect(() => {
    const unsubscribe = store.subscribe((state, previous) => {
      if (state.sessionPath !== previous.sessionPath || state.openGeneration !== previous.openGeneration) {
        chatVisit.current++;
        laptopOpenRequest.current?.poll.abort();
      }
    });
    return () => {
      chatVisit.current++;
      laptopOpenRequest.current?.poll.abort();
      laptopOpenRequest.current = null;
      unsubscribe();
    };
  }, [store]);
  const captureVisit = useCallback(() => {
    const visit = chatVisit.current;
    const path = store.getState().sessionPath;
    const credential = readPairingToken();
    // Path equality alone accepts a late response after leaving and returning.
    return () => visit === chatVisit.current &&
      store.getState().sessionPath === path && readPairingToken() === credential;
  }, [store]);
  // Combined slices: 3 subscriptions instead of 12, so a streaming token that
  // only touches `streamingMessage` no longer re-runs 10 unrelated selectors.
  //
  // INVARIANT: this screen subscribes to FACTS about the streaming message
  // (present / has text / visible), never to the message itself. Every
  // streamed frame publishes a new `streamingMessage`; subscribing to it here
  // re-rendered the whole screen at frame rate — header, composer, ThumbNav,
  // `TranscriptMessage` and `LiveWorkFold` own that subscription instead, so
  // only the live bubble or live run renders per token.
  const transcriptSlice = useStoreSlice(
    store,
    (s) => {
      const live = s.streamingMessage;
      const prose = live && !isRunMessage(live) && (live.text || live.parts.length || live.errorMessage || live.stopReason === "error") ? live : null;
      return {
        messages: s.messages,
        // Only the initial shape is needed to create a keyed row. The live
        // subscription inside it supplies all subsequent text revisions.
        prose,
        openingThought: live?.parts[0]?.kind === "thinking" && !prose ? live : null,
        streamingPresent: live !== null,
        streamingTool: live?.parts.at(-1)?.kind === "tool",
        streamingVisible: !!live && (!!live.text || live.parts.length > 0 || !!live.errorMessage || live.stopReason === "error"),
        turn: selectSessionTurn(s, s.sessionPath ?? ""),
        sendAllowed: selectSessionCapability(s, s.sessionPath ?? "", "send") !== false,
        stopAllowed: selectSessionCapability(s, s.sessionPath ?? "", "stop") !== false,
        partialText: s.partialLine?.text ?? null,
        isOpening: s.isOpening,
      };
    },
    (a, b) =>
      a.messages === b.messages &&
      (a.openingThought ? slotOf(a.openingThought) : null) === (b.openingThought ? slotOf(b.openingThought) : null) &&
      (a.prose ? slotOf(a.prose) : null) === (b.prose ? slotOf(b.prose) : null) &&
      a.streamingPresent === b.streamingPresent &&
      a.streamingVisible === b.streamingVisible &&
      a.streamingTool === b.streamingTool &&
      a.turn === b.turn &&
      a.sendAllowed === b.sendAllowed &&
      a.stopAllowed === b.stopAllowed &&
      a.isOpening === b.isOpening &&
      a.partialText === b.partialText,
  );
  const {
    messages,
    streamingPresent,
    streamingVisible,
    prose,
    openingThought,
    streamingTool,
    turn,
    sendAllowed,
    stopAllowed,
    partialText,
    isOpening,
  } = transcriptSlice;
  const agentWorking = turn === "running";
  // Primitive subscriptions: they change on owner switches and taps, never
  // with stream frames, so they stay out of the transcript slice.
  const sendMode = useStoreValue(store, (s) => s.sendMode);
  const extensionReader = useRef<ExtensionReader | null>(null);
  const extensionDraft = useStoreValue(store, (s) => s.extensionFeedback.editorDraft);
  const canQueue = useStoreValue(store, (s) => selectSessionCapability(s, s.sessionPath ?? "", "queue"));
  const canInterrupt = useStoreValue(store, (s) => selectSessionCapability(s, s.sessionPath ?? "", "interrupt"));
  const openGeneration = useStoreValue(store, (s) => s.openGeneration);
  // Pre-warm the Shiki syntax-highlighting chunk during idle time once the chat
  // has painted (skipped in Data Saver so metered links never fetch it early).
  useEffect(() => {
    if (!getPerformance().profile.preloadChunks) return;
    const win = window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void };
    const warm = () => {
      preloadCodePlugin();
      void LazySessionSettingsSheet.preload().catch(() => undefined);
    };
    if (typeof win.requestIdleCallback === "function") {
      const id = win.requestIdleCallback(warm, { timeout: 2500 });
      return () => win.cancelIdleCallback?.(id);
    }
    const timer = window.setTimeout(warm, 1200);
    return () => window.clearTimeout(timer);
  }, []);
  const sessionSlice = useStoreSlice(
    store,
    (s) => {
      const listedSummary = s.sessionPath
        ? (s.sessions.find((session) => session.path === s.sessionPath) ?? null)
        : null;
      return {
        sessionPath: s.sessionPath,
        listedSummary,
        // Track list reloads only for unlisted chats (opened from search/notification) so
        // heartbeats from OTHER desktop sessions never re-render the open ChatScreen.
        unlistedRefreshKey: s.sessionPath && !listedSummary ? s.sessionsUpdatedAt : null,
        // A saved copy shorter than the screen is shown as it is. Reading further back at once kept it hidden for
        // 800 ms, and held up the computer's answer, which says what is new.
        historyCursor: s.awaitsComputer && !s.staleHistory ? null : s.historyCursor,
        loadingEarlier: s.loadingEarlier,
        evictedBottomAfter: s.evictedBottomAfter,
        bottomDropped: s.evictedBottom > 0,
        staleHistory: s.staleHistory,
      };
    },
    (a, b) =>
      a.sessionPath === b.sessionPath &&
      a.listedSummary === b.listedSummary &&
      a.unlistedRefreshKey === b.unlistedRefreshKey &&
      a.historyCursor === b.historyCursor &&
      a.loadingEarlier === b.loadingEarlier &&
      a.evictedBottomAfter === b.evictedBottomAfter &&
      a.bottomDropped === b.bottomDropped &&
      a.staleHistory === b.staleHistory,
  );
  const {
    sessionPath,
    listedSummary,
    unlistedRefreshKey,
    historyCursor,
    loadingEarlier,
    evictedBottomAfter,
    bottomDropped,
    staleHistory,
  } = sessionSlice;

  // Keep the paging observers attached through model, owner and link updates.
  // A new callback tears down the heading listener and cancels its queued tick.
  const prefetchEarlier = useCallback(() => controller.prefetchEarlier(), [controller]);
  const loadEarlier = useCallback(() => controller.loadEarlier(), [controller]);
  const loadLater = useCallback(() => controller.loadLater(), [controller]);

  const readOutboxScope = useCallback(() => controller.getReceiptScope(), [controller]);
  const outboxScope = useSyncExternalStore(subscribeOutbox, readOutboxScope, () => "");
  const readOutbox = useCallback(() => controller.getReceiptScope()
    ? controller.getSavedPrompts() : getEmptyOutboxSnapshot(), [controller]);
  const outbox = useSyncExternalStore(subscribeOutbox, readOutbox, getEmptyOutboxSnapshot);
  const browserPending = !usesNativeOutbox();
  // Held follow-ups belong to their queued chip, including native outbox rows.
  const queuedMessages = useStoreValue(store, (s) => s.queuedMessages);
  const replyOffer = useStoreValue(store, s => s.replyOffer);
  // Transcript rows are stamped by the computer's clock, retained sends by
  // this device's; the shift lets the projection compare them.
  const clockShift = outbox.length > 0 ? controller.getClockShift() : 0;
  const queueHeardAt = useStoreValue(store, (s) => outbox.length > 0 ? s.queueHeardAt : 0);
  // Both change when omp takes a message or a turn begins or ends, never with a reply's tokens.
  const waitingSends = useStoreValue(store, (s) => s.transcript.waiting);
  const leftBehind = useStoreValue(store, (s) => s.transcript.left);
  const fileWrittenAt = useStoreValue(store, (s) => outbox.length > 0 ? writtenAt(s.transcript) : 0);
  const busyElsewhere = useStoreValue(store, (s) => s.transcript.asked || s.transcript.live !== null || s.evictedBottom > 0);
  const hasEarlier = useStoreValue(store, (s) => s.historyCursor !== null);
  const isStale = useStoreValue(store, selectIsStale);
  const savedCount = useStoreValue(store, (s) => s.transcript.saved.length);
  const neverArrived = useStoreValue(store, (s) => s.neverArrived);
  // The open conversation's listing row (`listedSummary` comes directly from
  // `sessionSlice` so unrelated session updates never re-render this screen).
  // A chat opened outside the current listing view fetches its own row.
  const [ownRow, setOwnRow] = useState<OmpSessionSummary | null>(null);
  useEffect(() => {
    if (!sessionPath || listedSummary) return;
    let cancelled = false;
    // Re-fetched whenever the list reloads (`unlistedRefreshKey`), so it ages with it.
    void new DaemonApi(readPairingToken() ?? "").sessionRow(sessionPath).then(
      (row) => { if (!cancelled) setOwnRow(row); },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [sessionPath, listedSummary, unlistedRefreshKey]);
  const summary = listedSummary ?? (ownRow?.path === sessionPath ? ownRow : null);
  const movedOn = summary?.continuedIn !== undefined;
  const pendingPresentation = useMemo(() => projectPendingIntents(messages, outbox, sessionPath, outboxScope, controller, {
    queued: queuedMessages, queueHeardAt, clockShift, writtenAt: fileWrittenAt, isStale, waiting: waitingSends, left: leftBehind, busy: busyElsewhere, isIdle: turn === "idle", hasEarlier, hasLater: bottomDropped, neverArrived, movedOn,
  }), [messages, outbox, sessionPath, outboxScope, controller, queuedMessages, queueHeardAt, clockShift, fileWrittenAt, isStale, waitingSends, leftBehind, busyElsewhere, turn, hasEarlier, bottomDropped, neverArrived, movedOn]);
  const { messages: shownMessages, pending: pendingSends } = pendingPresentation;

  const chromeSlice = useStoreSlice(
    store,
    (s) => ({
      connection: s.connection,
      error: s.error,
    }),
    (a, b) =>
      a.connection === b.connection &&
      a.error === b.error,
  );
  const { connection, error } = chromeSlice;
  // One verdict for every surface (runtime/link-indicator.ts): the socket's
  // own state flipped on every retry and made the pill flicker.
  const link = useLinkIndicator();
  const unreachable = link.kind === "unreachable" || link.kind === "offline" || link.kind === "daemon-down";
  const sessionModel = useStoreSlice(store, (state) => state.sessionModel, Object.is);
  const contextPercent = useStoreSlice(store, selectContextPercent, Object.is);
  const contextTokens = useStoreSlice(store, selectContextTokens, (a, b) => a?.used === b?.used && a?.window === b?.window);
  // Whole-session spend (row tally + turns after it), formatted once here.
  const sessionCost = useStoreSlice(store, (state) => formatCost(selectSessionCost(state)), Object.is);
  const compaction = useCompaction(store, sessionPath);
  // Compacting aborts a running turn, so the offer waits for an idle one.
  const compactOffer = useCompactOffer(store, sessionPath, agentWorking || compaction.phase !== null);
  const autoRetry = useStoreValue(store, (state) => state.autoRetry);
  const backgroundWork = useStoreValue(store, selectBackgroundWork);
  const agents = useRunningAgents(store, sessionPath);
  const openAgentsTab = useCallback(() => openWorkspace("agents"), []);
  const retryCancellable = useStoreValue(store, (state) => canCancelRetry(selectSessionAuthority(state, state.sessionPath ?? "")?.owner.kind));
  const cancelRetry = useCallback(async () => {
    try {
      const refusal = await controller.abortRetry();
      if (refusal) showToast(refusal, "error");
    } catch {
      showToast("Couldn't cancel the retry", "error");
    }
  }, [controller]);
  // The sheet shows the derived figure when the live one is not reported.
  const pickerModelHint = useMemo(
    () => (sessionModel || contextPercent !== undefined ? { ...sessionModel, ctxPercent: sessionModel?.ctxPercent ?? contextPercent } : sessionModel),
    [sessionModel, contextPercent],
  );

  const [rawCommands, setRawCommands] = useState<RpcAvailableSlashCommand[]>(
    [],
  );
  // Keep unchanged runs memoized while the streaming tail changes every token.
  const previousTimeline = useRef<ReturnType<typeof buildTimeline>>([]);
  const timelineRevision = useStoreValue(store, (state) => state.timelineRevision);
  const { timeline, lastAssistantId, lastTextAssistantId, latestThoughtId, plainRows } = useMemo(() => {
    const tl = buildTimeline(shownMessages, previousTimeline.current, TIMELINE_NAMES);
    previousTimeline.current = tl;
    let lastId: string | null = null;
    let lastTextId: string | null = null;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]!;
      if (message.role !== "assistant") continue;
      lastId ??= message.id;
      if (message.text.trim()) {
        lastTextId = message.id;
        break;
      }
    }
    // Thinking → "latest": the one message holding the newest thought of the
    // newest turn. Only that thought stays open; earlier ones fold.
    let latestThoughtId: string | null = null;
    for (let i = shownMessages.length - 1; i >= 0 && shownMessages[i]!.role !== "user"; i--) {
      if (shownMessages[i]!.parts.some((part) => part.kind === "thinking")) {
        latestThoughtId = shownMessages[i]!.id;
        break;
      }
    }
    // Date dividers do not have a message body and cannot load rich content.
    let plainRows = 0;
    for (const item of tl) {
      if (item.kind === "day") continue;
      if (item.kind !== "message" || item.message.parts.length !== 1 || item.message.parts[0]?.kind !== "text") {
        plainRows = 0;
        break;
      }
      plainRows++;
    }
    return { timeline: tl, lastAssistantId: lastId, lastTextAssistantId: lastTextId, latestThoughtId, plainRows };
  }, [messages, shownMessages, timelineRevision]);
  const compactEntries = useMemo(() => timeline.flatMap((item) =>
    item.kind === "marker" && item.icon === "compaction" ? [{ key: item.key, at: item.at }] : []), [timeline]);
  const compactionEvidence = useCallback(() => ({
    keys: new Set(compactEntries.map((entry) => entry.key)),
    clockShift: controller.getClockShift(),
  }), [compactEntries, controller]);
  useEffect(() => {
    compaction.observeJournal(compactEntries);
    // A journal entry can arrive before the command's failed response switches the pill to uncertain.
  }, [compaction.observeJournal, compactEntries, compaction.phase]);

  const capFailure = useMemo(() => {
    const latestReceipt = outbox.findLast((entry) => entry.sessionPath === sessionPath);
    if (latestReceipt?.receipt?.code === "cost_cap") {
      return { key: latestReceipt.id, text: humanizeDaemonError({ code: "cost_cap", error: latestReceipt.receipt.error }) };
    }
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]!;
      if (message.role === "user") break;
      if (message.role === "assistant") {
        const reason = message.errorMessage;
        if (reason && daemonErrorCause(reason) === "cost-cap") return { key: message.id, text: humanizeDaemonError(reason) };
        break;
      }
    }
    return null;
  }, [messages, outbox, sessionPath]);
  const [readerAway, setReaderAway] = useState(false);
  // The transcript's viewport, for whatever is outside the Conversation.
  const viewportRef = useRef<TranscriptViewport | null>(null);
  const { folds: stepFolds, drawn: drawnSteps, toggle: toggleFold, show: showStep } =
    useStepFolds(timeline, sessionPath, viewportRef, () => placeLeft(controller, sessionPath)?.steps);
  // Only the newest failed turn offers Retry, and only until something newer
  // (including the retry's own echo) lands after it.
  const atHead = !bottomDropped && !isOpening && !staleHistory;
  const failedTurn = useMemo(() => capFailure || !atHead ? null : failedTurnToRetry(shownMessages), [capFailure, atHead, shownMessages]);
  const retryingRef = useRef(false);
  const retryPrompt = useCallback(async (prompt: UiMessage) => {
    // One tap, one re-run: the echo removes the action, but not before the
    // durable save resolves, so a quick second tap must not send again.
    if (!sessionPath || retryingRef.current) return;
    retryingRef.current = true;
    haptic("light");
    try {
      const receipt = await controller.retryFailedTurn(prompt, sessionPath);
      if (receipt?.state === "uncertain") showToast(UNCERTAIN_SEND_TOAST, "warn");
      else if (receipt && deliveryFailed(receipt)) showErrorToast(receipt.error);
    } catch (e) {
      showErrorToast(e);
    } finally {
      retryingRef.current = false;
    }
  }, [controller, sessionPath]);
  const handleRetry = useCallback(() => {
    if (failedTurn) return retryPrompt(failedTurn.prompt);
  }, [failedTurn, retryPrompt]);
  const openQuestionSheet = useCallback(() => setAnswerOpen(true), []);
  const refreshQuestions = useCallback(() => {
    // Where active, question polling owns background errors. An accepted answer's
    // opportunistic refresh must not leak a rejection from a void callback.
    void controller.loadSessions().catch(() => undefined);
  }, [controller]);
  // Transcript path taps open here, not in FilesSheet: chips render inside
  // message rows, far from the Files menu, and deserve the same viewer.
  const [transcriptViewerPath, setTranscriptViewerPath] = useState<
    string | null
  >(null);
  const [transcriptViewerOpen, setTranscriptViewerOpen] = useState(false);
  const handleOpenTranscriptPath = useCallback((raw: string) => {
    // Transcript prose appends :line / :line:col (docs/foo.md:42). The daemon
    // resolves the file part under the session cwd; the viewer shows the file.
    const file = raw.replace(/:\d+(?::\d+)?$/, "");
    setTranscriptViewerPath(file.length > 0 ? file : raw);
    setTranscriptViewerOpen(true);
  }, []);
  // Outbox status binds to user rows by command id where the row is our own
  // echo, and pairs newest-first by text (or image count) otherwise.
  const userRowStatus = useMemo(
    () => bindUserRowStatus(messages, outbox, sessionPath, browserPending),
    [messages, outbox, sessionPath, browserPending],
  );
  const composerDraftActions = useRef<ComposerDraftActions | null>(null);
  // Side question sheet; `question` prefills (and asks) a typed `/btw …`.
  const [btwSeed, setBtwSeed] = useState<{ question: string } | null>(null);
  const showSettings = useRef<ShowSettings>(null);
  const [dismissedCap, setDismissedCap] = useState<string | null>(null);
  const openSpending = useCallback(() => showSettings.current?.("spending"), []);
  const openSessionSettings = useCallback(() => showSettings.current?.(), []);
  const [compactPicker, setCompactPicker] = useState<{ draft: CompactDraft; current: () => boolean } | null>(null);
  const activeCompactPicker = compactPicker?.current() ? compactPicker : null;
  const [extensionQuestion, setExtensionQuestion] = useState<string | null>(null);
  const hasExtensionDialog = extensionQuestion !== null;
  const hasNativeRequest = useStoreValue(store, (s) => s.extensionDialogs.pending.length > 0);
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const [laptopOpenAttempt, setLaptopOpenAttempt] = useState<LaptopOpenAttempt | null>(null);
  const openingOnLaptop = laptopOpenAttempt?.current() === true;
  const [dismissedBackgroundWork, setDismissedBackgroundWork] = useState<string | null>(null);
  useEffect(() => {
    if (agentWorking || !backgroundWork) setDismissedBackgroundWork(null);
  }, [agentWorking, backgroundWork, sessionPath]);
  const [closeOnLaptopOpen, setCloseOnLaptopOpen] = useState(false);
  const [closedOnLaptop, setClosedOnLaptop] = useState<string | null>(null);
  // The session listing can still describe the old owner after a successful move.
  const [movedToLaptop, setMovedToLaptop] = useState<string | null>(null);
  const paletteOpen = usePaletteOpen();
  const [slashOpen, setSlashOpen] = useState(false);
  const [inputOpen, setInputOpen] = useState(false);
  const [inputCmd, setInputCmd] = useState<OmpCommand | null>(null);
  const [inputSub, setInputSub] = useState<{
    name: string;
    description?: string;
    usage?: string;
  } | null>(null);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [contextSheetOpen, setContextSheetOpen] = useState(false);
  const [recipient, setRecipient] = useState<{ path: string; generation: number; agent: ComposerSubagentTarget } | null>(null);
  const targetSubagent = recipient && recipient.path === sessionPath && recipient.generation === openGeneration ? recipient.agent : null;
  const selectTarget = useCallback((agent: ComposerSubagentTarget | null) => {
    setRecipient(agent && sessionPath ? { path: sessionPath, generation: openGeneration, agent } : null);
  }, [sessionPath, openGeneration]);

  // Require dwell time *before* asking for idle time. An idle callback can
  // otherwise fire between rapid swipes, launching reads for every chat.
  const warmupLevel = usePerformance().level;
  useEffect(() => {
    if (!sessionPath) return;
    if (warmupLevel === "saver") return;
    const token = readPairingToken();
    if (!token) return;
    const controller = new AbortController();
    const run = () => {
      if (controller.signal.aborted || document.hidden || readPairingToken() !== token) return;
      const api = new DaemonApi(token);
      if (!peekResource(token, resourceKeys.files(sessionPath, ""))) {
        const qs = new URLSearchParams({ session: sessionPath });
        void api
          .fetchJson<{ ok: boolean; cwd?: string; entries?: unknown[] }>(`/api/files?${qs}`, {
            signal: controller.signal,
          })
          .then((body) => {
            if (!controller.signal.aborted && Array.isArray(body.entries)) {
              seedResource(token, resourceKeys.files(sessionPath, ""), {
                cwd: typeof body.cwd === "string" ? body.cwd : "",
                entries: body.entries,
              });
            }
          })
          .catch(() => undefined);
      }
      if (warmupLevel === "max" && !peekResource(token, resourceKeys.changes(sessionPath))) {
        void api
          .getChanges(sessionPath, controller.signal)
          .then((data) => {
            if (!controller.signal.aborted) {
              seedResource(token, resourceKeys.changes(sessionPath), data);
            }
          })
          .catch(() => undefined);
      }
      if (!peekResource(token, resourceKeys.models())) {
        void api
          .getAvailableModels(sessionPath, controller.signal, true)
          .then((models) => {
            if (!controller.signal.aborted && models.length > 0) {
              seedResource(token, resourceKeys.models(), models, { persist: true });
            }
          })
          .catch(() => undefined);
      }
    };
    let idle: number | undefined;
    const timer = window.setTimeout(() => {
      if (typeof window.requestIdleCallback === "function") idle = window.requestIdleCallback(run, { timeout: 2500 });
      else run();
    }, 800);
    return () => {
      window.clearTimeout(timer);
      if (idle !== undefined) window.cancelIdleCallback(idle);
      controller.abort();
    };
  }, [sessionPath, warmupLevel]);
  // Each conversation's transcript stays hidden until its opening has settled (OpenReveal).
  const revealKey = `${sessionPath ?? "none"}:${openGeneration}`;
  // The composer's Stop, also offered by a running agent command (BashTool):
  // queued messages omp withdraws come back to this chat's composer.
  const [stopping, setStopping] = useState(false);
  const stopTurn = useCallback(async () => {
    if (!sessionPath) return;
    haptic("medium");
    stoppedByUser.current = true;
    setStopping(true);
    try {
      await controller.abortTurn(sessionPath, async (withdrawn, destination) => {
        const notice = await restoreWithdrawnDraft(destination.sessionPath, withdrawn, destination.namespace);
        if (notice && controller.getStore().getState().sessionPath === destination.sessionPath
          && getDraftNamespace() === destination.namespace) showToast(notice);
      });
    } catch (error) {
      setStopping(false);
      throw error;
    }
  }, [controller, sessionPath]);
  // The composer's Stop owns a `stopping` state: a tap used to give only a
  // haptic, the button looked unchanged until the turn ended, and a failed
  // stop was swallowed.
  const runStopRef = useRef<() => void>(() => undefined);
  const runStop = useCallback(() => {
    if (stopping) return;
    stopTurn().catch(() => {
      showToast("Couldn’t stop the agent.", "error", { label: "Try again", onClick: () => runStopRef.current() });
    });
  }, [stopTurn, stopping]);
  runStopRef.current = runStop;
  useEffect(() => {
    if (!agentWorking) setStopping(false);
  }, [agentWorking]);
  useEffect(() => setStopping(false), [sessionPath]);
  const ownerKind = useStoreValue(store, (s) => selectSessionAuthority(s, s.sessionPath ?? "")?.owner.kind);
  const sendBlockedMessage = sendBlockedReason(sendAllowed, ownerKind);
  const readOnlyDevice = useSyncExternalStore(
    controller.notificationInbox.subscribe, () => controller.notificationInbox.getSnapshot().canMutate === false,
  );
  // Screen-reader turn announcement. The store has no aborted flag, so Stop (this
  // callback) is the source for "stopped". Only a running->idle edge on the SAME
  // session announces, so opening or switching a chat stays silent.
  const [turnAnnouncement, setTurnAnnouncement] = useState("");
  const stoppedByUser = useRef(false);
  const turnSeen = useRef({ path: sessionPath, working: agentWorking });
  const refreshDirector = director?.refresh;
  useEffect(() => {
    const prev = turnSeen.current;
    turnSeen.current = { path: sessionPath, working: agentWorking };
    if (prev.path !== sessionPath || (!prev.working && agentWorking)) {
      stoppedByUser.current = false;
      setTurnAnnouncement("");
    } else if (prev.working && !agentWorking) {
      setTurnAnnouncement(stoppedByUser.current ? "Response stopped" : "Response complete");
      stoppedByUser.current = false;
      // Refresh on the turn edge, not on every Director context update.
      // Each response replaces the fleet object and used to start another GET.
      if (isDirectorSessionPath(sessionPath)) void refreshDirector?.();
    }
  }, [sessionPath, agentWorking, refreshDirector]);
  const transcriptActions = useMemo<TranscriptActions>(() => ({
    quote: sessionPath && !targetSubagent && sendAllowed ? (text, source) => {
      const state = store.getState();
      const draft = composerDraftActions.current;
      if (!draft || state.sessionPath !== sessionPath || state.openGeneration !== openGeneration) return false;
      const problem = draft.quote(sessionPath, text, source);
      if (problem) showToast(problem, "warn");
      return !problem;
    } : undefined,
    switchModel: () => setModelPickerOpen(true),
    editPrompt: (text) => {
      const problem = sessionPath
        ? editPlacementProblem(composerDraftActions.current, sessionPath, text)
        : "Open the conversation to edit this message.";
      if (problem) showToast(problem, "error");
    },
    stopTurn,
    dropOptimisticEcho: (commandId) => store.getState().apply({ type: "withdrawn", id: `local:${commandId}` }),
  }), [sessionPath, openGeneration, targetSubagent, sendAllowed, stopTurn, store]);
  // `/plan`, its palette row and the settings switch all land here: plan mode
  // toggles through the daemon's `plan_mode`, never as text the model reads.
  // The tap-time session is captured so a reply cannot land on another chat.
  const setPlanMode = useCallback(async (enabled: boolean): Promise<PlanModeState> => {
    if (!sessionPath) throw new Error("Open the conversation first.");
    const target = sessionPath;
    const state = await new DaemonApi(readPairingToken() ?? "").setPlanMode(target, enabled);
    controller.applyPlanModeReply(target, state);
    return state;
  }, [controller, sessionPath]);
  // The session a bare `/plan` is asking about, while plan mode is unknown.
  const [planAskPath, setPlanAskPath] = useState<string | null>(null);
  const togglePlanMode = useCallback(async (enabled?: boolean): Promise<void> => {
    if (!sessionPath) {
      showToast("No session open", "error");
      return;
    }
    const target = planToggleTarget(store.getState().planMode, enabled);
    if (target === null) {
      setPlanAskPath(sessionPath);
      return;
    }
    try {
      const state = await setPlanMode(target);
      showToast(state.enabled ? "Plan mode on" : "Plan mode off");
    } catch (e) {
      showErrorToast(e);
    }
  }, [sessionPath, setPlanMode, store]);
  const planOn = useStoreValue(store, (s) => s.planMode?.enabled === true);
  // Goal sheet; `objective` prefills from a typed `/goal …`.
  const [goalSeed, setGoalSeed] = useState<{ objective: string } | null>(null);
  const [loopOpen, setLoopOpen] = useState(false);
  const [commandResult, setCommandResult] = useState<CommandResult | null>(
    null,
  );
  const [answerOpen, setAnswerOpen] = useState(false);
  const [answerKey, setAnswerKey] = useState<string | null>(null);
  const [dismissedAsks, setDismissedAsks] = useState<readonly string[]>([]);
  const elsewhereAsk = useStoreValue(store, (s) => s.sessions.find(row => {
    if (row.path === sessionPath || !row.pendingAsk) return false;
    const key = questionKey(row);
    return key !== null && !dismissedAsks.includes(key);
  }) ?? null);
  const elsewhereAnswerSession = useStoreValue(store, (s) =>
    answerKey ? (s.sessions.find(row => questionKey(row) === answerKey) ?? null) : null);
  const elsewhereAnswerPath = elsewhereAnswerSession?.path ?? null;
  const elsewhereAskKey = elsewhereAsk && questionKey(elsewhereAsk);
  useEffect(() => {
    if (answerKey && !elsewhereAnswerSession) setAnswerKey(null);
  }, [answerKey, elsewhereAnswerSession]);
  // A slash command that prints (omp runs it locally) opens a sheet. It is NOT
  // sent as a chat message: through /api/prompt `/usage` was echoed into the
  // conversation as if the user had typed it, and its output went nowhere.
  const runPrintingCommand = useCallback(
    async (text: string): Promise<void> => {
      if (!sessionPath) return;
      const command = text.trim().split(/\s+/)[0] ?? text;
      const api = new DaemonApi(readPairingToken() ?? "");
      const current = captureVisit();
      try {
        const run = await api.runCommand(sessionPath, text.trim());
        if (!current()) return;
        if (run.output.trim()) setCommandResult({ command, title: command, ok: true, output: run.output });
        // Native background handlers acknowledge admission before printing a
        // result. Their late output is retained in this session's feedback.
        else showToast(run.agentInvoked ? "Sent to the agent" : `${command} started. Results appear in this conversation.`);
      } catch (e) {
        if (!current()) return;
        // The breakdown only prints in the daemon's own agent. A desktop
        // owner still answers get_state over its bridge: the total, at least.
        if (command === "/context" && isOwnershipError(e)) {
          try {
            const data = await api.rpc(sessionPath, "get_state", {});
            if (!current()) return;
            setCommandResult({ command, title: "Context", ok: true, data, provenance: "live" });
            return;
          } catch {
            // Fall through to the original refusal, which says why.
          }
        }
        if (!current()) return;
        setCommandResult({ command, title: command, ok: false, message: humanizeDaemonError(e), recoveryError: e });
      }
    },
    [sessionPath, captureVisit],
  );
  // /usage: the session's own figures open instantly; omp's provider quota
  // (account-wide, so it works even while the desktop owns this session) fills
  // in under them.
  const showUsageResult = useCallback(async (result: CommandResult): Promise<void> => {
    if (!sessionPath) return;
    // The pending result owns this request. Closing or replacing the sheet must
    // prevent an older quota response from patching a newer Usage visit.
    const pending: CommandResult = { ...result, limits: "loading" };
    setCommandResult(pending);
    const patch = (limits: NonNullable<CommandResult["limits"]>): void =>
      setCommandResult((previous) => (previous === pending ? { ...previous, limits } : previous));
    try {
      const run = await new DaemonApi(readPairingToken() ?? "").runCommand(sessionPath, "/usage");
      patch({ providers: parseUsageReport(run.output), raw: run.output });
    } catch (e) {
      patch({ error: humanizeDaemonError(e), recoveryError: e });
    }
  }, [sessionPath]);

  useEffect(() => {
    if (error === null) setDismissedError(null);
  }, [error]);
  // Older daemons report the deliberate retirement as an error. Suppress only
  // that notice, only during the originating visit; a real child crash still shows.
  const handoffNotice = openingOnLaptop && error === HANDOFF_CHILD_EXIT;
  // A dead child outranks whatever turn state was last reported: no footer
  // or strip may go on saying the agent is working.
  const childDied = !handoffNotice && error !== null && (error.startsWith(CHILD_DIED) || error.includes(`(${CHILD_DIED}terminated)`));
  // While the link is known down, a timeout or "can't reach" error is the
  // connection pill's to say; the red notice repeated it beside it.
  const linkDown = link.kind !== "ok";
  const visibleError = error && dismissedError !== error && !handoffNotice && !(linkDown && daemonErrorCause(error) === "connection") ? error : null;
  // The banner is where a REFUSED SEND lands (the store carries the daemon's
  // receipt text), so it goes through the same humanizer as the toasts: the raw
  // refusal names a pid and a command line, and the half worth reading is the
  // reason automatic sharing failed, not the boilerplate that says "open it on
  // your computer" to someone who just did.
  const visibleErrorText = visibleError ? humanizeDaemonError(visibleError) : null;
  useEffect(() => {
    if (!sessionPath) return;
    let cancelled = false;
    void controller.loadCommands().then((list) => {
      if (!cancelled) setRawCommands(normalizeRawCommands(list as unknown[]));
    });
    return () => {
      cancelled = true;
    };
  }, [controller, sessionPath]);
  // omp pushes the catalogue when its commands change (a reloaded plugin or
  // skill); the fetch above only runs when the session does.
  const pushedCommands = useStoreValue(store, (s) => s.availableCommands);
  useEffect(() => {
    if (pushedCommands) setRawCommands(normalizeRawCommands([...pushedCommands]));
  }, [pushedCommands]);
  // The reader last moved up by hand. A message they send takes them back to the end (SendAnchor).
  const wentUp = useRef(false);
  // Viewport edge for transcript windowing: eviction always drops the FAR end
  // (oldest pages at the live edge, newest while scrolled up), so the
  // controller must know which edge the reader sits at. Passive listener,
  // same 48px epsilon the send path uses — no layout reads beyond what the
  // scroll event already dirties.
  useEffect(() => {
    const el = document.querySelector(".chat-scroll");
    if (!(el instanceof HTMLElement)) return;
    const report = () => {
      const fromTop = el.scrollTop + el.clientHeight;
      const overflows = el.scrollHeight > el.clientHeight + 48;
      controller.setAtBottom(
        overflows ? fromTop >= el.scrollHeight - 48 : el.scrollTop > 0,
        // Lower half of what is held: the oldest end is the far one.
        overflows ? fromTop - el.clientHeight / 2 >= el.scrollHeight / 2 : false,
      );
    };
    report();
    el.addEventListener("scroll", report, { passive: true });
    wentUp.current = false;
    const offHeading = viewportRef.current?.onHeading((heading) => { wentUp.current = heading === "up"; });
    // Read only when the window is trimmed (controller `windowCap`) or moved.
    controller.setViewportMetrics(() => (el.isConnected ? {
      scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
      // A message just sent is held at the top while the reply grows into the room under it, and the view follows nothing
      // meanwhile. The end is on the screen of a reader who asks for older rows too, where the chat fits.
      awaitsNewest: viewportRef.current !== null && (viewportRef.current.isFollowing()
        || !wentUp.current && viewportRef.current.distanceFromBottom() <= 2),
      onScreen: () => {
        const { top, bottom } = el.getBoundingClientRect();
        const seen = [...el.querySelectorAll<HTMLElement>("[data-entry-id]")].filter((row) => {
          const box = row.getBoundingClientRect();
          return box.bottom > top && box.top < bottom;
        });
        // An opened run holds rows of its own; a folded one is named for its first and its last step.
        const rows = seen.filter((row) => !seen.some((other) => other !== row && row.contains(other)));
        const first = rows[0]?.dataset, last = rows.at(-1)?.dataset;
        return { first: first?.readingId ?? first?.entryId, last: last?.entryId, atEnd: el.scrollHeight - el.scrollTop - el.clientHeight <= 1 };
      },
    } : null));
    return () => {
      el.removeEventListener("scroll", report);
      offHeading?.();
      controller.setViewportMetrics(null);
    };
  }, [controller, sessionPath, openGeneration]);
  // Native command names and aliases take precedence over project templates.
  const commands = useMemo(() => buildComposerCommands(rawCommands, planOn), [rawCommands, planOn]);

  // Android WebView scrolls the whole document when a node inside an overflow
  // container takes focus, so the shell claims focus once when a session
  // opens. It MUST NOT claim it back afterwards: doing so ripped focus out of
  // the command palette and the composer, closing the keyboard mid-tap and
  // making commands unusable on a phone.
  const shellFocusedFor = useRef<string | null>(null);
  const shellRef = useCallback(
    (node: HTMLElement | null) => {
      if (!node || !sessionPath) return;
      if (shellFocusedFor.current === sessionPath) return;
      const active = document.activeElement;
      const typing =
        active instanceof HTMLElement &&
        (active.tagName === "INPUT" ||
          active.tagName === "TEXTAREA" ||
          active.isContentEditable ||
          active.closest("[role='dialog']") !== null);
      if (typing) return;
      shellFocusedFor.current = sessionPath;
      node.focus({ preventScroll: true });
    },
    [sessionPath],
  );

  // A turn a kill cut off: offered back (Continue) until the user acts on it
  // or a new turn starts. Acting is remembered locally so the cached list
  // cannot bring the notice back for a few seconds.
  const [, setInterruptionHandledTick] = useState(0);
  const interruption = sessionInterruption(summary);
  const runOwnerEpoch = useStoreValue(store, (state) => {
    const owner = selectSessionAuthority(state, state.sessionPath ?? "");
    return owner?.confidence === "confirmed" && owner.connection === "connected" ? owner.bindingEpoch : null;
  });
  const runOwner = connection === "open" && !unreachable && runOwnerEpoch !== null &&
    (ownerKind === "child" || ownerKind === "bridge") ? ownerKind : null;
  const runDaemon = useStoreValue(store, (state) =>
    selectSessionAuthority(state, state.sessionPath ?? "")?.daemonInstanceId);
  const runToken = readPairingToken();
  const runVisit = useMemo(
    () => ({ sessionPath, owner: runOwner, token: runToken }),
    [sessionPath, runOwner, runToken, runOwnerEpoch, runDaemon, openGeneration],
  );
  const currentRunVisit = useRef(runVisit);
  currentRunVisit.current = runVisit;
  const [runState, setRunState] = useState<{ visit: typeof runVisit; controls: RunControls | null }>();
  const runControls = runState?.visit === runVisit ? runState.controls : null;
  useEffect(() => {
    const { sessionPath, owner, token } = runVisit;
    if (!sessionPath || !owner) return;
    const request = new AbortController();
    void new DaemonApi(token).getRunControls(sessionPath, owner, request.signal).then(
      (controls) => {
        if (!request.signal.aborted) setRunState({ visit: runVisit, controls });
      },
      () => {
        if (!request.signal.aborted) setRunState({ visit: runVisit, controls: null });
      },
    );
    // Whether there is anything to resume can change when the first turn ends.
    return () => request.abort();
  }, [runVisit, turn]);
  const compacting = compaction.phase?.kind === "running" || compaction.phase?.kind === "uncertain";
  // Child RPC reports a message count, not resumability. An injected-only
  // transcript can have a count without a conversation for omp to continue.
  const childResumeContext = useMemo(() =>
    runOwner === "child" && runControls?.resume === true && (
      messages.some((message) => message.role === "user" && Boolean(message.sourceEntryId)) ||
      timeline.some((item) => item.kind === "marker" &&
        (item.key.startsWith("marker:compaction:") || item.key.startsWith("marker:branch:")))
    ), [runOwner, runControls?.resume, messages, timeline]);
  const canResume = runControls?.resume === true && (runOwner === "bridge" || childResumeContext) &&
    turn === "idle" && sendAllowed && !hasExtensionDialog && !compacting;
  const canDeliverQueue = runControls?.deliverQueue === true && agentWorking &&
    stopAllowed && !hasExtensionDialog && canQueue !== false &&
    (queuedMessages.steering.length > 0 || queuedMessages.followUp.length > 0);
  const [runPending, setRunPending] = useState<typeof runVisit | null>(null);
  const runRequest = useRef<{ visit: typeof runVisit } | null>(null);
  const runNativeControl = useCallback(async (action: "continue" | "deliverQueue"): Promise<boolean> => {
    if (!runVisit.sessionPath || runRequest.current?.visit === runVisit) return false;
    if (action === "continue" ? !canResume : !canDeliverQueue || stopping) return false;
    const request = { visit: runVisit };
    runRequest.current = request;
    const current = () => currentRunVisit.current === runVisit && runVisit.token === readPairingToken();
    setRunPending(runVisit);
    try {
      const api = new DaemonApi(runVisit.token);
      if (action === "continue") await api.resume(runVisit.sessionPath);
      else {
        stoppedByUser.current = true;
        if (!await api.abortAndDeliverQueue(runVisit.sessionPath)) {
          if (current()) {
            stoppedByUser.current = false;
            showToast("There is no longer a queued message waiting to run.");
          }
          return false;
        }
      }
      return current();
    } catch (error) {
      if (current()) {
        if (action === "deliverQueue") stoppedByUser.current = false;
        showErrorToast(error);
      }
      return false;
    } finally {
      if (runRequest.current === request) {
        runRequest.current = null;
        setRunPending(null);
      }
    }
  }, [runVisit, canResume, canDeliverQueue, stopping]);
  const canContinueInterrupted = sendAllowed && !compacting && !hasExtensionDialog &&
    runPending !== runVisit && (runOwner === null || (turn === "idle" && runState?.visit === runVisit));
  const continueInterrupted = useCallback(async () => {
    if (!sessionPath || !interruption || !canContinueInterrupted) return;
    const current = captureVisit();
    try {
      if (canResume) {
        if (!await runNativeControl("continue")) return;
      } else {
        // Older or cold owners cannot advertise resume; keep the explicit
        // recovery prompt, never retry with text after a native dispatch.
        const receipt = await controller.sendPrompt("Continue", [], sessionPath);
        if (!current()) return;
        if (receipt?.state === "failed") {
          showErrorToast(receipt.error);
          return;
        }
        if (receipt?.state === "uncertain") showToast(UNCERTAIN_SEND_TOAST, "warn");
      }
      markInterruptionHandled(sessionPath, interruption);
      setInterruptionHandledTick((n) => n + 1);
    } catch (e) {
      if (current()) showErrorToast(e);
    }
  }, [controller, interruption, sessionPath, canResume, canContinueInterrupted, runNativeControl, captureVisit]);
  const dismissInterrupted = useCallback(async () => {
    if (!sessionPath || !interruption) return;
    try {
      await controller.dismissInterruption(sessionPath);
      markInterruptionHandled(sessionPath, interruption);
      setInterruptionHandledTick((n) => n + 1);
    } catch (e) {
      showErrorToast(e);
    }
  }, [controller, interruption, sessionPath]);
  const reportedOnLaptop = ownerKind === undefined
    ? summary !== null && isOnLaptop(summary)
    : ownerKind === "bridge" || ownerKind === "foreign";
  const onLaptop = sessionPath !== null && closedOnLaptop !== sessionPath &&
    (reportedOnLaptop || movedToLaptop === sessionPath);
  useEffect(() => {
    if (movedToLaptop === sessionPath && reportedOnLaptop) setMovedToLaptop(null);
  }, [sessionPath, movedToLaptop, reportedOnLaptop]);
  useEffect(() => {
    if (closedOnLaptop === sessionPath && (summary || ownerKind) && !reportedOnLaptop) setClosedOnLaptop(null);
  }, [sessionPath, summary, ownerKind, closedOnLaptop, reportedOnLaptop]);

  const openOnLaptop = useCallback(async () => {
    if (!sessionPath || store.getState().sessionPath !== sessionPath || laptopOpenRequest.current?.current()) return;
    laptopOpenRequest.current?.poll.abort();
    const current = captureVisit();
    const request = { poll: new AbortController(), current };
    laptopOpenRequest.current = request;
    setLaptopOpenAttempt(request);
    try {
      const opened = await new DaemonApi(readPairingToken()).openOnLaptop(sessionPath, {
        signal: request.poll.signal,
        onQueued: () => { if (current()) showToast(LAPTOP_OPEN_QUEUED); },
      });
      if (!current()) return;
      if (store.getState().error === HANDOFF_CHILD_EXIT) store.getState().setError(null);
      showToast(laptopOpenedText(opened), "success");
      setClosedOnLaptop(null);
      setMovedToLaptop(sessionPath);
      void controller.loadSessions().catch(() => undefined);
    } catch (e: unknown) {
      if (current()) showErrorToast(e);
    } finally {
      if (laptopOpenRequest.current === request) {
        laptopOpenRequest.current = null;
        setLaptopOpenAttempt(null);
      }
    }
  }, [sessionPath, store, controller, captureVisit]);

  const live = useMemo(() => {
    const model = summary
      ? (shortModel(summary.model as string | null | undefined) ?? undefined)
      : undefined;
    const ctx = summary ? getCtxPercent(summary) : null;
    return {
      model,
      contextPercent: typeof ctx === "number" ? ctx : undefined,
      agentWorking,
    };
  }, [summary, agentWorking]);

  // The exact request is the only in-chat surface for routed questions.
  // A listing can still say Waiting after the desktop accepts an answer.
  const questionOwner = ownerKind ?? summary?.sessionState?.owner.kind;
  const nativeQuestionRoute = hasNativeRequest || questionOwner === "child" || questionOwner === "bridge"
    || (questionOwner === undefined && summary?.bridge === true);
  const filePendingAsk = nativeQuestionRoute ? undefined : summary?.pendingAsk;

  // A single-select question is answered by the quick-reply chips in the chat
  // flow itself; opening the modal sheet on top would hide them.
  const quickAskVisible = pendingQuickQuestion(messages, filePendingAsk) !== null;

  // A needs-input notification reopens a routed question in its own sheet,
  // or the listing's fallback if only the file question is available.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const state = window.history.state as Record<string, unknown> | null;
    const isNeedsInputTap = state?.notificationKind === "needs_input";
    if (isNeedsInputTap && (nativeQuestionRoute || filePendingAsk)) {
      if (nativeQuestionRoute) window.dispatchEvent(new CustomEvent("extension-dialog:show"));
      else if (!quickAskVisible) setAnswerOpen(true);
      // Clear notificationKind so back/forth nav does not re-trigger
      try {
        const nextState = { ...state };
        delete nextState.notificationKind;
        window.history.replaceState(nextState, "", window.location.href);
      } catch { }
    }
  }, [filePendingAsk, quickAskVisible, nativeQuestionRoute]);

  // Without a routed request, keep the listing fallback for file-only questions.
  const laptopAsk = !nativeQuestionRoute && summary !== null && sessionStatus(summary) === "waiting";
  const localDecision = laptopAsk || hasExtensionDialog || !!summary?.sessionState?.pendingApproval;
  // The dock has one attention slot. Notification history and passive status
  // belong in Activity; never let them compete with a live decision.
  const showInterruption = !!interruption && !agentWorking && !localDecision;
  const showAgents = !localDecision && !showInterruption && (agents.working > 0 || agents.needsYou > 0);
  const showElsewhereAsk = elsewhereAsk && elsewhereAskKey && !localDecision && !showInterruption && !showAgents && !compaction.phase;
  const showBackground = !showAgents && !showInterruption && !agentWorking && !elsewhereAsk
    && !localDecision && !compaction.phase && backgroundWork && dismissedBackgroundWork !== `${sessionPath ?? ""}:${backgroundWork}`;
  const dockBusy = !!(localDecision || showInterruption || showAgents || showElsewhereAsk || showBackground || compaction.phase);
  const laptopAskKey = laptopAsk && filePendingAsk
    ? `${summary.path}\u0000${filePendingAsk.id ?? filePendingAsk.question ?? ""}\u0000${filePendingAsk.index ?? 0}`
    : null;
  const localAnswerOpen = laptopAsk && answerOpen;
  const answerSheetOpen = localAnswerOpen || elsewhereAnswerPath !== null;
  const shownLaptopAskRef = useRef<string | null>(null);
  useEffect(() => {
    if (!laptopAsk) {
      setAnswerOpen(false);
      return;
    }
    if (laptopAskKey === null || shownLaptopAskRef.current === laptopAskKey) return;
    shownLaptopAskRef.current = laptopAskKey;
    if (!quickAskVisible) setAnswerOpen(true);
  }, [laptopAsk, laptopAskKey, quickAskVisible]);

  useEffect(() => {
    if (!laptopAsk && !summary?.bridge) return;
    // Laptop Ask progress lives in the listing, not the chat stream. A single
    // post-answer fetch can hit the SWR cache before the next question lands.
    controller.startSessionsPolling();
    void controller.loadSessions().catch(() => undefined);
    return () => controller.stopSessionsPolling();
  }, [laptopAsk, summary?.bridge, controller]);

  // INVARIANT: arrivingIds tracks ids that ARRIVED at the live tail, never
  // during render. The previous implementation mutated a ref inside useMemo,
  // which is a render side effect: StrictMode double-invoke adds ids twice and
  // React may discard/recompute a memo at will. Bookkeeping now lives in a
  // layout effect so the render stays pure; the effect walks backwards from the
  // tail and stops at the first already-seen id, so a prepended history page
  // (head insert) yields an empty fresh set and mounts silently. That is
  // required for scroll anchoring: rows that start at opacity 0 are invisible
  // and the browser skips them when choosing an anchor, so the viewport would
  // jump by the height of the inserted page.
  const seenMessageIdsRef = useRef<Set<string> | null>(null);
  const prevSessionPathRef = useRef<string | null>(null);
  const [arrivingIds, setArrivingIds] = useState<Set<string>>(
    () => new Set<string>(),
  );
  useLayoutEffect(() => {
    // Session switch: the store clears messages to [] before the history fetch,
    // so the first non-empty page (empty -> 50) must NOT animate. Invalidate
    // seen so the next effect treats that page as pre-existing. If messages is
    // already populated at switch time (rare), snapshot it directly.
    if (prevSessionPathRef.current !== sessionPath) {
      prevSessionPathRef.current = sessionPath;
      if (messages.length === 0) {
        seenMessageIdsRef.current = null;
      } else {
        seenMessageIdsRef.current = new Set(messages.map(slotOf));
      }
      setArrivingIds((prev) => (prev.size === 0 ? prev : new Set<string>()));
      // When we invalidated (empty case) the next invocation will populate
      // seen; otherwise we already did. Either way nothing animates this frame.
      if (messages.length === 0) return;
      if (seenMessageIdsRef.current !== null) return;
    }
    if (seenMessageIdsRef.current === null) {
      // The first page that is not empty is what the chat opened with, never an arrival. An empty
      // one seeds nothing: StrictMode runs this effect twice at a session switch, and the second
      // run used to seed from the still-empty list, so the page that followed was all "new".
      if (messages.length > 0) seenMessageIdsRef.current = new Set(messages.map(slotOf));
      return;
    }
    const ids = messages.map(slotOf);
    const seen = seenMessageIdsRef.current;
    const fresh = new Set<string>();
    for (let i = ids.length - 1; i >= 0; i--) {
      const id = ids[i];
      if (seen.has(id)) break;
      fresh.add(id);
    }
    for (const id of ids) seen.add(id);
    // Entrance must fire exactly once per newly-arrived message and never
    // replay. fresh holds only tail arrivals since last commit; update state
    // only when it differs to avoid an extra render per token when messages
    // is unchanged (the effect does not run then anyway, but guards the
    // prepend case where fresh is empty yet prev already is).
    setArrivingIds((prev) => {
      if (fresh.size === 0) return prev.size === 0 ? prev : new Set<string>();
      if (prev.size === fresh.size) {
        let same = true;
        for (const id of fresh)
          if (!prev.has(id)) {
            same = false;
            break;
          }
        if (same) return prev;
      }
      return fresh;
    });
  }, [messages, sessionPath]);
  // Each visit owns a fresh viewport. ReadingPosition restores only an
  // interrupted read, never another chat's scroll offset or following state.

  // Provisional live edge for turns the daemon only sees as file growth
  // (foreign-driven: laptop TUI, where tokens live in that process's memory
  // and the file gets commits). The token flow owns the edge when present;
  // otherwise the partial tail is the only live signal, and it beats silence.
  const provisional = useMemo(
    () =>
      streamingPresent || !partialText
        ? null
        : provisionalTextFromPartial(partialText),
    [streamingPresent, partialText],
  );

  // The transcript edge shows exactly ONE state. The settled marker
  // (`data-edge="settled"` on the newest reply) derives from committed turns
  // only, so without this gate it claims completion while a turn is mid-flight
  // (foreign-driven especially: no child event stream exists, hence
  // no agentWorking) and then visibly streams more.
  // A dead child has no live edge, whatever the last reported turn state says.
  const liveEdge = !childDied && (agentWorking || streamingPresent || partialText !== null);
  // The optimistic echo of a message the reader just sent: the send scroll's trigger.
  const tailMessage = shownMessages.at(-1);
  const tailEchoId = tailMessage?.role === "user" && tailMessage.id.startsWith("local:") ? tailMessage.id : null;
  useLayoutEffect(() => {
    if (tailEchoId) wentUp.current = false;
  }, [tailEchoId]);
  // The live run at the transcript tail hosts the step being written; any
  // other position (a marker or a queued prompt below it) keeps them apart.
  const tailItem = timeline.at(-1);
  const liveRunKey = liveEdge && tailItem?.kind === "run" && tailItem.messages.at(-1)?.id === lastAssistantId ? tailItem.key : null;
  // The first thought belongs to the very same slot as the text that may
  // follow it. Mount it there straight away, not under a separate tail host.
  const liveProse = prose ?? (liveRunKey ? null : openingThought);

  const jumpRequest = useRef(0);
  const handleJump = useCallback((entryId: string) => {
    closePanels();
    const request = ++jumpRequest.current;
    const currentVisit = captureVisit();
    const isCurrent = () => currentVisit() && request === jumpRequest.current;
    // Keep the target protected until React lays it out and scrolling settles.
    window.setTimeout(async () => {
      if (!isCurrent()) return;
      const viewport = viewportRef.current;
      const scroller = viewport?.scrollRef.current;
      if (!viewport || !scroller) return;
      // Two frames: React commits the rows, then they lay out.
      const drawn = () => new Promise<void>((resolve) => {
        window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve()));
      });
      try {
        let [target] = readTargets(scroller, [entryId]);
        if (!target) {
          const revealed = await controller.revealEntry(entryId, isCurrent);
          if (!isCurrent()) return;
          if (revealed !== "revealed") {
            showToast(revealed === "off-branch"
              ? "That turn is on another branch. Use ⋯ → Go here to continue from it."
              : "That turn is too far back to load here");
            return;
          }
          await drawn();
          if (!isCurrent()) return;
          [target] = readTargets(scroller, [entryId]);
          // Behind "N earlier steps" there is no row to go to: a search hit on such a step left the chat at its end.
          const hit = target ? undefined : store.getState().messages.find((message) => message.sourceEntryId === entryId);
          if (hit && showStep(slotOf(hit))) {
            await drawn();
            if (!isCurrent()) return;
            [target] = readTargets(scroller, [entryId]);
          }
          if (!target) return;
        }
        const { element } = target;
        await scrollToTarget(viewport, element);
        if (isCurrent()) flashTarget(element);
      } finally {
        controller.releaseRevealedEntry(entryId, isCurrent);
      }
    }, 200);
  }, [controller, captureVisit, showStep, store]);

  // A Messages search hit opens the chat AT the matched message: App leaves
  // its entry id in the history entry, consumed once the first page lands.
  const jumpedTo = useRef<string | null>(null);
  useEffect(() => {
    if (isOpening || !sessionPath || messages.length === 0) return;
    const state = window.history.state as Record<string, unknown> | null;
    const entryId = state?.jumpToEntry;
    if (typeof entryId !== "string" || state?.path !== sessionPath) return;
    const key = `${sessionPath}\u0000${entryId}`;
    if (jumpedTo.current === key) return;
    jumpedTo.current = key;
    try {
      const nextState = { ...state };
      delete nextState.jumpToEntry;
      window.history.replaceState(nextState, "", window.location.href);
    } catch { }
    handleJump(entryId);
  }, [isOpening, sessionPath, messages.length, handleJump]);

  const canWriteInPlace = useStoreValue(store, selectCanRetryInPlace);
  const redoPlan = useMemo(
    () => planRedo(shownMessages, { atHead, running: liveEdge, sendAllowed, offline: link.kind !== "ok", canWriteInPlace }),
    [shownMessages, atHead, liveEdge, sendAllowed, link.kind, canWriteInPlace],
  );
  const redoBusy = useRef(false);
  const tryAgain = useCallback(async () => {
    if (!redoPlan || redoPlan.disabled || !sessionPath || redoBusy.current) return;
    redoBusy.current = true;
    const current = captureVisit();
    haptic("light");
    try {
      const authed = readPairingToken() ?? "";
      // Recover the photos before cutting anything: a missing one must abort, not lose the turn.
      const images = await loadMessageImages(redoPlan.prompt, (path) => fetch(path, { headers: authed ? { Authorization: `Bearer ${authed}` } : {} }));
      const state = store.getState();
      if (!current() || state.evictedBottom || state.isOpening || state.staleHistory || state.agentWorking) return;
      const latest = state.messages.findLast(message => message.role === "user");
      if (latest?.sourceEntryId !== redoPlan.entryId || (redoPlan.kind === "in-place" && !selectCanRetryInPlace(state))) return;
      const branch = await redoTurn(new DaemonApi(authed), controller, {
        current,
        kind: redoPlan.kind,
        entryId: redoPlan.entryId,
        sessionPath,
        text: redoPlan.prompt.text,
        images,
      });
      if (branch) showToast("Opened a branch to try again");
    } catch (e) {
      if (current()) showErrorToast(e);
    } finally {
      redoBusy.current = false;
    }
  }, [captureVisit, controller, redoPlan, sessionPath, store]);
  // "Try with another model…": the picker's next successful switch runs the redo.
  const redoAfterModel = useRef<string | null>(null);
  const tryWithAnotherModel = useCallback(() => {
    if (!redoPlan || redoPlan.disabled) return;
    redoAfterModel.current = redoPlan.entryId;
    setModelPickerOpen(true);
  }, [redoPlan]);
  const handleBranched = useCallback((newPath: string) => {
    showToast("Opening new branch");
    void controller.openSession(newPath);
  }, [controller]);
  const directorVisit = useMemo(() => ({}), [sessionPath, openGeneration]);
  const isDirector = Boolean(directorMode || isDirectorSessionPath(sessionPath));
  const [directorProfileOpen, setDirectorProfileOpen] = useState(false);
  const [directorFleetOpen, setDirectorFleetOpen] = useState(false);
  useEffect(() => {
    if (isDirector && !sessionPath && director?.sessionPath) {
      void controller.openSession(director.sessionPath);
    }
  }, [isDirector, sessionPath, director?.sessionPath, controller]);
  useDirectorDestination(!isDirector && sessionPath ? {
    origin: { path: sessionPath, id: summary?.id, title: summary ? sessionTitle(summary) : "Conversation", visit: directorVisit },
    insert: (text) => {
      const state = store.getState();
      const editor = composerDraftActions.current;
      if (!editor || !sendAllowed || targetSubagent || state.sessionPath !== sessionPath || state.isOpening ||
        state.openGeneration !== openGeneration || state.staleHistory) return "Open the original chat and choose its main agent first.";
      return editor.insertBrief(sessionPath, text);
    },
  } : null);
  const messageActions = useMessageActions({ messages, sessionPath, onBranched: handleBranched });
  const { bind: bindMessage, open: openReply, edit: editMessage } = messageActions;
  // A tree move reloads only this conversation. Prepared text uses the same
  // review inbox as native extensions, preserving any draft already being typed.
  const handleMovedHere = useCallback(
    (target: string, editorText?: string, askReanswerCommitted = false) => {
      if (controller.getStore().getState().sessionPath !== target) return;
      showToast(askReanswerCommitted ? "Answer updated, continuing" : "Moved back here");
      void controller.reloadBranch();
      if (editorText) {
        try { controller.prepareEditorDraft(target, editorText); }
        catch { showToast("History changed, but prepared text could not be saved", "error"); }
      }
    },
    [controller],
  );
  // `/export` from the phone: omp renders the HTML, the phone saves it (a
  // download in a browser, the share sheet in the app).
  const [exporting, setExporting] = useState(false);
  const exportConversation = useCallback(async () => {
    if (!sessionPath) return;
    setExporting(true);
    try {
      const { blob, fileName } = await new DaemonApi(readPairingToken() ?? "").exportHtml(sessionPath);
      if (!fileSaveMode(fileName, blob.type)) {
        showToast("This device can't save files from the app", "warn");
        return;
      }
      await saveBlob(blob, fileName);
    } catch (e) {
      showErrorToast(e);
    } finally {
      setExporting(false);
    }
  }, [sessionPath]);
  // New chat goes home with this folder preselected (still changeable), so no chat is created in a folder the person did not see.
  const cwd = summary?.cwd;
  const handleOpenPicker = useCallback(
    (picker: NonNullable<OmpCommand["picker"]>) => {
      if (picker === "model") setModelPickerOpen(true);
      else if (picker === "agents") openWorkspace("agents");
      else if (picker === "timeline" || picker === "todo") openWorkspace("tasks");
      else if (picker === "btw") setBtwSeed({ question: "" });
      else if (picker === "next") setBtwSeed({ question: "/next" });
      else if (picker === "call") {
        const problem = startCall(sessionPath);
        if (problem) showToast(problem, "warn");
      }
      else if (picker === "goal") setGoalSeed({ objective: "" });
      else if (picker === "plan") void togglePlanMode();
      else if (picker === "files") openWorkspace("files");
      else if (picker === "export") void exportConversation();
      // omp's /settings is the session's own settings, not the app's.
      else if (picker === "settings") openSessionSettings();
      else if (picker === "new-session") openNewSession(cwd);
      // The recents drawer became the session switcher.
      else if (picker === "recent") openSwitcher();
    },
    [sessionPath, togglePlanMode, exportConversation, cwd, openSessionSettings],
  );
  // The workspace tabs live outside this screen (App mounts the panel) but
  // act on this chat: jumping, opening a branch, moving back in place,
  // drafting an agent reply.
  const workspaceHost = useMemo<WorkspaceHost>(() => ({
    controller,
    jumpTo: handleJump,
    onBranched: handleBranched,
    editMessage,
    onMovedHere: handleMovedHere,
    prepareAgentResponse: (target, context) => {
      if (controller.getStore().getState().sessionPath !== target) return "The main session changed. Reopen this agent and try again.";
      const composer = composerDraftActions.current;
      return composer ? composer.prepareAgentResponse(target, context) : "The composer isn’t available. Close the workspace and try again.";
    },
  }), [controller, handleJump, handleBranched, editMessage, handleMovedHere]);
  useProvideWorkspaceHost(workspaceHost);

  const optionalStyles = useMemo(() => optionalCompactStyles(commands), [commands]);
  const openCompact = useCallback((draft: CompactDraft = { style: "auto" }) => {
    if (!sessionPath) { showToast("No session open", "error"); return; }
    setCompactPicker({ draft, current: captureVisit() });
  }, [sessionPath, captureVisit]);
  const runCompaction = useCallback((choice: CompactionChoice, onAdmit: () => void): boolean => {
    if (!sessionPath || store.getState().sessionPath !== sessionPath || agentWorking || compacting) return false;
    const current = captureVisit();
    // Only explicit summaries can be reconciled from a new journal marker.
    const journal = choice.style === "auto" || choice.style === "shake" ? undefined : compactionEvidence();
    onAdmit();
    void compaction.run(choice, journal).then((outcome) => {
      if (current() && outcome.kind === "failed") showErrorToast(outcome.error);
    });
    return true;
  }, [sessionPath, store, agentWorking, compacting, captureVisit, compaction.run, compactionEvidence]);
  const [forkConfirm, setForkConfirm] = useState<{ visit: typeof runVisit; current: () => boolean } | null>(null);
  const forkRequest = useRef<{ path: string } | null>(null);
  const canStopAndFork = (runOwner === "child" || runOwner === "bridge") && agentWorking && stopAllowed && sendAllowed &&
    !hasExtensionDialog && !stopping && runPending !== runVisit;
  const requestStopAndFork = useCallback(() => {
    if (canStopAndFork) setForkConfirm({ visit: runVisit, current: captureVisit() });
  }, [runVisit, canStopAndFork, captureVisit]);
  const forkConversation = useCallback(async (mode: "idle" | "stop", commandTitle: string) => {
    if (!sessionPath || forkRequest.current?.path === sessionPath) return;
    const operation = { path: sessionPath };
    forkRequest.current = operation;
    const visit = captureVisit();
    const nonce = ++navigationRequest.current;
    const current = () => visit() && nonce === navigationRequest.current;
    const token = readPairingToken();
    if (mode === "stop") {
      stoppedByUser.current = true;
      setStopping(true);
    }
    try {
      const result = await new DaemonApi(token).fork(sessionPath, mode);
      if (!result.cancelled && readPairingToken() === token) void controller.loadSessions();
      if (!current()) return;
      if (result.cancelled) {
        setCommandResult({ command: commandTitle, title: commandTitle, ok: false, message: "Fork cancelled" });
        return;
      }
      setCommandResult({ command: commandTitle, title: "Forked", ok: true, data: result, message: `Opened ${result.sessionPath}` });
      showToast("Forked, opening the copy");
      void controller.openSession(result.sessionPath);
    } catch (error) {
      if (!current()) return;
      if (mode === "stop") stoppedByUser.current = false;
      setCommandResult({ command: commandTitle, title: commandTitle, ok: false, message: humanizeDaemonError(error), recoveryError: error });
    } finally {
      if (forkRequest.current === operation) forkRequest.current = null;
      if (mode === "stop" && current()) setStopping(false);
    }
  }, [sessionPath, captureVisit, controller]);


  const handlePaletteRun = useCallback(
    async (cmd: OmpCommand, subName?: string) => {
      const compact = parseCompactionDraft(cmd.name.replace(/^\/+/, "").toLowerCase(), subName ?? "", optionalCompactStyles([cmd]));
      if (compact && cmd.source === "builtin") { openCompact(compact); return; }
      // Resolve subcommands for any shape that carries them, including RPC rows.
      let effective: OmpCommand = cmd;
      if (subName) {
        const resolved = resolveDrill(cmd, subName);
        if (resolved) {
          effective = resolved;
        } else if (cmd.subcommands?.some((s) => s.name === subName)) {
          showToast("Unknown subcommand", "error");
          return;
        } else {
          // Preserve the terminal’s argument parsing for unlisted subcommands.
          effective = {
            ...cmd,
            name: `${cmd.name} ${subName}`,
            shape: "prompt" as const,
          };
        }
      } else if (cmd.shape === "drill") {
        // Drill without a sub selection is incomplete — the full palette
        // already handles this, but direct calls should be no-ops.
        return;
      }

      if (effective.shape === "pick" && effective.picker) {
        handleOpenPicker(effective.picker);
        return;
      }
      if (effective.shape === "compose") {
        setInputCmd(effective);
        setInputSub(null);
        setInputOpen(true);
        return;
      }
      if (effective.shape === "rpc" && effective.rpc) {
        if (!sessionPath) {
          // Two words say nothing — tell the user what is missing.
          showToast("No session open", "error");
          return;
        }
        const rpcName = effective.rpc;
        const commandTitle = `/${effective.name.replace(/^\/+/, "")}`;
        if (rpcName === "fork") {
          if (canStopAndFork) requestStopAndFork();
          else await forkConversation("idle", commandTitle);
          return;
        }
        if (rpcName === "clear_context") {
          try {
            await new DaemonApi(readPairingToken() ?? "").clearContext(sessionPath);
            showToast("Context cleared", "info");
            void controller.reloadHistory();
          } catch (error) {
            showErrorToast(error);
          }
          return;
        }
        const changesSession = rpcName === "branch";
        const currentVisit = captureVisit();
        const request = changesSession ? ++navigationRequest.current : null;
        const currentNavigation = () => currentVisit() && request === navigationRequest.current;
        try {
          const token = readPairingToken() ?? "";
          const api = new DaemonApi(token);
          if (rpcName === "branch") {
            const msgs = await api.getBranchMessages(sessionPath);
            if (!currentNavigation()) return;
            if (!msgs.length) {
              setCommandResult({
                command: commandTitle,
                title: commandTitle,
                ok: false,
                message: "No user message to branch from",
              });
              return;
            }
            const entryId = msgs[msgs.length - 1]?.entryId ?? msgs[0]?.entryId;
            if (!entryId) {
              setCommandResult({
                command: commandTitle,
                title: commandTitle,
                ok: false,
                message: "No branch point",
              });
              return;
            }
            const res = await api.branch(sessionPath, entryId);
            if (!currentNavigation()) return;
            // omp hands back the text of the message you branched at so the
            // editor can restore it. Seed it as the new session's draft.
            seedDraft(res.sessionPath, res.text);
            setCommandResult({
              command: commandTitle,
              title: "Branched",
              ok: true,
              data: res,
              message: `Opened ${res.sessionPath}`,
            });
            showToast("Branched, opening new session");
            void controller.openSession(res.sessionPath);
            return;
          }
          if (rpcName === "set_fast_mode") {
            // /fast status uses OMP's printing command so Ultrafast is not
            // collapsed into the boolean used by on/off/toggle.
            const verb = subName?.toLowerCase();
            if (verb === "on") {
              const data = await api.rpc(sessionPath, rpcName, {
                enabled: true,
              });
              setCommandResult({
                command: "/fast on",
                title: "Fast mode on",
                ok: true,
                data,
                message: "Fast mode enabled",
              });
              showToast("Fast mode enabled");
              return;
            }
            if (verb === "off") {
              const data = await api.rpc(sessionPath, rpcName, {
                enabled: false,
              });
              setCommandResult({
                command: "/fast off",
                title: "Fast mode off",
                ok: true,
                data,
                message: "Fast mode disabled",
              });
              showToast("Fast mode disabled");
              return;
            }
            // Bare /fast or /fast toggle — toggle from current state.
            let current = false;
            try {
              const st = await api.getState(sessionPath);
              current = Boolean(
                (st as unknown as Record<string, unknown>).fastModeEnabled,
              );
            } catch {
              current = false;
            }
            const next = !current;
            const data = await api.rpc(sessionPath, rpcName, { enabled: next });
            setCommandResult({
              command: commandTitle,
              title: next ? "Fast mode on" : "Fast mode off",
              ok: true,
              data,
              message: next ? "Fast mode enabled" : "Fast mode disabled",
            });
            showToast(next ? "Fast mode enabled" : "Fast mode disabled");
            return;
          }
          const data = await api.rpc(sessionPath, rpcName, {});
          if (!currentVisit()) return;
          const titleMap: Record<string, string> = {
            get_session_stats: "Usage",
            get_state: "Context",
          };
          const title = titleMap[rpcName] ?? commandTitle;
          const isStatsOrContext =
            rpcName === "get_session_stats" || rpcName === "get_state";
          const result: CommandResult = {
            command: commandTitle,
            title,
            ok: true,
            data: rpcName === "get_session_stats"
              ? sessionUsageReport(data, selectSessionCost(store.getState())) : data,
            ...(isStatsOrContext ? { provenance: "live" as const } : {}),
          };
          if (commandTitle === "/usage") void showUsageResult(result);
          else setCommandResult(result);
          return;
        } catch (e) {
          if (changesSession && !currentNavigation()) return;
          // /usage, /stats and /context must never surface an ownership error — fall back to local derived stats.
          const rpcFallsBack =
            rpcName === "get_session_stats" || rpcName === "get_state";
          if (rpcFallsBack && isOwnershipError(e)) {
            if (!currentVisit()) return;
            const derived = deriveStats(messages);
            const stats = rpcName === "get_session_stats"
              ? sessionUsageReport(derived, selectSessionCost(store.getState())) : derived;
            const derivedTitle = rpcName === "get_state" ? "Context" : "Usage";
            const result: CommandResult = {
              command: commandTitle,
              title: derivedTitle,
              ok: true,
              data: stats,
              provenance: "derived",
            };
            if (commandTitle === "/usage") void showUsageResult(result);
            else setCommandResult(result);
            return;
          }
          setCommandResult({
            command: `/${effective.name.replace(/^\/+/, "")}`,
            title: `/${effective.name.replace(/^\/+/, "")}`,
            ok: false,
            message: humanizeDaemonError(e),
            recoveryError: e,
          });
          return;
        }
      }
      if (effective.shape === "prompt") {
        // No source gate: the RPC prompt path runs skills AND builtin slash
        // commands (rpc-mode tries tryRunRpcSkillCommand, then
        // executeAcpBuiltinSlashCommand). Refusing non-skills here bounced a
        // pile of working builtins to "Runs in the desktop TUI".
        if (!sessionPath) return;
        const promptText = `/${effective.name.replace(/^\/+/, "")}`;
        // A builtin prints into a sheet; only a skill is a message to the agent.
        if (effective.source === "builtin") {
          await runPrintingCommand(promptText);
          return;
        }
        try {
          // A picked skill is a message like a typed one: it honours Steer |
          // Queue mid-turn (without a delivery the daemon steered, so Queue
          // was ignored) and joins Up-recall once accepted.
          const receipt = await controller.sendPrompt(
            promptText,
            [],
            sessionPath,
            () => recordPromptHistory(promptText),
            deliveryForSend(agentWorking, sendMode, canQueue),
          );
          if (receipt?.state === "uncertain")
            showToast(UNCERTAIN_SEND_TOAST, "warn");
          else if (receipt && deliveryFailed(receipt))
            showErrorToast(receipt.error);
        } catch (e) {
          showErrorToast(e);
        }
        return;
      }
    },
    [sessionPath, controller, store, captureVisit, handleOpenPicker, messages, showUsageResult,
      openCompact, agentWorking, sendMode, canQueue, canStopAndFork, requestStopAndFork,
      forkConversation, runPrintingCommand],
  );
  useEffect(() => {
    if (!sessionPath) return;
    const selection = takeStartedCommand?.(sessionPath);
    if (selection) void handlePaletteRun(selection.command, selection.subcommand);
  }, [sessionPath, takeStartedCommand, handlePaletteRun]);

  // The menu and the header gauge open the same Usage surface as /usage.
  const openUsage = (): void => void handlePaletteRun(classifyCommand({ name: "usage", source: "builtin" }));

  const handleRunCommand = useCallback(
    (cmd: OmpCommand, subName?: string) => {
      // The inline slash palette lists top-level commands only and has no
      // subcommand UI, so a drill command arrives here with no subName and
      // handlePaletteRun returns immediately. Tapping /todo, /mcp, /memory,
      // /security, /marketplace, /ssh, /plugins and eight others did nothing at
      // all — no sheet, no toast, no feedback. Hand them to the full palette,
      // already drilled in, which is where the subcommand list lives.
      if (cmd.shape === "drill" && !subName) {
        openPalette(cmd);
        return;
      }
      void handlePaletteRun(cmd, subName);
    },
    [handlePaletteRun],
  );

  const handleInputSubmit = useCallback(
    async (text: string) => {
      if (!inputCmd) return;
      const trimmed = text.trim();
      // An empty submit is legitimate when every argument is optional — the
      // sheet only allows it in that case, and refusing here would silently
      // swallow /advisor dump and /todo done.
      if (!trimmed && requiresArgument(inputCmd.hint)) return;
      if (inputCmd.rpc) {
        if (!sessionPath) return;
        const rpcName = inputCmd.rpc;
        const commandTitle = `/${inputCmd.name.replace(/^\/+/, "")}`;
        try {
          const api = new DaemonApi(readPairingToken() ?? "");
          if (rpcName === "set_session_name") {
            await api.rpc(sessionPath, rpcName, { name: trimmed });
            // The header follows at once; the listing catches up on its own
            // refresh (and the transcript's title_change entry agrees). A chat
            // opened from a search hit is not in the listing: its header reads
            // its own fetched row, which nothing else updates.
            store.getState().setSessionTitle(sessionPath, trimmed);
            setOwnRow((row) => (row?.path === sessionPath ? { ...row, title: trimmed } : row));
            showToast(`Renamed to “${trimmed}”`, "success");
          } else {
            const data = await api.rpc(sessionPath, rpcName, { name: trimmed });
            setCommandResult({
              command: commandTitle,
              title: commandTitle,
              ok: true,
              data,
            });
          }
        } catch (e) {
          // Never the raw daemon text: an ownership refusal carries a pid and
          // a command line.
          setCommandResult({
            command: commandTitle,
            title: commandTitle,
            ok: false,
            message: humanizeDaemonError(e),
            recoveryError: e,
          });
        }
        return;
      }
      // Same as the prompt branch: builtins with a hint reach the model through
      // the RPC prompt path too, so there is no source to gate on. /review,
      // /handoff and /export used to collect your text and then refuse to send.
      if (!sessionPath) return;
      const full = `/${inputCmd.name.replace(/^\/+/, "")} ${trimmed}`.trim();
      // A builtin prints into a sheet; only a skill is a message to the agent.
      if (inputCmd.source === "builtin") {
        await runPrintingCommand(full);
        return;
      }
      try {
        // Same delivery and history as the prompt branch above.
        const receipt = await controller.sendPrompt(
          full,
          [],
          sessionPath,
          () => recordPromptHistory(full),
          deliveryForSend(agentWorking, sendMode, canQueue),
        );
        if (receipt?.state === "uncertain")
          showToast(UNCERTAIN_SEND_TOAST, "warn");
        else if (receipt && deliveryFailed(receipt))
          showErrorToast(receipt.error);
      } catch (e) {
        showErrorToast(e);
      }
    },
    [inputCmd, sessionPath, controller, store, agentWorking, sendMode, canQueue, runPrintingCommand],
  );
  const handleRename = useCallback(() => {
    setInputCmd(classifyCommand({ name: "rename", source: "builtin", input: { hint: "New name" } }));
    setInputSub(null);
    setInputOpen(true);
  }, []);

  // The palette is mounted by App; this chat contributes its commands.
  const slashSource = useMemo(
    () => ({ commands, live, onRun: (cmd: OmpCommand, sub?: string) => void handlePaletteRun(cmd, sub) }),
    [commands, live, handlePaletteRun],
  );
  useProvideSlashCommands(slashSource);

  const liveTurn = useLiveTurn(controller);
  // The newest turn's footer is live while anything about it is reported in
  // flight: a running turn, a file-growth tail, a retry wait, a compaction.
  // Uncertain state (offline, a dead child) is never reported as working.
  const tailLive = !childDied && liveTurn !== null;
  // A streamed reply can contain prose followed by a tool. That step already
  // has its own work fold even before the timeline sees a committed run.
  const liveWorkShown = liveRunKey !== null || streamingTool;
  const turnSummaries = useMemo(() => summarizeTurns(timeline), [timeline]);
  const appearance = useAppearance();
  const bubbles = appearance.messageStyle === "bubbles";
  const { turnModels, turnStarts, tailOpen, tailModel } = useMemo(() => turnHeads(timeline), [timeline]);
  // Every Tool calls mode folds each settled turn's work into its groups (the mode picks what a group holds);
  // the live turn keeps its groups inline, the newest one previewing.
  const foldLive = useLiveWhileSheetOpen(liveEdge);
  const previousFoldRef = useRef<ReturnType<typeof foldTurnWork> | null>(null);
  const { folded: workFolded, workHidden, steps: workSteps, preSteps: preWorkSteps, worked: workedTurns } = useMemo(
    () => {
      const next = foldTurnWork(
        timeline,
        turnSummaries,
        foldLive,
        filePendingAsk,
        previousFoldRef.current,
      );
      previousFoldRef.current = next;
      return next;
    },
    [timeline, turnSummaries, foldLive, filePendingAsk],
  );
  // The newest turn's footer: inline after its last item, unless that turn
  // is still open. A user message after it means the open turn is a new one
  // with nothing to show yet.
  const { tailTurnIndex, tailIsUser } = useMemo(() => {
    let lastTurn = -1;
    for (const index of turnSummaries.keys()) lastTurn = Math.max(lastTurn, index);
    let lastUser = -1;
    timeline.forEach((item, index) => {
      if (item.kind === "message" && item.message.role === "user") lastUser = index;
    });
    return { tailTurnIndex: lastTurn > lastUser ? lastTurn : -1, tailIsUser: lastUser === timeline.length - 1 && lastUser >= 0 };
  }, [turnSummaries, timeline]);
  // Mid-flight with the state unknown (offline, child gone): the footer keeps
  // its actions but claims neither a duration nor a stop.
  // A child that died after its turn finished leaves that turn settled: only
  // a turn that was still open when it died loses its duration.
  const tailUnsettled = liveEdge || (childDied && liveTurn !== null);

  const messageCountForJump = messages.length + (streamingVisible ? 1 : 0);
  const fallback = sessionModel?.modelFallback;
  // Native events can precede their journal receipt. Keep their reason visible
  // until that exact durable entry is painted, without guessing an event identity.
  const fallbackNotice = fallback && !timeline.some(item => item.kind === "marker" && item.key === `marker:fallback:${fallback.entryId}`)
    ? { kind: "marker" as const, ...modelFallbackMarker(fallback, "live-model-fallback", fallback.at ?? 0) }
    : null;
  // After a tree move everything read so far can belong to the turns left behind: there is a conversation above.
  const chatEmpty = historyCursor === null && timeline.length === 0 && !fallbackNotice && messages.length === 0 && pendingSends.length === 0 && !streamingPresent && !isOpening;

  const renderRun = useCallback(
    (item: Pick<Extract<WorkItem, { kind: "run" }>, "key" | "messages" | "continued" | "reply">) => {
      const isLiveTail = liveEdge && item.messages.at(-1)?.id === lastAssistantId;
      return (
        <WorkFold
          stretchKey={item.key}
          messages={item.messages}
          live={isLiveTail}
          toolsLive={isLiveTail}
          latestThought={latestThoughtId !== null && item.messages.some((message) => message.id === latestThoughtId)}
          continued={item.continued}
          reply={item.reply}
          liveMessageId={lastAssistantId}
          sessionPath={sessionPath}
          pendingAsk={filePendingAsk}
          onOtherQuestion={openQuestionSheet}
          onAnswerSent={refreshQuestions}
        />
      );
    },
    [liveEdge, lastAssistantId, sessionPath, latestThoughtId, filePendingAsk, openQuestionSheet, refreshQuestions],
  );

  // A reconnect publishes ownership, link, model and command updates in
  // separate commits. None should walk the history window and reconstruct
  // every turn's wrappers. Keep the live fragment outside this memo.
  const { localEntries } = pendingPresentation;
  const savedRows = useMemo(() => {
    const renderFooter = (summary: TurnSummary, settled: boolean, durationShown: boolean) => {
      const redoable = settled && !failedTurn && redoPlan?.replyId != null && summary.reply?.id === redoPlan.replyId;
      return (
        <ReplyFooter
          summary={summary}
          settled={settled}
          durationShown={durationShown}
          onMore={openReply}
          onTryAgain={redoable ? tryAgain : undefined}
          onTryAnotherModel={redoable ? tryWithAnotherModel : undefined}
          tryAgainDisabled={redoable && redoPlan.disabled}
          tokensPerSecond={settled && summary.reply?.id === lastTextAssistantId ? turnTokenRate(messages) : null}
        />
      );
    };

    const rows: ReactNode[] = [];
    timeline.forEach((item, index) => {
      const gap = { marginTop: scaledGap(transcriptGap(index > 0 ? timeline[index - 1]! : null, item)) };
      // A turn with many narrated steps keeps its newest and folds the rest behind one line.
      const fold = stepFolds.starts.get(index);
      // Beside the rows, also when they are shown: inside the first of them it was another line once tapped, and the one under
      // the thumb was gone.
      if (fold) rows.push(<div key={`fold:${fold.key}`} style={gap}><FoldedSteps fold={fold} onToggle={toggleFold} /></div>);
      if (stepFolds.hidden.has(index)) return;
      const summaryForTurn = turnSummaries.get(index);
      const settled = !(index === tailTurnIndex && tailUnsettled);
      const footer = summaryForTurn && !(tailLive && index === tailTurnIndex) ? (
        <div key="footer" style={{ marginTop: scaledGap(TURN_FOOTER_GAP) }}>
          {/* Asked once the turn is over: until then its files are still being written. */}
          {settled && sessionPath && summaryForTurn.reply ? (
            <div className={cn("mt-1 mb-2 empty:hidden", bubbles && AGENT_THREAD)}>
              <MadeFiles key={slotOf(summaryForTurn.reply)} session={sessionPath} reply={summaryForTurn.reply} writes={summaryForTurn.writes}
                startedAt={summaryForTurn.startedAt} onOpen={handleOpenTranscriptPath} />
            </div>
          ) : null}
          {renderFooter(summaryForTurn, settled, workedTurns.has(index))}
        </div>
      ) : null;
      const turnModel = turnModels.get(index);
      const head = bubbles
        ? (turnStarts.has(index) ? <SenderLine model={turnStarts.get(index)} /> : null)
        : turnModel ? <TurnModel model={turnModel} /> : null;
      const preStepsHere = preWorkSteps.get(index);
      const preSteps = preStepsHere ? (
        <div className={cn("mb-2", bubbles && AGENT_THREAD)}>
          <TurnWorkFold
            work={preStepsHere}
            sessionPath={sessionPath}
            latestThought={latestThoughtId !== null && preStepsHere.items.some((w) => w.messages.some((m) => m.id === latestThoughtId))}
          />
        </div>
      ) : null;
      const stepsHere = workSteps.get(index);
      // A group after a message's text sits below it; a run's group stands in the run's place.
      const steps = stepsHere ? (
        <div className={cn(item.kind === "message" && "mt-2", bubbles && AGENT_THREAD)}>
          <TurnWorkFold
            work={stepsHere}
            sessionPath={sessionPath}
            latestThought={latestThoughtId !== null && stepsHere.items.some((w) => w.messages.some((m) => m.id === latestThoughtId))}
          />
        </div>
      ) : null;
      const row = item.kind === "message" ? (
        // A flex column: the user bubble aligns itself to the end.
        <div key={slotOf(item.message)} className="flex flex-col" style={gap} data-user-turn={item.message.role === "user" ? "" : undefined}>
          {head}
          {preSteps}
          <TranscriptMessage
            timing={controller.promptTiming}
            animate={!item.message.eagerMarkdown && arrivingIds.has(slotOf(item.message))}
            nearTail={index >= timeline.length - 3}
            bindings={bindMessage(item.message)}
            message={item.message}
            sessionPath={sessionPath}
            rowStatus={userRowStatus.get(item.message.id)}
            localPendingEntry={localEntries.get(item.message)}
            onOpenPath={handleOpenTranscriptPath}
            toolsLive={liveEdge && item.message.id === lastAssistantId}
            finalReply={item.message.role === "assistant" && item.message.id === lastTextAssistantId}
            latestThought={item.message.id === latestThoughtId}
            hideWork={workHidden.has(index)}
            onRetry={item.message.id === failedTurn?.failedId ? handleRetry : undefined}
            retryDisabled={item.message.id === failedTurn?.failedId && (liveEdge || !sendAllowed)}
          />
          {steps}
          {userRowStatus.get(item.message.id)?.refused ? (
            <div className="mt-4">
              <RefusalNote onEdit={item.message.sourceEntryId ? () => editMessage(item.message) : undefined} />
            </div>
          ) : null}
          {(() => {
            // When omp fails a turn without writing an assistant error row to JSONL,
            // the durable receipt (`agent_failed`) still knows why; render it inline
            // where the reply would be instead of stopping in silence.
            const errored = !capFailure ? userRowStatus.get(item.message.id)?.errored : null;
            if (!errored) return null;
            const raw = (errored.receipt?.error ?? errored.error ?? "").replace(/^agent_failed(?::\s*|$)/, "").trim();
            const view = classifyTurnError({ errorMessage: raw || undefined, stopReason: "error" });
            if (!view || view.hidden) return null;
            const isLatest = index === timeline.length - 1;
            return (
              <div className="mt-1">
                <TurnError
                  view={view}
                  raw={raw}
                  onRetry={isLatest && view.retryable ? () => void retryPrompt(item.message) : undefined}
                  retryDisabled={isLatest && (liveEdge || !sendAllowed)}
                />
              </div>
            );
          })()}
        </div>
      ) : item.kind === "run" ? (
        workFolded.has(index) ? (
          // Summary mode: the run's work lives in its stretch's group, drawn here when the stretch starts here.
          steps ? <div key={item.key} data-testid="chat-message" data-entry-id={item.messages[0]?.sourceEntryId} data-reading-id={item.messages.at(-1)?.sourceEntryId} className="min-w-0" style={gap}>{head}{steps}</div> : null
        ) : (
          <div key={item.key} data-testid="chat-message" className="min-w-0" style={gap}>
            {head}
            <div className={bubbles ? AGENT_THREAD : undefined}>
              {item.key === liveRunKey ? (
                <LiveWorkFold
                  store={store}
                  stretchKey={item.key}
                  messages={item.messages}
                  sessionPath={sessionPath}
                  liveMessageId={lastAssistantId}
                  pendingAsk={filePendingAsk}
                  onOtherQuestion={openQuestionSheet}
                  onAnswerSent={refreshQuestions}
                />
              ) : renderRun(item)}
            </div>
          </div>
        )
      ) : item.kind === "edits" ? (
        workFolded.has(index) ? (
          steps ? <div key={item.key} data-entry-id={item.messages[0]?.sourceEntryId} data-reading-id={item.messages.at(-1)?.sourceEntryId} style={gap}>{head}{steps}</div> : null
        ) : liveEdge && item.messages.at(-1)?.id === lastAssistantId ? null : (
          <div key={item.key} style={gap}>
            {head}
            <EditSummary messages={item.messages} />
          </div>
        )
      ) : item.kind === "retry" ? (
        <div key={item.key} style={gap}>
          <RetryNotice
            messages={item.messages}
            recovered={item.recovered}
            live={autoRetry && item.messages.at(-1)?.id === lastAssistantId ? autoRetry : null}
            onCancel={retryCancellable ? cancelRetry : undefined}
          />
        </div>
      ) : item.kind === "marker" && item.icon === "model" && !item.detail && turnModels.has(index + 1) ? (
        // Only a generic switch duplicates the turn's model label; fallback explanations must remain readable.
        null
      ) : (
        <div key={item.key} style={gap}>
          <TranscriptMarkers item={item} />
        </div>
      );
      // A keyed Fragment, not `footer ? [row, footer] : row`: the footer
      // appearing when a turn settles swapped the row between a keyed
      // child and an index-keyed array, remounting the reply that had
      // just finished streaming (reparse, a one-frame height jump).
      rows.push(<Fragment key={item.kind === "message" ? slotOf(item.message) : item.key}>{row}{footer}</Fragment>);
    });
    if (liveProse) {
      // Match the keyed Fragment and row shape above. Separate arrays, even
      // with identical child keys, would discard the live DOM at commit.
      const slot = slotOf(liveProse);
      const head = !tailOpen ? null : bubbles ? <SenderLine model={liveProse.model ?? tailModel} />
        : liveProse.model && tailModel !== undefined && liveProse.model !== tailModel ? <TurnModel model={liveProse.model} /> : null;
      rows.push(
        <Fragment key={slot}>
          <div key={slot} className="flex flex-col" style={{ marginTop: scaledGap(tailIsUser ? 16 : 4) }}>
            {head}
            {null}
            <TranscriptMessage timing={controller.promptTiming} stream={store} message={liveProse} bindings={{}} animate={false}
              sessionPath={sessionPath} nearTail toolsLive finalReply latestThought onOpenPath={handleOpenTranscriptPath} />
          </div>
          {null}
        </Fragment>,
      );
    }
    return rows;
  }, [
    controller, liveProse, tailOpen, tailModel, tailIsUser,
    timeline, stepFolds, toggleFold, turnSummaries, tailLive, tailTurnIndex, tailUnsettled, workedTurns,
    turnModels, bubbles, turnStarts, preWorkSteps, workSteps, workHidden, workFolded, sessionPath,
    latestThoughtId, arrivingIds, bindMessage, userRowStatus, localEntries, handleOpenTranscriptPath,
    liveEdge, lastAssistantId, lastTextAssistantId, failedTurn, handleRetry, sendAllowed, capFailure,
    retryPrompt, liveRunKey, store, filePendingAsk, openQuestionSheet, refreshQuestions, renderRun,
    autoRetry, retryCancellable, cancelRetry, redoPlan, openReply, editMessage, tryAgain, tryWithAnotherModel, messages,
  ]);

  // The composer's Send path for this conversation. Extracted so a plugin's
  // prompt takes the same route (slash-command routing, receipts, outbox).
  const sendFromComposer = async (
    text: string,
    images: { data: string; mimeType: string }[],
    target: string | null,
    onSaved: () => Promise<boolean> | void,
    delivery?: PromptDelivery,
    agentReference?: boolean,
    fromPlugin = false,
  ): Promise<void> => {
    const trimmed = text.trim();
    const route = routeComposerText(text, commands, images.length > 0, agentReference);
    const pluginRefusal = fromPlugin ? pluginPromptRefusal(text, { kind: "open", commands }) : null;
    if (pluginRefusal !== null) throw new Error(pluginRefusal);
    if (route.kind === "compact-picker") {
      void onSaved();
      openCompact();
      return;
    }
    if (route.kind === "compact") {
      if (!runCompaction(route.choice, onSaved)) throw new Error("Wait for the current turn or compaction to finish.");
      return;
    }
    if (route.kind === "invalid-compaction") throw new Error(route.message);
    if (route.kind === "invalid-side-question") throw new Error(route.message);
    if (route.kind === "side-question") {
      void onSaved();
      setBtwSeed({ question: route.question });
      return;
    }
    if (route.kind === "invalid-goal" || route.kind === "invalid-call" || route.kind === "terminal-only") throw new Error(route.message);
    if (route.kind === "call") {
      // A refusal keeps the draft and says why above it.
      const problem = startCall(target ?? sessionPath);
      if (problem) throw new Error(problem);
      void onSaved();
      return;
    }
    if (route.kind === "goal-op") {
      if (route.op !== "show") {
        await controller.runGoal(route.op);
        showToast(route.op === "pause" ? "Goal paused" : route.op === "resume" ? "Goal resumed" : "Goal dropped");
      } else setGoalSeed({ objective: "" });
      void onSaved();
      return;
    }
    if (route.kind === "goal") {
      void onSaved();
      setGoalSeed({ objective: route.objective });
      return;
    }
    if (!agentReference && /^\/plan(?:\s|$)/i.test(text.trim()) && images.length === 0) {
      const task = text.trim().replace(/^\/plan\b\s*/i, "");
      const arg = task.toLowerCase();
      if (arg === "" || arg === "on" || arg === "off") {
        void onSaved();
        void togglePlanMode(arg === "" ? undefined : arg === "on");
        return;
      }
      // `/plan <task>`, as in omp: plan mode first, then the task as a message.
      // A refusal keeps the draft; never let the task run with write access.
      if (target && target !== sessionPath) throw new Error("The conversation changed. Send the plan again.");
      const visit = captureVisit();
      if (!(await setPlanMode(true)).enabled) throw new Error("Plan mode didn’t turn on, so the task wasn’t sent.");
      if (!visit()) throw new Error("The conversation changed before the plan was sent.");
      await controller.sendPrompt(task, [], sessionPath, onSaved, delivery);
      return;
    }
    if (route.kind === "native") {
      const native = commands.find((c) => c.native && c.name === route.name);
      void onSaved();
      if (native) void handlePaletteRun(native);
      return;
    }
    if (route.kind === "command") {
      void onSaved();
      void runPrintingCommand(text);
      return;
    }
    if (route.kind === "shell") {
      const shellPath = target ?? sessionPath;
      if (!shellPath) return;
      const current = captureVisit();
      await import("./tools");
      if (!current()) throw new Error("The conversation changed before the command started.");
      const accepted = requestTerminalRun({
        id: Date.now(), sessionPath: shellPath, command: route.command,
        excludeFromContext: route.excludeFromContext, isCurrent: current,
      });
      openWorkspace("terminal");
      try { await accepted; }
      catch (error) {
        if (current()) showErrorToast(error);
        throw error;
      }
      await onSaved();
      return;
    }
    if (isDirector) {
      let promptText = text;
      let promptImages = images;
      const quoted = director?.pendingContext;
      if (quoted) {
        const originLabel = quoted.origin?.title
          ? `"${quoted.origin.title}"${quoted.origin.path ? ` (${quoted.origin.path})` : ""}`
          : "another chat";
        const snippet = quoted.source.text.trim().slice(0, 1600);
        promptText = `[Discussing reply from ${originLabel}]\n${snippet ? `> ${snippet.replace(/\n/g, "\n> ")}\n\n` : ""}${text}`;
        const quotedImgs = quoted.source.images
          .map((uri) => {
            const match = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(uri);
            return match ? { mimeType: match[1]!, data: match[2]! } : null;
          })
          .filter((img): img is { data: string; mimeType: string } => img !== null);
        if (quotedImgs.length > 0) {
          promptImages = [...quotedImgs, ...images].slice(0, 8);
        }
      }
      let resolvedTarget = target && target !== "__director__" ? target : sessionPath;
      if (!resolvedTarget && director) {
        resolvedTarget = await director.ensureSession();
        await controller.openSession(resolvedTarget);
      }
      await controller.sendPrompt(
        promptText,
        promptImages,
        resolvedTarget,
        // Only a saved message has used the quote up: cleared before sending,
        // it was lost when Director could not be reached, and the restored
        // text went out on the next try without what it was asking about.
        () => {
          if (quoted) director?.clearPendingContext(quoted);
          return onSaved();
        },
        delivery,
      );
      return;
    }
    await controller.sendPrompt(
      text,
      images,
      target ?? sessionPath,
      onSaved,
      delivery,
    );
  };
  const pluginSend = useRef({ send: sendFromComposer, delivery: undefined as PromptDelivery | undefined });
  pluginSend.current = { send: sendFromComposer, delivery: deliveryForSend(agentWorking, sendMode, canQueue) };
  useEffect(() => {
    if (!sessionPath) return;
    return setOpenChatSender(sessionPath, (text) => pluginSend.current.send(text, [], sessionPath, async () => true, pluginSend.current.delivery, false, true));
  }, [sessionPath]);
  const pluginSessionJson = useMemo(() => (summary ? JSON.stringify(toPluginSession(summary)) : null), [summary]);
  useEffect(() => {
    pluginHost.setOpenSession(pluginSessionJson ? JSON.parse(pluginSessionJson) : null);
  }, [pluginSessionJson]);
  useEffect(() => () => pluginHost.setOpenSession(null), []);

  const handleOpenModelPicker = useCallback(() => setModelPickerOpen(true), []);
  const handleOpenOnComputer = useMemo(
    () => (sessionPath && !isPhoneMode() ? () => { void openOnLaptop(); } : undefined),
    [sessionPath, openOnLaptop],
  );
  const handleCloseOnComputer = useMemo(
    () => (onLaptop ? () => setCloseOnLaptopOpen(true) : undefined),
    [onLaptop],
  );
  const handleReloadHistory = useCallback(() => { void controller.reloadHistory(); }, [controller]);
  const handleOpenWorkspace = useCallback(() => openWorkspace(), []);
  const handleNewChat = useCallback(() => openNewSession(cwd), [cwd]);
  const handleOpenGoal = useCallback(() => setGoalSeed({ objective: "" }), []);
  const handleOpenLoop = useCallback(() => setLoopOpen(true), []);
  // Between repeats there is no turn whose end would clear the Stop button.
  const pauseLoop = useCallback(async () => {
    await stopTurn();
    if (!store.getState().agentWorking) setStopping(false);
  }, [stopTurn, store]);
  // `/loop off` ends a loop in any state; a bare `/loop` would start one when none is on.
  const endLoop = useCallback(async () => {
    if (!sessionPath) return;
    await new DaemonApi(readPairingToken() ?? "").runCommand(sessionPath, "/loop off");
    setLoopOpen(false);
  }, [sessionPath]);
  const handleOpenContext = useCallback(() => setContextSheetOpen(true), []);
  const handleOpenPreview = useCallback(() => setPreviewOpen(true), []);
  const headerModelLabel = useMemo(() => {
    // The held state names the model first; the listing row covers a cold open.
    const model = sessionModel?.model ?? (typeof summary?.model === "string" ? summary.model : null);
    const level = sessionModel?.thinkingLevel;
    return model ? modelChipLabel(model, level && level !== "inherit" ? level : sessionModel?.effectiveThinkingLevel) : "";
  }, [sessionModel, summary]);
  const headerContextPercent = contextPercent ?? (summary ? getCtxPercent(summary) : null);
  const headerContextTokens = contextTokens?.used ?? (summary ? rowUsage(summary)?.usedTokens : undefined);
  const headerContextWindow = contextTokens?.window ?? (summary ? rowUsage(summary)?.windowTokens : undefined);
  const headerProject = cwd ? projectName(cwd) : null;

  const handleOpenDirectorProfile = useCallback(() => setDirectorProfileOpen(true), []);
  const handleOpenDirectorFleet = useCallback(() => setDirectorFleetOpen(true), []);
  const handleDirectorMentionChat = useCallback(
    (chat: DirectorFleetChat) => {
      const targetKey = sessionPath ?? "__director__";
      const snippet = `Regarding "${chat.title}" (${chat.path}): `;
      const problem = editPlacementProblem(composerDraftActions.current, targetKey, snippet);
      if (problem) showToast(problem, "error");
    },
    [sessionPath],
  );

  // omp goes on in a copy when another omp has the chat open. Its newer turns
  // are in no transcript but the copy's, so the original has to say so.
  const linkedChat = summary?.continuedIn
    ? { path: summary.continuedIn, label: "Continued in a copy", action: "Open copy", testId: "view-copy" }
    : summary?.parentSession
      ? {
          path: summary.parentSession,
          label: summary.continued ? "Continued in a copy" : "Branched chat",
          action: "View original",
          testId: "view-original",
        }
      : null;

  const feedbackReader = (
    <ChatFeedback key={`updates:${sessionPath}`} store={store} messages={messages} reader={extensionReader}
      quiet={!!targetSubagent || dockBusy || !!linkedChat}
      activity={<>
        {summary?.linkOutdated ? <OutdatedExtension /> : null}
        <ChatInboxStrip controller={controller} sessionPath={sessionPath} atLatest={false} />
        <FloatingNeedsYouCard controller={controller} sessionPath={sessionPath} />
        {compactOffer || compaction.phase ? <CompactPill phase={compaction.phase} offer={compactOffer}
          onCompact={() => { extensionReader.current?.close(); openCompact(); }} onDismissOutcome={compaction.dismissOutcome} /> : null}
        <NotificationNudge store={store} />
      </>}
    />
  );

  const renderPagerHeader = useCallback(
    (tracking: Parameters<React.ComponentProps<typeof SessionPager>["header"]>[0]) =>
      isDirector ? (
        <DirectorHeader
          sessionPath={sessionPath}
          store={store}
          controller={controller}
          activeStep={liveTurn?.currentStep ?? null}
          onOpenProfile={handleOpenDirectorProfile}
          onOpenFleet={handleOpenDirectorFleet}
        />
      ) : (
        <SessionHeader
          store={store}
          sessionPath={sessionPath}
          summary={summary}
          connection={connection}
          controller={controller}
          onRename={handleRename}
          onOpenModelPicker={handleOpenModelPicker}
          onOpenSessionSettings={openSessionSettings}
          onOpenOnComputer={handleOpenOnComputer}
          openOnComputerDisabled={openingOnLaptop}
          onCloseOnComputer={handleCloseOnComputer}
          closeOnComputerDisabled={agentWorking || openingOnLaptop}
          onReload={handleReloadHistory}
          onOpenActivity={() => extensionReader.current?.open()}
          linkStatus={linkDown || staleHistory ? (
            <HiddenUnderPanels>
              <ConnectionPill inline indicator={link} staleHistory={staleHistory !== null} onRetry={() => void controller.reloadHistory()} />
            </HiddenUnderPanels>
          ) : null}
          onOpenContext={sessionPath ? handleOpenContext : undefined}
          onOpenPreview={handleOpenPreview}
          modelLabel={headerModelLabel}
          contextPercent={headerContextPercent}
          contextTokens={headerContextTokens}
          contextWindow={headerContextWindow}
          cost={sessionCost}
          onOpenUsage={openUsage}
          tracking={tracking}
          onOpenWorkspace={handleOpenWorkspace}
          onNewChat={handleNewChat}
          project={headerProject}
        >
          <GoalChip store={store} onOpen={handleOpenGoal} />
          <PlanChip store={store} onOpen={openSessionSettings} />
          <LoopChip store={store} onOpen={handleOpenLoop} />
        </SessionHeader>
      ),
    [
      isDirector,
      liveTurn?.currentStep,
      handleOpenDirectorProfile,
      handleOpenDirectorFleet,
      store,
      sessionPath,
      summary,
      connection,
      controller,
      handleRename,
      handleOpenModelPicker,
      openSessionSettings,
      handleOpenOnComputer,
      openingOnLaptop,
      handleCloseOnComputer,
      agentWorking,
      handleReloadHistory,
      link.kind,
      staleHistory,
      handleOpenContext,
      handleOpenPreview,
      headerModelLabel,
      headerContextPercent,
      headerContextTokens,
      headerContextWindow,
      sessionCost,
      openUsage,
      handleOpenWorkspace,
      handleNewChat,
      headerProject,
      handleOpenGoal,
    ],
  );

  return (
    <main
      className="relative flex h-[calc(100dvh-var(--kb,0px))] flex-col overflow-hidden bg-background outline-none"
      data-director-room={isDirector ? "" : undefined}
      style={isDirector ? dotAccentStyle(director?.accent ?? "blue") : undefined}
      ref={shellRef}
      tabIndex={-1}
    >
      {sessionPath ? (
        <CloseOnLaptopDialog
          open={closeOnLaptopOpen}
          onOpenChange={setCloseOnLaptopOpen}
          sessionPath={sessionPath}
          title={summary ? sessionTitle(summary) : "Conversation"}
          project={summary ? projectLabel(summary) : null}
          onClosed={() => {
            setClosedOnLaptop(sessionPath);
            setMovedToLaptop(null);
            void controller.loadSessions().catch(() => undefined);
            void controller.reloadHistory();
          }}
        />
      ) : null}

      {/* Turn end for a screen reader: the transcript updates silently
          otherwise. Visually hidden; only a running-to-idle edge fills it. */}
      <span role="status" aria-live="polite" data-testid="turn-announcement" className="sr-only">{turnAnnouncement}</span>
      <ChatOpening visit={revealKey}>
        <SessionPager
          sessionPath={sessionPath}
          controller={controller}
          disableWorkspace={isDirector}
          // The header renders inside the pager, which owns the tracking and
          // panel reads: a badge or page change repaints the bar, not this whole
          // screen. Re-rendering the chat then raced its first pin to the bottom
          // and left the newest message 65px above the edge (verify-sync,
          // verify-switch-landing).
          header={renderPagerHeader}
        >
          <TranscriptActionsContext.Provider value={transcriptActions}>
            <Conversation
              key={revealKey}
              streaming={streamingPresent}
              className="relative min-h-0 flex-1"
            >
              {/* Recovery stays reachable without resizing a pinned transcript. */}
              <InNoticeSlot>
                <HiddenUnderPanels>
                  <div className="pointer-events-none flex w-full flex-col items-center gap-2 empty:hidden">
                    {capFailure && capFailure.key !== dismissedCap && !slashOpen ? (
                      <div className="pointer-events-auto w-full rounded-xl shadow-[var(--shadow-float)]">
                        <Notice tone="warning" testId="chat-cost-cap" action={{ label: "Spending caps", onClick: openSpending }}
                          onDismiss={() => setDismissedCap(capFailure.key)}>{capFailure.text}</Notice>
                      </div>
                    ) : null}
                    {visibleErrorText && !slashOpen && !(capFailure && daemonErrorCause(visibleError) === "cost-cap") ? (
                      <div className="pointer-events-auto w-full rounded-xl shadow-[var(--shadow-float)] motion-safe:animate-[fade-in_var(--dur-slow)_var(--ease-smooth)]">
                        <Notice
                          tone="danger"
                          testId="chat-error"
                          // Setup and access failures need their exact destination, not a
                          // history reload that cannot repair credentials or select a model.
                          action={daemonErrorCause(visibleError) === "cost-cap" ? { label: "Spending caps", onClick: openSpending } : errorRecoveryAction(visibleError, () => setModelPickerOpen(true)) ?? {
                            label: "Reload",
                            onClick: () => {
                              setDismissedError(visibleError);
                              void controller.reloadHistory();
                            },
                          }}
                          onDismiss={() => setDismissedError(visibleError)}
                        >
                          {visibleErrorText}
                        </Notice>
                      </div>
                    ) : null}
                    {exporting ? (
                      <div className="pointer-events-auto w-full rounded-xl shadow-[var(--shadow-float)]">
                        <Notice tone="info" testId="chat-exporting">Preparing export…</Notice>
                      </div>
                    ) : null}
                    {isDirector ? <ConnectionPill indicator={link} staleHistory={staleHistory !== null} onRetry={() => void controller.reloadHistory()} /> : null}
                  </div>
                </HiddenUnderPanels>
              </InNoticeSlot>
              <OpeningPosition
                controller={controller}
                target={viewportRef}
                drawn={drawnSteps}
                sessionPath={sessionPath}
                rowsReady={!isOpening}
                plainRows={liveEdge || provisional || pendingSends.length ? 0 : plainRows}
                hasEarlier={historyCursor !== null}
              >
                <TranscriptContent
                  sessionPath={sessionPath}
                  // The transcript is the app's output surface: without a live region a
                  // screen reader never hears the agent reply. `polite` so it does not
                  // interrupt, `aria-busy` while a turn is still streaming.
                  aria-busy={liveEdge}
                  aria-live="polite"
                  // No gap: each item carries its own top margin (parts/spacing.ts).
                  // Bottom clearance for the jump-to-latest button comes and goes with
                  // the button (TranscriptContent).
                  className={cn(
                    // Clears the floating header pills (SessionHeader): 56px row + safe area.
                    "mx-auto flex w-full max-w-[48rem] flex-col justify-start pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] pt-[calc(env(safe-area-inset-top)+4.5rem)]",
                    // An empty chat centres its hero in the whole transcript area.
                    chatEmpty && "min-h-full",
                  )}
                  // Both pan axes: a sideways swipe on the transcript pages to the
                  // next tab (SessionPager); pan-y alone pinned it to the chat.
                  scrollClassName="chat-scroll no-scrollbar [touch-action:pan-x_pan-y]"
                >
                  {chatEmpty ? (
                    isDirector ? (
                      <DirectorHero
                        onPick={(text) => {
                          const targetKey = sessionPath ?? "__director__";
                          const problem = editPlacementProblem(composerDraftActions.current, targetKey, text);
                          if (problem) showToast(problem, "error");
                        }}
                      />
                    ) : (
                      <EmptyChatHero
                        project={summary?.cwd ? projectLabel(summary) : null}
                        onPick={(text) => {
                          const problem = sessionPath ? editPlacementProblem(composerDraftActions.current, sessionPath, text) : "Open the conversation first.";
                          if (problem) showToast(problem, "error");
                        }}
                      />
                    )
                  ) : (
                    <>
                      {/* Earlier history loads by itself as the reader approaches the top,
                  including a span dropped to save memory: nothing to press. */}
                      <EarlierPage
                        hasEarlier={historyCursor !== null}
                        connected={connection === "open"}
                        paused={unreachable}
                        loading={loadingEarlier}
                        messageCount={savedCount}
                        onPrefetchEarlier={prefetchEarlier}
                        onLoadEarlier={loadEarlier}
                      />
                      {savedRows}
                      {/* The mirror of LoadEarlier: a window that dropped its newest rows
                  reads them back by cursor as the reader nears the end (loadLater). */}
                      <LoadLater
                        hasLater={bottomDropped}
                        cursor={evictedBottomAfter}
                        connected={connection === "open"}
                        paused={unreachable}
                        onLoadLater={loadLater}
                      />
                      {fallbackNotice ? (
                        <div className="mt-4" role="status">
                          <TranscriptMarkers item={fallbackNotice} />
                        </div>
                      ) : null}

                      {streamingVisible && !liveProse && !liveRunKey ? (
                        <div style={{ marginTop: scaledGap(tailIsUser ? 16 : 4) }}>
                          <StreamingRun store={store} sessionPath={sessionPath} opensTurn={tailOpen} previousModel={tailModel}
                            pendingAsk={filePendingAsk} onOtherQuestion={openQuestionSheet} onAnswerSent={refreshQuestions} />
                        </div>
                      ) : null}

                      {isOpening && !agentWorking ? (
                        <div className="mt-4">
                          <ThinkingLine label="Opening session…" />
                        </div>
                      ) : null}

                      {provisional && !streamingPresent ? (
                        <div style={{ marginTop: scaledGap(tailIsUser ? 16 : 12) }}>
                          <PartialLine text={provisional} />
                        </div>
                      ) : null}

                      {tailLive && liveTurn && (!liveWorkShown || liveTurn.action !== undefined) ? (
                        // When a live WorkFold is already speaking above, don't duplicate
                        // a second live timer/status line underneath (unless a retry action
                        // needs its Cancel button).
                        <div style={{ marginTop: scaledGap(tailIsUser && !streamingVisible && !provisional ? 16 : TURN_FOOTER_GAP) }}>
                          <TurnFooter
                            running
                            startedAt={liveTurn.startedAt}
                            currentStep={liveTurn.currentStep}
                            stepShown={liveWorkShown && liveTurn.state === "running"}
                            action={liveTurn.action}
                            activityAt={liveTurn.activityAt}
                          />
                        </div>
                      ) : null}
                    </>
                  )}
                  {/* After the rows, inside the transcript: the send scroll (chat/SendAnchor.tsx). */}
                  <SendAnchor
                    sentId={tailEchoId}
                  />
                </TranscriptContent>
              </OpeningPosition>
              <StreamFollow store={store} />
              <ReaderAway onChange={setReaderAway} />
              <SessionControls
                show={showSettings}
                navigation={{
                  controller,
                  messageCount: messageCountForJump,
                  hidden: isOpening || messages.length === 0 || hasExtensionDialog || localAnswerOpen ||
                    paletteOpen || inputOpen || commandResult !== null || modelPickerOpen || transcriptViewerOpen ||
                    activeCompactPicker !== null || slashOpen,
                }}
                settings={{
                  onStateChanged: store.getState().setSessionModel,
                  sessionModelHint: sessionModel,
                  sessionPath,
                  project: summary ? projectLabel(summary) : null,
                  cwd: cwd ?? undefined,
                  compactionEvidence,
                  planMode: planOn,
                  onSetPlanMode: setPlanMode,
                  onOpenModelPicker: () => setModelPickerOpen(true),
                }}
              />
            </Conversation>
          </TranscriptActionsContext.Provider>

          {messageActions.sheet}

          {/* pan-y: a sideways drag in the composer edits text, never pages. */}
          <div className="shrink-0 touch-pan-y">
            {targetSubagent && sessionPath ? (
              <TargetedReply
                store={store}
                sessionPath={sessionPath}
                agent={targetSubagent}
                above={<>
                  <ActiveAgentsPill store={store} sessionPath={sessionPath} onOpenAgents={openAgentsTab} targetAgent={targetSubagent} onSelectTargetAgent={selectTarget} />
                  {feedbackReader}
                </>}
              />
            ) : (
              <Composer
                draftActionsRef={composerDraftActions}
                directorMode={isDirector}
                replyOffer={atHead && !streamingPresent && !interruption && !hasNativeRequest && !filePendingAsk
                  && !compaction.phase && !localDecision && !backgroundWork
                  && !queuedMessages.steering.length && !queuedMessages.followUp.length ? replyOffer : null}
                extensionDraft={extensionDraft}
                onConsumeExtensionDraft={(id) => { if (sessionPath) controller.consumeEditorDraft(sessionPath, id); }}
                controller={controller}
                pendingSends={pendingSends}
                busy={agentWorking}
                predictionAllowed={ownerKind === "child"}
                sendAllowed={isDirector && !sessionPath ? true : sendAllowed}
                stopAllowed={stopAllowed}
                runAction={canDeliverQueue && !stopping ? {
                  kind: "deliverQueue",
                  onClick: () => void runNativeControl("deliverQueue"),
                  pending: runPending === runVisit,
                } : canResume && !interruption ? {
                  kind: "continue",
                  onClick: () => void runNativeControl("continue"),
                  pending: runPending === runVisit,
                } : undefined}
                onStopAndFork={canStopAndFork ? requestStopAndFork : undefined}
                commands={isDirector ? [] : commands}
                canQueue={canQueue}
                canInterrupt={canInterrupt}
                onOpenModelPicker={() => setModelPickerOpen(true)}
                // A turn a kill cut off, a waiting question and extension notices sit
                // on the composer, where the eye already is, and float with it.
                above={<>
                  {isDirector && director?.pendingContext ? (
                    <div
                      data-testid="director-quoted-source"
                      className="mx-3 mb-1.5 flex min-w-0 items-start gap-2 rounded-lg bg-surface-1 px-3 py-2 ring-1 ring-inset ring-border-subtle"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[0.75rem] font-semibold text-foreground">
                          From {director.pendingContext.origin?.title || "another chat"}
                          {director.pendingContext.source.images.length > 0
                            ? ` · ${director.pendingContext.source.images.length} ${director.pendingContext.source.images.length === 1 ? "image" : "images"}`
                            : ""}
                        </div>
                        {director.pendingContext.source.text ? (
                          <div className="mt-0.5 line-clamp-2 text-[0.8125rem] text-muted-foreground">
                            {director.pendingContext.source.text}
                          </div>
                        ) : null}
                      </div>
                      <button
                        type="button"
                        aria-label="Remove quoted reply"
                        data-testid="director-quoted-dismiss"
                        onClick={() => director.clearPendingContext()}
                        className="flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground active:bg-surface-2"
                      >
                        <XIcon aria-hidden className="size-4" />
                      </button>
                    </div>
                  ) : null}
                  {linkedChat && !dockBusy ? (
                    <div className="flex min-h-11 items-center gap-1.5 pl-4 pr-2 text-meta text-muted-foreground">
                      <GitBranchIcon className="size-4" aria-hidden />
                      <span className="min-w-0 flex-1 truncate">{linkedChat.label}</span>
                      <Button
                        type="button"
                        variant="ghost"
                        data-testid={linkedChat.testId}
                        className="min-h-11 shrink-0 text-meta text-primary-text"
                        onClick={() => {
                          if (sessionPath === store.getState().sessionPath) {
                            void controller.openSession(linkedChat.path);
                          }
                        }}
                      >
                        {linkedChat.action}
                      </Button>
                    </div>
                  ) : null}
                  {interruption && showInterruption ? (
                    <InterruptedBanner
                      interruption={interruption}
                      canSend={canContinueInterrupted}
                      onContinue={continueInterrupted}
                      onDismiss={dismissInterrupted}
                    />
                  ) : null}
                  <OpenInbox controller={controller} sessionPath={sessionPath} atLatest={!isOpening && !readerAway && !bottomDropped} />
                  {showAgents ? <ActiveAgentsPill
                    key={`agents:${sessionPath}`}
                    store={store}
                    sessionPath={sessionPath}
                    onOpenAgents={openAgentsTab}
                    onSelectTargetAgent={runOwner === "bridge" ? selectTarget : undefined}
                  /> : null}
                  {showBackground ? (
                    <div role="status" data-testid="background-work" data-state={backgroundWork} className="flex min-h-11 shrink-0 items-center gap-2 pl-4 pr-2 text-meta text-muted-foreground">
                      <span className="min-w-0 flex-1 truncate">
                        {backgroundWork === "pending"
                          ? "Background work pending"
                          : "Background work unconfirmed"}
                      </span>
                      <button
                        type="button"
                        aria-label="Dismiss"
                        data-testid="background-work-dismiss"
                        onClick={() => setDismissedBackgroundWork(`${sessionPath ?? ""}:${backgroundWork}`)}
                        className="flex size-11 shrink-0 items-center justify-center rounded-lg active:bg-surface-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <XIcon aria-hidden className="size-4" />
                      </button>
                    </div>
                  ) : null}
                  {showElsewhereAsk ? (
                    <div
                      role="status"
                      data-testid="elsewhere-needs-you-pill"
                      className="flex min-h-11 shrink-0 items-center gap-1.5 pl-4 pr-2 text-meta text-foreground"
                    >
                      <StatusDot tone="warning" size={8} />
                      <span className="min-w-0 flex-1 truncate">
                        <span className="font-medium text-warning">Needs you</span> · {sessionTitle(elsewhereAsk)}
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="min-h-11 px-2 text-meta text-primary-text"
                        data-testid="elsewhere-answer-open"
                        onClick={() => setAnswerKey(elsewhereAskKey)}
                      >
                        Answer
                      </Button>
                      <button
                        type="button"
                        aria-label="Dismiss"
                        onClick={() => setDismissedAsks(previous => [...previous.slice(-31), elsewhereAskKey])}
                        className="flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground active:bg-surface-3"
                      >
                        <XIcon aria-hidden className="size-4" />
                      </button>
                    </div>
                  ) : null}
                  {summary?.sessionState?.pendingApproval && !hasExtensionDialog && !laptopAsk ? (
                    <div
                      role="status"
                      data-testid="pending-approval-banner"
                      className="flex min-h-11 shrink-0 items-center gap-2 px-4 py-1.5 text-meta text-warning"
                    >
                      <span className="min-w-0 flex-1">
                        Waiting for approval: <strong className="font-semibold">{summary.sessionState.pendingApproval.toolName}</strong>. Approve on your computer.
                      </span>
                      {agentWorking ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          disabled={stopping}
                          onClick={() => void stopTurn().catch(() => undefined)}
                        >
                          {stopping ? "Stopping…" : "Stop"}
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                  <TrackStrip
                    sessionPath={sessionPath}
                    question={
                      hasExtensionDialog || laptopAsk
                        ? {
                          prompt: extensionQuestion ?? filePendingAsk?.question,
                          onOpen: () => {
                            if (!hasExtensionDialog) setAnswerOpen(true);
                            else window.dispatchEvent(new CustomEvent("extension-dialog:show"));
                          },
                        }
                        : null
                    }
                    compact={
                      compaction.phase && !localDecision && !showInterruption && !showAgents ? (
                        <CompactPill
                          phase={compaction.phase}
                          offer={null}
                          onCompact={() => openCompact()}
                          onDismissOutcome={compaction.dismissOutcome}
                        />
                      ) : null
                    }
                  />

                  {feedbackReader}
                </>}
                menuActions={<ChatFeedback menu store={store} messages={messages} reader={extensionReader} />}
                onPrewarm={() => void controller.prewarm()}
                // Forward the composer's tap-time session: the POST/abort must hit the
                // conversation the user was looking at, not whatever is active when the
                // async body runs (identical titles hide a mid-flight switch).
                onSend={sendFromComposer}
                onStop={runStop}
                sessionPath={sessionPath}
                onRunCommand={handleRunCommand}
                onOpenPicker={handleOpenPicker}
                sendMode={sendMode}
                stopping={stopping || (agentWorking && runPending === runVisit)}
                sendBlockedReason={sendBlockedMessage}
                readOnlyDevice={readOnlyDevice}
                onSendModeChange={(mode) => store.getState().setSendMode(mode)}
                onSlashOpenChange={setSlashOpen}
              />
            )}
          </div>
          {/* belowEditor widgets live inside Composer's `below` slot so `--composer-height` measures them and they never float beneath the composer card. */}
        </SessionPager>
      </ChatOpening>
      {bottomBar}
      {isDirector ? (
        <>
          <DirectorProfileSheet
            open={directorProfileOpen}
            onOpenChange={setDirectorProfileOpen}
            modelLabel={headerModelLabel}
            onOpenModelPicker={() => {
              if (!sessionPath && director) {
                void director
                  .ensureSession()
                  .then((path) => controller.openSession(path))
                  .then(() => setModelPickerOpen(true))
                  .catch((err) => showErrorToast(err));
                return;
              }
              setModelPickerOpen(true);
            }}
          />
          <DirectorFleetSheet
            open={directorFleetOpen}
            onOpenChange={setDirectorFleetOpen}
            onMentionChat={handleDirectorMentionChat}
          />
        </>
      ) : null}

      <ConfirmSheet
        open={forkConfirm?.visit === runVisit && forkConfirm.current()}
        onOpenChange={(open) => { if (!open) setForkConfirm(null); }}
        title="Stop and fork?"
        description="This stops the current response and opens a copy of the conversation."
        confirmLabel="Stop and fork"
        tone="primary"
        confirmTestId="stop-and-fork-confirm"
        onConfirm={() => {
          const confirm = forkConfirm;
          setForkConfirm(null);
          if (confirm?.visit === runVisit && confirm.current()) void forkConversation("stop", "/fork");
        }}
      />

      <BottomSheet
        open={planAskPath !== null && planAskPath === sessionPath}
        onOpenChange={(open) => { if (!open) setPlanAskPath(null); }}
        title="Plan mode"
        hideClose
        footer={
          <SheetFooter>
            <Button variant="primary" data-testid="plan-ask-on" onClick={() => { setPlanAskPath(null); void togglePlanMode(true); }}>
              Turn plan mode on
            </Button>
            <Button variant="secondary" data-testid="plan-ask-off" onClick={() => { setPlanAskPath(null); void togglePlanMode(false); }}>
              Turn plan mode off
            </Button>
            <Button variant="ghost" onClick={() => setPlanAskPath(null)}>
              Cancel
            </Button>
          </SheetFooter>
        }
      >
        <p className="pb-2 text-ui text-muted-foreground">
          The phone hasn't read far enough back in this conversation to know whether plan mode is on.
        </p>
      </BottomSheet>
      <LazyMount open={transcriptViewerOpen} onClose={() => setTranscriptViewerOpen(false)}>
        <LazyFileViewer
          open={transcriptViewerOpen}
          onOpenChange={setTranscriptViewerOpen}
          path={transcriptViewerPath}
          sessionPath={sessionPath}
        />
      </LazyMount>
      <ExtensionDialogSheet controller={controller} onPendingChange={setExtensionQuestion} onOpenPath={handleOpenTranscriptPath} />
      <LazyMount open={inputOpen} onClose={() => setInputOpen(false)}>
        <LazyCommandInputSheet
          open={inputOpen}
          onOpenChange={setInputOpen}
          command={inputCmd}
          subcommand={inputSub}
          // Rename starts from the current title so a small fix is one edit, not a retype.
          initialValue={inputCmd?.name === "rename" && !inputSub && summary ? sessionTitle(summary) : undefined}
          onSubmit={handleInputSubmit}
        />
      </LazyMount>
      <LazyMount open={contextSheetOpen} onClose={() => setContextSheetOpen(false)}>
        <LazyContextBreakdownSheet
          open={contextSheetOpen}
          onOpenChange={setContextSheetOpen}
          sessionPath={sessionPath}
          contextWindow={headerContextWindow}
          busy={agentWorking || compacting}
          onCompact={() => openCompact()}
          onShake={() => void runCompaction({ style: "shake", shake: "elide" }, () => undefined)}
          onCleared={() => void controller.reloadHistory()}
          onJumpToEntry={handleJump}
        />
      </LazyMount>
      <LazyMount open={previewOpen} onClose={() => setPreviewOpen(false)}>
        <LazyPagePreviewSheet open={previewOpen} onOpenChange={setPreviewOpen} />
      </LazyMount>
      <LazyMount open={modelPickerOpen} onClose={() => setModelPickerOpen(false)}>
        <ModelPicker
          sessionModelHint={pickerModelHint}
          onStateChanged={store.getState().setSessionModel}
          open={modelPickerOpen}
          onOpenChange={(open) => {
            // Dismissing the picker abandons a pending "try with another model".
            if (!open) redoAfterModel.current = null;
            setModelPickerOpen(open);
          }}
          sessionPath={sessionPath}
          currentModelHint={
            typeof summary?.model === "string" ? summary.model : null
          }
          onChanged={() => {
            if (!redoAfterModel.current || redoAfterModel.current !== redoPlan?.entryId) {
              redoAfterModel.current = null;
              void controller.reloadHistory();
              return;
            }
            // The redo reloads the branch itself, so it replaces the plain reload.
            redoAfterModel.current = null;
            setModelPickerOpen(false);
            void tryAgain();
          }}
        />
      </LazyMount>
      <LazyMount open={activeCompactPicker !== null} onClose={() => setCompactPicker(null)}>
        <LazyCompactSheet
          open={activeCompactPicker !== null}
          onOpenChange={(open) => { if (!open) setCompactPicker(null); }}
          sessionPath={sessionPath}
          draft={activeCompactPicker?.draft}
          optionalStyles={optionalStyles}
          busy={agentWorking || compacting}
          onRun={(choice) => {
            if (activeCompactPicker?.current()) void runCompaction(choice, () => setCompactPicker(null));
          }}
        />
      </LazyMount>
      <LazyMount open={commandResult !== null} onClose={() => setCommandResult(null)}>
        <LazyCommandResultSheet
          result={commandResult}
          contextFallback={commandResult?.command === "/usage" && headerContextPercent != null ? {
            percent: headerContextPercent,
            used: headerContextTokens,
            window: headerContextWindow,
          } : undefined}
          onOpenChange={(v) => {
            if (!v) setCommandResult(null);
          }}
          // Only Usage has provider limits to re-ask; its pending state replaces the failed one.
          onRetryLimits={commandResult?.command === "/usage" ? () => void showUsageResult(commandResult) : undefined}
        />
      </LazyMount>
      <LazyMount open={answerSheetOpen} onClose={() => { setAnswerOpen(false); setAnswerKey(null); }}>
        <LazyAnswerSheet
          key={answerKey ?? laptopAskKey}
          session={elsewhereAnswerPath !== null ? elsewhereAnswerSession : summary}
          open={answerSheetOpen}
          onOpenChange={(open) => {
            if (!open) {
              setAnswerOpen(false);
              setAnswerKey(null);
            }
          }}
          onSent={refreshQuestions}
          onOpenSession={() => {
            const targetPath = elsewhereAnswerPath;
            setAnswerOpen(false);
            setAnswerKey(null);
            if (targetPath) {
              void controller.openSession(targetPath);
            } else {
              window.dispatchEvent(new CustomEvent("extension-dialog:show"));
            }
          }}
        />
      </LazyMount>
      <LazyMount open={btwSeed !== null} onClose={() => setBtwSeed(null)}>
        <LazyBtwSheet
          open={btwSeed !== null}
          onOpenChange={(v) => {
            if (!v) setBtwSeed(null);
          }}
          seed={btwSeed}
          sessionPath={sessionPath}
          controller={controller}
        />
      </LazyMount>
      <LazyMount open={loopOpen} onClose={() => setLoopOpen(false)}>
        <LazyLoopSheet open={loopOpen} onOpenChange={setLoopOpen} store={store} onPause={pauseLoop} onEnd={endLoop} />
      </LazyMount>
      <LazyMount open={goalSeed !== null} onClose={() => setGoalSeed(null)}>
        <LazyGoalSheet
          open={goalSeed !== null}
          onOpenChange={(v) => {
            if (!v) setGoalSeed(null);
          }}
          controller={controller}
          seed={goalSeed?.objective ?? ""}
        />
      </LazyMount>
    </main>
  );
});
