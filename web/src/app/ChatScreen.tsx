import { useArrival } from "./nav/transition";
import { memo, useCallback, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { InboxIcon } from "lucide-react";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { Conversation } from "@/components/ai-elements/conversation";
import type { TranscriptViewport } from "@/components/ai-elements/transcript-viewport";
import { cn } from "@/lib/utils";
import { projectName } from "../domain/recent-projects";
import { sendBlockedReason } from "../domain/send-mode";
import { editPlacementProblem } from "../domain/turn-redo";
import type { OmpSessionController } from "../runtime/omp-session-controller";
import { startCall } from "./call/start-call";
import { ActiveAgentsPill, type ComposerSubagentTarget } from "./chat/ActiveAgentsPill";
import { useAgentCommands } from "./chat/agent-commands";
import { openAgentsTab, useAttentionDock } from "./chat/attention-dock";
import { useChatErrors } from "./chat/chat-errors";
import { useChatTimeline } from "./chat/chat-timeline";
import { ChatActivity, ChatFeedback } from "./chat/ChatFeedback";
import { ChatOpening, EarlierPage, OpeningPosition, TranscriptContent } from "./chat/ChatOpening";
import { useCommandCatalogue } from "./chat/command-catalogue";
import { useCommandInput } from "./chat/command-input";
import { useCommandResults } from "./chat/command-results";
import { useCompactAction, useCompactionJournal } from "./chat/compact-action";
import { useCompactOffer, useCompaction } from "./chat/CompactPill";
import { useComposerSend } from "./chat/composer-send";
import { ConnectionPill } from "./chat/ConnectionPill";
import { useContextFigures } from "./chat/context-figures";
import { useDirectorRoom } from "./chat/director-room";
import { EmptyChatHero } from "./chat/EmptyChatHero";
import { useExportConversation } from "./chat/export-conversation";
import { ExtensionDialogSheet } from "./chat/ExtensionDialogSheet";
import type { ExtensionReader } from "./chat/ExtensionFeedback";
import { GoalChip } from "./chat/GoalChip";
import { HiddenUnderPanels } from "./chat/HiddenUnderPanels";
import { useJumpToEntry } from "./chat/jump-to-entry";
import { useLaptopHandoff } from "./chat/laptop-handoff";
import { LoopChip } from "./chat/LoopChip";
import { PreviewChip } from "./review/PreviewChip";
import { useOpenChat } from "./chat/open-chat";
import { OutgoingMessages, type OutboxAccess } from "./chat/OutgoingMessages";
import { usePendingSends } from "./chat/pending-sends";
import { usePlanMode } from "./chat/plan-mode";
import { PlanChip } from "./chat/PlanChip";
import { useQuestions } from "./chat/questions";
import { placeLeft } from "./chat/ReadingPosition";
import { useRunControls } from "./chat/run-controls";
import { SendAnchor } from "./chat/SendAnchor";
import { SessionControls, type ShowSettings } from "./chat/SessionControls";
import { SessionHeader } from "./chat/SessionHeader";
import { useShellFocus } from "./chat/shell-focus";
import { useSettingsSheets } from "./chat/settings-sheets";
import { useSideSheets } from "./chat/side-sheets";
import { useStepFolds } from "./chat/step-folds";
import { useStopAndFork } from "./chat/stop-and-fork";
import { TargetedReply } from "./chat/TargetedReply";
import { useTranscriptRows } from "./chat/transcript-rows";
import { useTranscriptViewer } from "./chat/transcript-viewer";
import { ReaderAway } from "./chat/ReaderAway";
import { useTurnRedo } from "./chat/turn-redo";
import { useTurnRetry } from "./chat/turn-retry";
import { useTurnStop } from "./chat/turn-stop";
import { useLiveTurn } from "./chat/TurnStatus";
import { useViewportReport } from "./chat/viewport-report";
import { useChunkWarmUp, useWarmUpReads } from "./chat/warm-up";
import { useWorkspaceActions } from "./chat/workspace-actions";
import { classifyCommand, type OmpCommand } from "./commands/command-registry";
import { usePaletteOpen, type CommandSelection } from "./commands/palette";
import { Composer, type ComposerDraftActions } from "./composer/Composer";
import { DirectorHeader } from "./director/DirectorHeader";
import { DirectorHero } from "./director/DirectorHero";
import { DirectorStanding } from "./director/DirectorStanding";
import { useDirector } from "./director/DirectorScope";
import { isDirectorSessionPath } from "./director/director-state";
import { useLinkIndicator } from "./link-hooks";
import { LoadLater } from "./LoadLater";
import { openNewSession, openSwitcher, openWorkspace } from "./nav/panels";
import { SessionPager } from "./nav/SessionPager";
import { InNoticeSlot, showToast } from "./Notices";
import { useMessageActions } from "./parts/MessageActions";
import { PictureSet } from "./parts/PictureSet";
import { TranscriptActionsContext, type TranscriptActions } from "./parts/TurnNotices";
import { projectLabel } from "./session-format";
import { useStoreValue } from "./store-hooks";
import { Notice } from "./ui/Notice";

// For chat-chunk.ts: warming the chat chunk also warms its rich markdown layer.
export { preloadMarkdown } from "@/components/markdown";

// Memoized: App re-renders on every drawer state change (opening the sessions
// drawer by swipe), and re-rendering the whole chat inside that touchmove froze
// the drag for ~190ms at 4x CPU (measured) before the panel could move.
export const ChatScreen = memo(function ChatScreen({
  controller,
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
  // The hooks below run their effects in the order they stand in. A chat that opens asks for its commands, its run controls,
  // the listing and a started command's run in that order; keep it when adding one.
  const chat = useOpenChat(controller);
  const {
    store, sessionPath, summary, messages, isOpening, openGeneration, agentWorking, sendAllowed, stopAllowed,
    streamingPresent, streamingVisible, partialText, historyCursor, bottomDropped, staleHistory, connection, ownerKind, canQueue,
  } = chat;
  useArrival(director?.active ? "director" : sessionPath, !isOpening || messages.length > 0);
  const readOnlyDevice = useSyncExternalStore(
    controller.notificationInbox.subscribe, () => controller.notificationInbox.getSnapshot().canMutate === false,
  );
  const navigationRequest = useRef(0);
  const extensionReader = useRef<ExtensionReader | null>(null);
  const openActivity = () => extensionReader.current?.open();
  const extensionDraft = useStoreValue(store, (s) => s.extensionFeedback.editorDraft);
  useChunkWarmUp();
  // Keep the paging observers attached through model, owner and link updates.
  // A new callback tears down the heading listener and cancels its queued tick.
  const prefetchEarlier = useCallback(() => controller.prefetchEarlier(), [controller]);
  const loadEarlier = useCallback(() => controller.loadEarlier(), [controller]);
  const loadLater = useCallback(() => controller.loadLater(), [controller]);

  const sends = usePendingSends(chat);
  const [outbox, setOutbox] = useState<OutboxAccess | null>(null);
  const { shownMessages, queued: queuedMessages } = sends;
  const replyOffer = useStoreValue(store, s => s.replyOffer);
  const savedCount = useStoreValue(store, (s) => s.transcript.saved.length);
  // One verdict for every surface (runtime/link-indicator.ts): the socket's
  // own state flipped on every retry and made the pill flicker.
  const link = useLinkIndicator();
  const unreachable = link.kind === "unreachable" || link.kind === "offline" || link.kind === "daemon-down";
  const figures = useContextFigures(store, summary);
  const compaction = useCompaction(store, sessionPath);
  // Compacting aborts a running turn, so the offer waits for an idle one.
  const compactOffer = useCompactOffer(store, sessionPath, agentWorking || compaction.phase !== null);
  const compacting = compaction.phase?.kind === "running" || compaction.phase?.kind === "uncertain";
  const view = useChatTimeline(store, messages, shownMessages, sessionPath);
  const { timeline } = view;
  const compactionEvidence = useCompactionJournal(controller, compaction, timeline);

  const showSettings = useRef<ShowSettings>(null);
  const openSpending = useCallback(() => showSettings.current?.("spending"), []);
  const openSessionSettings = useCallback(() => showSettings.current?.(), []);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const openModelPicker = useCallback(() => setModelPickerOpen(true), []);
  const laptop = useLaptopHandoff(chat);
  const { capFailure, childDied, notices } = useChatErrors(chat, sends.outbox, laptop.opening, link, openSpending, openModelPicker);
  const capped = capFailure !== null;
  const [readerAway, setReaderAway] = useState(false);
  // The transcript's viewport, for whatever is outside the Conversation.
  // Each visit owns a fresh viewport. ReadingPosition restores only an
  // interrupted read, never another chat's scroll offset or following state.
  const viewportRef = useRef<TranscriptViewport | null>(null);
  const steps = useStepFolds(timeline, sessionPath, viewportRef, () => placeLeft(controller, sessionPath)?.steps);
  const atHead = !bottomDropped && !isOpening && !staleHistory;
  const retry = useTurnRetry(controller, store, sessionPath, shownMessages, atHead, capped);
  const viewer = useTranscriptViewer(sessionPath);
  const composerDraftActions = useRef<ComposerDraftActions | null>(null);
  const [extensionQuestion, setExtensionQuestion] = useState<string | null>(null);
  const hasExtensionDialog = extensionQuestion !== null;
  const paletteOpen = usePaletteOpen();
  const [slashOpen, setSlashOpen] = useState(false);
  const [recipient, setRecipient] = useState<{ path: string; generation: number; agent: ComposerSubagentTarget } | null>(null);
  const targetSubagent = recipient && recipient.path === sessionPath && recipient.generation === openGeneration ? recipient.agent : null;
  const selectTarget = useCallback((agent: ComposerSubagentTarget | null) => {
    setRecipient(agent && sessionPath ? { path: sessionPath, generation: openGeneration, agent } : null);
  }, [sessionPath, openGeneration]);

  useWarmUpReads(sessionPath);
  // Each conversation's transcript stays hidden until its opening has settled (OpenReveal).
  const isNew = useStoreValue(store, (s) => s.isNew);
  const revealKey = `${sessionPath ?? "none"}:${openGeneration}`;
  const stop = useTurnStop(controller, store, sessionPath, agentWorking, director?.refresh);
  const { stopping, stopTurn } = stop;
  const transcriptActions = useMemo<TranscriptActions>(() => ({
    quote: sessionPath && !targetSubagent && sendAllowed ? (text, source) => {
      const state = store.getState();
      const draft = composerDraftActions.current;
      if (!draft || state.sessionPath !== sessionPath || state.openGeneration !== openGeneration) return false;
      const problem = draft.quote(sessionPath, text, source);
      if (problem) showToast(problem, "warn");
      return !problem;
    } : undefined,
    switchModel: openModelPicker,
    editPrompt: (text) => {
      const problem = sessionPath
        ? editPlacementProblem(composerDraftActions.current, sessionPath, text)
        : "Open the chat to edit this message.";
      if (problem) showToast(problem, "error");
    },
    stopTurn,
    dropOptimisticEcho: (commandId) => store.getState().apply({ type: "withdrawn", id: `local:${commandId}` }),
  }), [sessionPath, openGeneration, targetSubagent, sendAllowed, stopTurn, store, openModelPicker]);
  const plan = usePlanMode(controller, store, sessionPath);
  const side = useSideSheets(controller, store, sessionPath, stop.pauseLoop);
  const results = useCommandResults(chat, figures);
  const commands = useCommandCatalogue(controller, store, sessionPath, plan.on);
  // The optimistic echo of a message the reader just sent: the send scroll's trigger.
  const tailMessage = shownMessages.at(-1);
  const tailEchoId = tailMessage?.role === "user" && tailMessage.id.startsWith("local:") ? tailMessage.id : null;
  useViewportReport(controller, sessionPath, openGeneration, viewportRef, tailEchoId);
  const shellRef = useShellFocus(sessionPath);
  const run = useRunControls(chat, stop, timeline, queuedMessages, unreachable, hasExtensionDialog, compacting);
  const questions = useQuestions(chat);
  const isDirector = Boolean(directorMode || isDirectorSessionPath(sessionPath));
  const compact = useCompactAction(chat, compaction, compacting, compactionEvidence, commands);
  // Director says which chats need the reader itself, all of them and not the first.
  const dock = useAttentionDock(chat, isDirector ? { ...questions, elsewhereAsk: null } : questions, run, stop, compaction, extensionQuestion, readerAway, selectTarget, compact.open);

  // The transcript edge shows exactly ONE state. The settled marker
  // (`data-edge="settled"` on the newest reply) derives from committed turns
  // only, so without this gate it claims completion while a turn is mid-flight
  // (foreign-driven especially: no child event stream exists, hence
  // no agentWorking) and then visibly streams more.
  // A dead child has no live edge, whatever the last reported turn state says.
  const liveEdge = !childDied && (agentWorking || streamingPresent || partialText !== null);
  const handleJump = useJumpToEntry(chat, viewportRef, steps.show);
  const { redoPlan, tryAgain, tryWithAnotherModel, sheet: redoSheet } = useTurnRedo(
    chat, shownMessages, atHead, liveEdge, link, figures.pickerHint, modelPickerOpen, setModelPickerOpen,
  );
  const handleBranched = useCallback((newPath: string) => {
    showToast("Opening new branch");
    void controller.openSession(newPath);
  }, [controller]);
  const room = useDirectorRoom(
    chat, director, isDirector, targetSubagent !== null, composerDraftActions, figures.modelLabel, openModelPicker,
  );
  const messageActions = useMessageActions({
    sessionPath, onBranched: handleBranched,
    // A failed turn has its own Retry in the notice.
    redo: redoPlan && !retry.failedTurn
      ? { replyId: redoPlan.replyId, disabled: redoPlan.disabled, again: () => void tryAgain(), withAnotherModel: tryWithAnotherModel }
      : null,
  });
  useWorkspaceActions(controller, handleJump, handleBranched, messageActions.edit, composerDraftActions);
  const { exporting, exportConversation } = useExportConversation(sessionPath);
  // New chat goes home with this folder preselected (still changeable), so no chat is created in a folder the person did not see.
  const cwd = summary?.cwd;
  const handleOpenPicker = useCallback(
    (picker: NonNullable<OmpCommand["picker"]>) => {
      if (picker === "model") openModelPicker();
      else if (picker === "agents") openWorkspace("agents");
      else if (picker === "timeline" || picker === "todo") openWorkspace("tasks");
      else if (picker === "btw") side.setBtwSeed({ question: "" });
      else if (picker === "next") side.setBtwSeed({ question: "/next" });
      else if (picker === "call") {
        const problem = startCall(sessionPath);
        if (problem) showToast(problem, "warn");
      }
      else if (picker === "goal") side.setGoalSeed({ objective: "" });
      else if (picker === "plan") void plan.toggle();
      else if (picker === "files") openWorkspace("files");
      else if (picker === "export") void exportConversation();
      // omp's /settings is the session's own settings, not the app's.
      else if (picker === "settings") openSessionSettings();
      else if (picker === "new-session") openNewSession(cwd);
      // The recents drawer became the session switcher.
      else if (picker === "recent") openSwitcher();
    },
    [sessionPath, plan.toggle, exportConversation, cwd, openSessionSettings, openModelPicker, side.setBtwSeed, side.setGoalSeed],
  );
  const fork = useStopAndFork(chat, run, stop, hasExtensionDialog, results, navigationRequest);
  const input = useCommandInput(store, sessionPath, summary, results);
  const { handlePaletteRun, handleRunCommand, openUsage } = useAgentCommands(
    chat, commands, handleOpenPicker, input.openInput, compact.open, results, fork, navigationRequest, takeStartedCommand,
  );
  const settingsSheets = useSettingsSheets(
    controller, sessionPath, compact, agentWorking || compacting, figures.window, handleJump,
  );

  const liveTurn = useLiveTurn(controller);
  const { savedRows, tail, chatEmpty, plainRows } = useTranscriptRows(
    chat, view, steps, sends, questions, retry, messageActions, viewer.openPath, liveTurn, liveEdge, childDied, capped,
    figures.sessionModel?.modelFallback,
  );
  const sendFromComposer = useComposerSend(
    chat, commands, compact, plan, side, isDirector ? room.sendToDirector : null, results.runPrintingCommand, handlePaletteRun,
  );
  const activity = (
    <ChatActivity chat={chat} reader={extensionReader} quiet={!!targetSubagent || dock.taken}
      compaction={compaction} compactOffer={compactOffer} openCompact={compact.open} answerChat={questions.answerChat} />
  );

  return (
    <main
      className="relative flex h-[calc(100dvh-var(--kb,0px))] flex-col overflow-hidden bg-background outline-none"
      ref={shellRef}
      tabIndex={-1}
    >
      {laptop.dialog}

      {/* Turn end for a screen reader: the transcript updates silently
          otherwise. Visually hidden; only a running-to-idle edge fills it. */}
      <span role="status" aria-live="polite" data-testid="turn-announcement" className="sr-only">{stop.announcement}</span>
      <ChatOpening visit={revealKey} isNew={isNew}>
        {isDirector ? (
          <DirectorHeader
            sessionPath={sessionPath}
            store={store}
            controller={controller}
            activeStep={liveTurn?.currentStep ?? null}
            standingShown={room.standingShown}
            onOpenProfile={() => room.setDirectorProfileOpen(true)}
          />
        ) : (
          <SessionHeader
            store={store}
            sessionPath={sessionPath}
            summary={summary}
            connection={connection}
            controller={controller}
            onRename={() => input.openInput(classifyCommand({ name: "rename", source: "builtin", input: { hint: "New name" } }))}
            onOpenSessionSettings={openSessionSettings}
            onOpenOnComputer={laptop.open}
            openOnComputerDisabled={laptop.opening}
            onCloseOnComputer={laptop.close}
            closeOnComputerDisabled={agentWorking || laptop.opening}
            onOpenActivity={openActivity}
            linkStatus={link.kind !== "ok" || staleHistory ? (
              <HiddenUnderPanels>
                <ConnectionPill inline indicator={link} staleHistory={staleHistory !== null} onRetry={() => void controller.reloadHistory()} />
              </HiddenUnderPanels>
            ) : null}
            contextPercent={figures.percent}
            onOpenUsage={openUsage}
            onNewChat={() => openNewSession(cwd)}
            project={cwd ? projectName(cwd) : null}
          >
            <GoalChip store={store} onOpen={() => side.setGoalSeed({ objective: "" })} />
            <PlanChip store={store} onOpen={openSessionSettings} />
            <LoopChip store={store} onOpen={() => side.setLoopOpen(true)} />
            <PreviewChip store={store} session={sessionPath} onOpen={settingsSheets.openPreview} />
          </SessionHeader>
        )}
        <SessionPager sessionPath={sessionPath} controller={controller} isDirector={isDirector}>
          <TranscriptActionsContext.Provider value={transcriptActions}>
            <Conversation
              key={revealKey}
              streaming={streamingPresent}
              working={liveEdge}
              earlier={historyCursor !== null}
              className="relative min-h-0 flex-1"
            >
              {/* Recovery stays reachable without resizing a pinned transcript. */}
              <InNoticeSlot>
                <HiddenUnderPanels>
                  <div className="pointer-events-none flex w-full flex-col items-center gap-2 empty:hidden">
                    {slashOpen ? null : notices}
                    {exporting ? (
                      <Notice floating tone="info" testId="chat-exporting">Preparing export…</Notice>
                    ) : null}
                    {isDirector ? <ConnectionPill indicator={link} staleHistory={staleHistory !== null} onRetry={() => void controller.reloadHistory()} /> : null}
                  </div>
                </HiddenUnderPanels>
              </InNoticeSlot>
              <OpeningPosition
                controller={controller}
                target={viewportRef}
                drawn={steps.drawn}
                sessionPath={sessionPath}
                rowsReady={!isOpening}
                plainRows={plainRows}
                liveReply={chat.prose !== null && !bottomDropped}
                hasEarlier={historyCursor !== null}
              >
                <PictureSet>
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
                    // A page of folded steps can be shorter than the saved
                    // copy it replaced. Leave room for earlier rows above
                    // the newest reply, not below it where it would jump.
                    (chatEmpty || historyCursor !== null) && "min-h-full",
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
                      >
                        <DirectorStanding controller={controller} onShown={room.setStandingShown} className="max-w-full has-[button]:w-full" />
                      </DirectorHero>
                    ) : (
                      <EmptyChatHero
                        project={summary?.cwd ? projectLabel(summary) : null}
                        onPick={(text) => {
                          const problem = sessionPath ? editPlacementProblem(composerDraftActions.current, sessionPath, text) : "Open the chat first.";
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
                        loading={chat.loadingEarlier}
                        messageCount={savedCount}
                        onPrefetchEarlier={prefetchEarlier}
                        onLoadEarlier={loadEarlier}
                      />
                      {savedRows}
                      {/* The mirror of LoadEarlier: a window that dropped its newest rows
                  reads them back by cursor as the reader nears the end (loadLater). */}
                      <LoadLater
                        hasLater={bottomDropped}
                        cursor={chat.evictedBottomAfter}
                        connected={connection === "open"}
                        paused={unreachable}
                        onLoadLater={loadLater}
                      />
                      {tail}
                      {isDirector && !isOpening ? (
                        <DirectorStanding controller={controller} talking={liveEdge || tailEchoId !== null} onShown={room.setStandingShown} className="mt-6" />
                      ) : null}
                    </>
                  )}
                  {/* Next to the turn, never pinned to the editor. These are local
                      previews, not saved history or targets for SendAnchor. */}
                  <OutgoingMessages
                    controller={controller}
                    pending={sends.pending}
                    onChooseModel={openModelPicker}
                    onOutboxChange={setOutbox}
                  />
                  {/* After the rows, inside the transcript: the send scroll (chat/SendAnchor.tsx). */}
                  <SendAnchor
                    sentId={tailEchoId}
                  />
                </TranscriptContent>
                </PictureSet>
              </OpeningPosition>
              <ReaderAway onChange={setReaderAway} />
              <SessionControls
                show={showSettings}
                navigation={{
                  controller,
                  messageCount: messages.length + (streamingVisible ? 1 : 0),
                  hidden: isOpening || messages.length === 0 || hasExtensionDialog || questions.localAnswerOpen ||
                    paletteOpen || input.inputOpen || results.shown || modelPickerOpen || viewer.viewing ||
                    compact.picking || slashOpen,
                }}
                settings={{
                  onStateChanged: store.getState().setSessionModel,
                  sessionModelHint: figures.sessionModel,
                  sessionPath,
                  project: summary ? projectLabel(summary) : null,
                  cwd: cwd ?? undefined,
                  compactionEvidence,
                  planMode: plan.on,
                  onSetPlanMode: plan.set,
                  onOpenModelPicker: openModelPicker,
                  onOpenContext: () => settingsSheets.setContextSheetOpen(true),
                  onOpenActivity: openActivity,
                  linkOutdated: summary?.linkOutdated,
                  onOpenPreview: () => settingsSheets.openPreview(null),
                  onReload: () => void controller.reloadHistory(),
                }}
              />
            </Conversation>
          </TranscriptActionsContext.Provider>

          {messageActions.sheet}

          {/* The editor pans vertically, but the tab strip above it needs pan-x. */}
          <div className="shrink-0">
            {targetSubagent && sessionPath ? (
              <TargetedReply
                store={store}
                sessionPath={sessionPath}
                agent={targetSubagent}
                above={<>
                  <ActiveAgentsPill store={store} sessionPath={sessionPath} onOpenAgents={openAgentsTab} targetAgent={targetSubagent} onSelectTargetAgent={selectTarget} />
                  {activity}
                  {bottomBar}
                </>}
              />
            ) : (
              <Composer
                draftActionsRef={composerDraftActions}
                tabs={bottomBar}
                directorMode={isDirector}
                inlineReplyAllowed={atHead && dock.clear}
                replyOffer={!bottomDropped && !isOpening && !streamingPresent
                  && !queuedMessages.steering.length && !queuedMessages.followUp.length ? replyOffer : null}
                extensionDraft={extensionDraft}
                onConsumeExtensionDraft={(id) => { if (sessionPath) controller.consumeEditorDraft(sessionPath, id); }}
                controller={controller}
                pendingSends={sends.pending}
                busy={agentWorking}
                predictionAllowed={ownerKind === "child"}
                sendAllowed={isDirector && !sessionPath ? true : sendAllowed}
                stopAllowed={stopAllowed}
                runAction={run.runAction}
                onStopAndFork={fork.canStopAndFork ? fork.requestStopAndFork : undefined}
                commands={isDirector ? [] : commands}
                canQueue={canQueue}
                canInterrupt={chat.canInterrupt}
                onOpenModelPicker={openModelPicker}
                // A turn a kill cut off, a waiting question and extension notices sit
                // on the composer, where the eye already is, and float with it.
                above={<>
                  {room.quote}
                  {dock.rows}

                  {activity}
                </>}
                menuActions={<>
                  {outbox ? (
                    <DropdownMenuItem data-testid="composer-outbox" onClick={outbox.show}>
                      <InboxIcon aria-hidden />Outbox
                      <span className="ml-auto text-muted-foreground">{outbox.count}</span>
                    </DropdownMenuItem>
                  ) : null}
                  <ChatFeedback menu store={store} messages={messages} reader={extensionReader} />
                </>}
                onPrewarm={() => void controller.prewarm()}
                // Forward the composer's tap-time session: the POST/abort must hit the
                // conversation the user was looking at, not whatever is active when the
                // async body runs (identical titles hide a mid-flight switch).
                onSend={sendFromComposer}
                onStop={stop.run}
                sessionPath={sessionPath}
                onRunCommand={handleRunCommand}
                onOpenPicker={handleOpenPicker}
                sendMode={chat.sendMode}
                stopping={stopping || (agentWorking && run.runBusy)}
                sendBlockedReason={sendBlockedReason(sendAllowed, ownerKind, isOpening && !readOnlyDevice)}
                readOnlyDevice={readOnlyDevice}
                onSendModeChange={(mode) => store.getState().setSendMode(mode)}
                onSlashOpenChange={setSlashOpen}
              />
            )}
          </div>
          {/* belowEditor widgets live inside Composer's `below` slot so `--composer-height` measures them and they never float beneath the composer card. */}
        </SessionPager>
      </ChatOpening>
      {room.sheet}
      {fork.sheet}
      {plan.sheet}
      {viewer.sheet}
      <ExtensionDialogSheet controller={controller} onPendingChange={setExtensionQuestion} onOpenPath={viewer.openPath} />
      {input.sheet}
      {settingsSheets.sheets}
      {redoSheet}
      {compact.sheet}
      {results.sheet}
      {questions.sheet}
      {side.sheets}
    </main>
  );
});
